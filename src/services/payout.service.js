const mongoose = require('mongoose');
const TeacherLedger = require('../models/TeacherLedger');
const Student = require('../models/Student');
const Teacher = require('../models/Teacher');
const User = require('../models/User');
const Group = require('../models/Group');
const Attendance = require('../models/Attendance');
const { resolveStudentBillingMetrics } = require('../utils/studentBilling');

const toIdCandidates = (rawId) => {
  if (!rawId) return [];
  const idStr = rawId.toString();
  return mongoose.Types.ObjectId.isValid(idStr)
    ? [idStr, new mongoose.Types.ObjectId(idStr)]
    : [idStr];
};

const toIdMatch = (rawId) => {
  const candidates = toIdCandidates(rawId);
  if (candidates.length === 0) return rawId;
  return candidates.length === 1 ? candidates[0] : { $in: candidates };
};

const extractUtcDateStr = (val) => {
  if (!val) return null;
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}/.test(val.trim())) {
    return val.trim().slice(0, 10);
  }
  const parsed = new Date(val);
  return isNaN(parsed.getTime()) ? null : parsed.toISOString().split('T')[0];
};

const toUtcDateRange = (startDate, endDate) => {
  const range = {};
  const sStr = extractUtcDateStr(startDate);
  const eStr = extractUtcDateStr(endDate);
  if (sStr) range.$gte = new Date(`${sStr}T00:00:00.000Z`);
  if (eStr) range.$lte = new Date(`${eStr}T23:59:59.999Z`);
  return Object.keys(range).length > 0 ? range : null;
};

const hasExplicitNumber = (val) =>
  val !== undefined && val !== null && String(val).trim() !== '' && Number.isFinite(Number(val));

const normalizeTeacherCompConfig = (teacher) => {
  const isClassRate = Boolean(
    teacher &&
      (teacher.payoutType === 'CLASS_RATE' ||
        (!teacher.payoutType && Number(teacher.hourlyOrClassRate) > 0 && !Number(teacher.commissionPercentage)))
  );
  const payoutModel = isClassRate ? 'CLASS_RATE' : 'COMMISSION';
  const commissionPercent = isClassRate
    ? 0
    : hasExplicitNumber(teacher?.commissionPercentage)
      ? Math.max(0, Number(teacher.commissionPercentage))
      : 50;
  const classRate = hasExplicitNumber(teacher?.hourlyOrClassRate)
    ? Math.max(0, Number(teacher.hourlyOrClassRate))
    : 500;
  return { payoutModel, commissionPercent, classRate };
};

// Helper to reliably find student across Student and User collections
const findStudentDoc = async (id) => {
  if (!id) return null;
  let s = await Student.findById(id).lean().catch(() => null);
  if (!s) s = await User.findById(id).lean().catch(() => null);
  return s;
};

// Helper to reliably find teacher across Teacher and User collections
const findTeacherDoc = async (id) => {
  if (!id) return null;
  let t = await Teacher.findById(id).lean().catch(() => null);
  if (!t) t = await User.findById(id).lean().catch(() => null);
  return t;
};

class PayoutService {
  /**
   * 1. Calculate and record teacher compensation for an attended class
   * Formula: Payout = (Student Enrolled Fee ÷ Total Enrolled Classes) × Teacher Commission %
   * Example: ₹800 ÷ 8 = ₹100 per class. At 50% commission = ₹50 per attended class.
   * If teacher has Fixed Class Rate: Payout = Flat Rate per class session (split evenly across active students in that batch session)
   */
  async recordTeacherEarning({ teacherId, studentId, groupId, attendanceId, classDate, attendanceStatus = 'PRESENT' }) {
    if (!attendanceId) throw new Error('attendanceId is required to record teacher payout');

    const [student, teacher] = await Promise.all([
      findStudentDoc(studentId),
      findTeacherDoc(teacherId),
    ]);

    // 1. Determine Student Fee & Variable Frequency Divisor
    const {
      studentFee,
      frequencyRate: totalClasses,
      effectiveClassFee,
    } = resolveStudentBillingMetrics(student);

    // 2. Determine Payout Model (preserving explicit 0 values)
    const { payoutModel, commissionPercent, classRate } = normalizeTeacherCompConfig(teacher);
    const isFixedClassRate = payoutModel === 'CLASS_RATE';

    // 3. Compute Net Payout Amount & Human-readable Audit Formula
    let calculatedAmount = 0;
    let calculationFormula = '';

    if (isFixedClassRate) {
      calculatedAmount = Math.round(classRate);
      calculationFormula = `₹${calculatedAmount} Fixed Rate / Class`;
    } else {
      calculatedAmount = Math.round((effectiveClassFee * commissionPercent) / 100);
      calculationFormula = `(₹${studentFee} ÷ ${totalClasses}) × ${commissionPercent}% = ₹${calculatedAmount}`;
    }

    // 4. Normalize IDs & Date for robust querying & upserting
    const gId = groupId?.toString();
    const sId = studentId?.toString();
    const tId = teacherId?.toString();
    const aId = attendanceId?.toString();
    const resolvedClassDate = classDate ? new Date(classDate) : new Date();

    // 5. Upsert ledger record
    let ledgerEntry = await TeacherLedger.findOneAndUpdate(
      { attendanceId: aId },
      {
        $set: {
          teacherId: tId,
          studentId: sId,
          groupId: gId,
          attendanceId: aId,
          studentFee,
          totalPackageClasses: totalClasses,
          effectiveClassFee,
          payoutModel,
          commissionPercent,
          calculatedAmount,
          calculationFormula,
          attendanceStatus,
          classDate: resolvedClassDate,
          status: 'PENDING',
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    // 6. For Fixed Class Rate, distribute flat class rate evenly across active students in the same class session
    if (isFixedClassRate && tId && gId) {
      const rebalancedTarget = await this.rebalanceClassRateSession({
        teacherId: tId,
        groupId: gId,
        classDate: resolvedClassDate,
        classRate,
        targetAttendanceId: aId,
      });
      if (rebalancedTarget) {
        ledgerEntry = rebalancedTarget;
      }
    }

    return ledgerEntry;
  }

  /**
   * 1B. Rebalance flat Fixed Class Rate across all active (non-reversed) CLASS_RATE ledger entries
   * in the same (teacherId, groupId, UTC classDate) class session so the batch total equals classRate.
   */
  async rebalanceClassRateSession({ teacherId, groupId, classDate, classRate, targetAttendanceId = null }) {
    if (!teacherId || !groupId || !classDate) return null;
    const dateOnlyStr = extractUtcDateStr(classDate);
    if (!dateOnlyStr) return null;

    const dateRange = toUtcDateRange(dateOnlyStr, dateOnlyStr);
    const activeEntries = await TeacherLedger.find({
      teacherId: toIdMatch(teacherId),
      groupId: toIdMatch(groupId),
      classDate: dateRange,
      payoutModel: 'CLASS_RATE',
      status: { $in: ['PENDING', 'VALIDATED', 'PROCESSED'] },
    })
      .sort({ createdAt: 1, _id: 1 })
      .lean();

    if (!Array.isArray(activeEntries) || activeEntries.length === 0) {
      return null;
    }

    const totalClassRate = Math.round(Number(classRate ?? 500));
    const lockedEntries = activeEntries.filter((e) => e.status === 'VALIDATED' || e.status === 'PROCESSED');
    const pendingEntries = activeEntries.filter((e) => e.status === 'PENDING');

    if (pendingEntries.length === 0) {
      return targetAttendanceId
        ? activeEntries.find((e) => e.attendanceId?.toString() === targetAttendanceId.toString()) || null
        : null;
    }

    const lockedTotal = lockedEntries.reduce((sum, e) => sum + (Number(e.calculatedAmount) || 0), 0);
    const remainingTotal = Math.max(0, totalClassRate - Math.round(lockedTotal));
    const pendingCount = pendingEntries.length;
    const totalActiveCount = activeEntries.length;

    const baseShare = Math.floor(remainingTotal / pendingCount);
    const remainder = remainingTotal % pendingCount;

    let updatedTargetDoc = null;
    for (let i = 0; i < pendingEntries.length; i++) {
      const row = pendingEntries[i];
      const share = baseShare + (i < remainder ? 1 : 0);
      const formula =
        totalActiveCount <= 1
          ? `₹${totalClassRate} Fixed Rate / Class`
          : `₹${totalClassRate} Fixed Rate / Class (${totalActiveCount} students)`;

      await TeacherLedger.updateOne(
        { _id: row._id },
        {
          $set: {
            calculatedAmount: share,
            calculationFormula: formula,
          },
        }
      );

      if (targetAttendanceId && row.attendanceId?.toString() === targetAttendanceId.toString()) {
        updatedTargetDoc = {
          ...row,
          calculatedAmount: share,
          calculationFormula: formula,
        };
      }
    }

    return updatedTargetDoc;
  }

  /**
   * 2. Reversing Attendance automatically reverses the payout entry
   */
  async reverseTeacherEarning(attendanceId, reason = 'ATTENDANCE_CORRECTION') {
    if (!attendanceId) return null;
    const aId = attendanceId.toString();

    const reversed = await TeacherLedger.findOneAndUpdate(
      { attendanceId: aId },
      {
        $set: {
          status: 'REVERSED',
          reversedAt: new Date(),
          notes: `Reversed due to: ${reason}`,
        },
      },
      { new: true }
    );

    if (reversed && reversed.payoutModel === 'CLASS_RATE' && reversed.teacherId && reversed.groupId && reversed.classDate) {
      const teacher = await findTeacherDoc(reversed.teacherId);
      const { payoutModel, classRate } = normalizeTeacherCompConfig(teacher);
      if (payoutModel === 'CLASS_RATE') {
        await this.rebalanceClassRateSession({
          teacherId: reversed.teacherId.toString(),
          groupId: reversed.groupId.toString(),
          classDate: reversed.classDate,
          classRate,
        });
      }
    }

    return reversed;
  }

  /**
   * 2B. Shared helper to recalculate a list of unvalidated PENDING ledger rows against live Student & Teacher profiles
   */
  async recalculateLedgerRecords(pendingRecords = []) {
    let updatedCount = 0;
    for (const record of pendingRecords) {
      if (!record?.attendanceId) continue;
      const attDoc = await Attendance.findById(record.attendanceId).lean().catch(() => null);
      if (!attDoc || (attDoc.status !== 'PRESENT' && attDoc.status !== 'ABSENT')) {
        await this.reverseTeacherEarning(record.attendanceId, 'ATTENDANCE_EXEMPT_OR_CLEARED');
        updatedCount++;
        continue;
      }
      const attStatus = attDoc.status === 'ABSENT' ? 'ABSENT' : 'PRESENT';
      await this.recordTeacherEarning({
        teacherId: record.teacherId,
        studentId: record.studentId,
        groupId: record.groupId,
        attendanceId: record.attendanceId,
        classDate: record.classDate,
        attendanceStatus: attStatus,
      });
      updatedCount++;
    }
    return { updatedCount };
  }

  /**
   * 2C. Recalculate ONLY unvalidated PENDING payouts for a single student
   * (Used when an admin explicitly opts in after updating a student's fee/frequencyRate.)
   */
  async recalculatePendingForStudent(studentId) {
    if (!studentId) return { updatedCount: 0 };
    const pendingRecords = await TeacherLedger.find({
      studentId: toIdMatch(studentId),
      status: 'PENDING',
    }).lean();

    return await this.recalculateLedgerRecords(pendingRecords);
  }

  /**
   * 2D. Recalculate ONLY unvalidated PENDING payouts for a single teacher
   * (Used when an admin updates a teacher's payoutType, commissionPercentage, or hourlyOrClassRate.)
   */
  async recalculatePendingForTeacher(teacherId) {
    if (!teacherId) return { updatedCount: 0 };
    const pendingRecords = await TeacherLedger.find({
      teacherId: toIdMatch(teacherId),
      status: 'PENDING',
    }).lean();

    return await this.recalculateLedgerRecords(pendingRecords);
  }

  /**
   * 2E. Batch-sync any unvalidated PENDING ledger rows whose stored snapshot differs
   * from current Teacher settings (payoutType, commissionPercentage, hourlyOrClassRate)
   * or Student settings (fee, frequencyRate). Leaves VALIDATED/PROCESSED rows immutable.
   */
  async syncStalePendingEntries(baseFilter = {}) {
    if (baseFilter.status && baseFilter.status !== 'PENDING') {
      return { updatedCount: 0 };
    }

    const pendingQuery = { ...baseFilter, status: 'PENDING' };
    const pendingRows = await TeacherLedger.find(pendingQuery).lean();
    if (!Array.isArray(pendingRows) || pendingRows.length === 0) {
      return { updatedCount: 0 };
    }

    const teacherIds = [...new Set(pendingRows.map((r) => r.teacherId?.toString()).filter(Boolean))];
    const studentIds = [...new Set(pendingRows.map((r) => r.studentId?.toString()).filter(Boolean))];
    const groupIds = [...new Set(pendingRows.map((r) => r.groupId?.toString()).filter(Boolean))];

    const teacherQueryIds = teacherIds.flatMap(toIdCandidates);
    const studentQueryIds = studentIds.flatMap(toIdCandidates);
    const groupQueryIds = groupIds.flatMap(toIdCandidates);

    const [teachersT, teachersU, studentsS, studentsU] = await Promise.all([
      teacherQueryIds.length ? Teacher.find({ _id: { $in: teacherQueryIds } }).lean().catch(() => []) : [],
      teacherQueryIds.length ? User.find({ _id: { $in: teacherQueryIds } }).lean().catch(() => []) : [],
      studentQueryIds.length ? Student.find({ _id: { $in: studentQueryIds } }).lean().catch(() => []) : [],
      studentQueryIds.length ? User.find({ _id: { $in: studentQueryIds } }).lean().catch(() => []) : [],
    ]);

    const teacherMap = new Map();
    teachersU.forEach((t) => teacherMap.set(t._id.toString(), t));
    teachersT.forEach((t) => teacherMap.set(t._id.toString(), { ...teacherMap.get(t._id.toString()), ...t }));

    // Fallback via Group.teacherId if a legacy ledger entry points to an unmatched teacherId
    const missingTeacherGroupIds = groupQueryIds.length > 0 && teacherIds.some((id) => !teacherMap.has(id))
      ? groupQueryIds
      : [];
    if (missingTeacherGroupIds.length > 0) {
      const groups = await Group.find({ _id: { $in: missingTeacherGroupIds } }).lean().catch(() => []);
      const fallbackTIds = [...new Set(groups.map((g) => g.teacherId?.toString()).filter(Boolean))];
      if (fallbackTIds.length > 0) {
        const fbQueryIds = fallbackTIds.flatMap(toIdCandidates);
        const fbTeachers = await Teacher.find({ _id: { $in: fbQueryIds } }).lean().catch(() => []);
        const fbMap = new Map(fbTeachers.map((t) => [t._id.toString(), t]));
        groups.forEach((g) => {
          const ft = fbMap.get(g.teacherId?.toString());
          if (ft && g._id) {
            teacherMap.set(`group:${g._id.toString()}`, ft);
          }
        });
      }
    }

    const studentMap = new Map();
    studentsU.forEach((s) => studentMap.set(s._id.toString(), s));
    studentsS.forEach((s) => studentMap.set(s._id.toString(), { ...studentMap.get(s._id.toString()), ...s }));

    // Collect active siblings for CLASS_RATE teachers so multi-student class totals match classRate
    const classRateTeacherIds = [];
    for (const r of pendingRows) {
      const tId = r.teacherId?.toString();
      const gId = r.groupId?.toString();
      const tDoc = teacherMap.get(tId) || (gId ? teacherMap.get(`group:${gId}`) : null);
      if (tDoc && normalizeTeacherCompConfig(tDoc).payoutModel === 'CLASS_RATE' && tId) {
        classRateTeacherIds.push(...toIdCandidates(tId));
      }
    }

    const sessionMap = new Map();
    const recordSessionRow = (row) => {
      if (!row || row.status === 'REVERSED' || row.status === 'CANCELLED') return;
      const tId = row.teacherId?.toString();
      const gId = row.groupId?.toString();
      const dStr = extractUtcDateStr(row.classDate || row.createdAt);
      if (!tId || !gId || !dStr) return;
      const key = `${tId}__${gId}__${dStr}`;
      if (!sessionMap.has(key)) {
        sessionMap.set(key, { seenIds: new Set(), rows: [], totalAmount: 0 });
      }
      const bucket = sessionMap.get(key);
      const rId = row._id?.toString();
      if (rId && bucket.seenIds.has(rId)) return;
      if (rId) bucket.seenIds.add(rId);
      bucket.rows.push(row);
      bucket.totalAmount += Number(row.calculatedAmount) || 0;
    };

    if (classRateTeacherIds.length > 0 && groupQueryIds.length > 0) {
      const activeSiblings = await TeacherLedger.find({
        teacherId: { $in: [...new Set(classRateTeacherIds)] },
        groupId: { $in: groupQueryIds },
        status: { $in: ['PENDING', 'VALIDATED', 'PROCESSED'] },
      }).lean().catch(() => []);
      activeSiblings.forEach(recordSessionRow);
    }
    pendingRows.forEach(recordSessionRow);

    const staleAttendanceSet = new Set();
    const staleRows = [];
    const enqueueStale = (row) => {
      const attKey = row?.attendanceId?.toString();
      if (!attKey || staleAttendanceSet.has(attKey)) return;
      staleAttendanceSet.add(attKey);
      staleRows.push(row);
    };

    for (const r of pendingRows) {
      const tId = r.teacherId?.toString();
      const sId = r.studentId?.toString();
      const gId = r.groupId?.toString();
      const tDoc = teacherMap.get(tId) || (gId ? teacherMap.get(`group:${gId}`) : null);
      const sDoc = studentMap.get(sId);

      const sMetrics = resolveStudentBillingMetrics(sDoc);
      const tComp = tDoc
        ? normalizeTeacherCompConfig(tDoc)
        : {
            payoutModel: r.payoutModel || 'COMMISSION',
            commissionPercent: hasExplicitNumber(r.commissionPercent) ? Number(r.commissionPercent) : 50,
            classRate: hasExplicitNumber(r.calculatedAmount) ? Number(r.calculatedAmount) : 500,
          };

      if (tComp.payoutModel === 'COMMISSION') {
        const expectedAmt = Math.round((sMetrics.effectiveClassFee * tComp.commissionPercent) / 100);
        const expectedFormula = `(₹${sMetrics.studentFee} ÷ ${sMetrics.frequencyRate}) × ${tComp.commissionPercent}% = ₹${expectedAmt}`;
        const mismatch =
          r.payoutModel !== 'COMMISSION' ||
          (sDoc && (Number(r.studentFee) !== sMetrics.studentFee || Number(r.totalPackageClasses) !== sMetrics.frequencyRate)) ||
          Number(r.commissionPercent) !== tComp.commissionPercent ||
          Number(r.calculatedAmount) !== expectedAmt ||
          String(r.calculationFormula || '') !== expectedFormula;
        if (mismatch) {
          enqueueStale(r);
        }
      } else {
        const dStr = extractUtcDateStr(r.classDate || r.createdAt);
        const bucket = (tId && gId && dStr && sessionMap.get(`${tId}__${gId}__${dStr}`)) || {
          rows: [r],
          totalAmount: Number(r.calculatedAmount) || 0,
        };
        const targetRate = Math.round(tComp.classRate);
        const activeCount = bucket.rows.length || 1;
        const expectedFormula =
          activeCount <= 1
            ? `₹${targetRate} Fixed Rate / Class`
            : `₹${targetRate} Fixed Rate / Class (${activeCount} students)`;
        const mismatch =
          r.payoutModel !== 'CLASS_RATE' ||
          Math.round(bucket.totalAmount) !== targetRate ||
          String(r.calculationFormula || '') !== expectedFormula;
        if (mismatch) {
          bucket.rows.filter((sr) => sr.status === 'PENDING').forEach(enqueueStale);
          enqueueStale(r);
        }
      }
    }

    if (staleRows.length === 0) {
      return { updatedCount: 0 };
    }

    return await this.recalculateLedgerRecords(staleRows);
  }

  /**
   * 3. Validate Pending Payouts
   * Transitions earnings from PENDING to VALIDATED
   */
  async validatePayouts(ledgerIds = []) {
    if (!Array.isArray(ledgerIds) || ledgerIds.length === 0) return { modifiedCount: 0 };
    return await TeacherLedger.updateMany(
      { _id: { $in: ledgerIds }, status: 'PENDING' },
      {
        $set: {
          status: 'VALIDATED',
          validatedAt: new Date(),
        },
      }
    );
  }

  /**
   * 3B. Validate all pending payouts for a teacher or date range
   */
  async validateTeacherPayouts({ teacherId, startDate, endDate } = {}) {
    const filter = { status: 'PENDING' };
    if (teacherId && teacherId !== 'ALL') {
      filter.teacherId = toIdMatch(teacherId);
    }
    const utcRange = toUtcDateRange(startDate, endDate);
    if (utcRange) {
      filter.classDate = utcRange;
    }
    return await TeacherLedger.updateMany(filter, {
      $set: {
        status: 'VALIDATED',
        validatedAt: new Date(),
      },
    });
  }

  /**
   * 4. Process Batch Payout Disbursement
   * Transitions VALIDATED/PENDING records to PROCESSED with a unique Batch ID
   * Supports explicit ledgerIds array OR teacherId (disburses all unpaid ledger entries for that teacher)
   */
  async markBatchProcessed({
    ledgerIds,
    teacherId,
    startDate,
    endDate,
    payoutBatchId,
    paymentMethod = 'BANK_TRANSFER',
    paymentReference = '',
    notes = '',
  }) {
    let targetIds = Array.isArray(ledgerIds) ? [...ledgerIds] : [];

    // If teacherId is provided without explicit ledgerIds, find all unpaid records for this teacher
    if (targetIds.length === 0 && teacherId) {
      const query = {
        teacherId: toIdMatch(teacherId),
        status: { $in: ['PENDING', 'VALIDATED'] },
      };
      const utcRange = toUtcDateRange(startDate, endDate);
      if (utcRange) {
        query.classDate = utcRange;
      }
      const pendingRecords = await TeacherLedger.find(query, '_id').lean();
      targetIds = pendingRecords.map((r) => r._id);
    }

    if (!Array.isArray(targetIds) || targetIds.length === 0) {
      return { modifiedCount: 0, totalAmount: 0, batchId: null };
    }

    const targetObjIds = targetIds.map((id) =>
      mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : id
    );
    const idFilter = {
      $or: [{ _id: { $in: targetObjIds } }, { _id: { $in: targetIds.map(String) } }],
    };

    // Calculate total amount being disbursed
    const recordsToDisburse = await TeacherLedger.find(idFilter, 'calculatedAmount').lean();
    const totalAmount = recordsToDisburse.reduce((sum, r) => sum + (Number(r.calculatedAmount) || 0), 0);

    const batchId =
      payoutBatchId ||
      `PAYOUT-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;

    const result = await TeacherLedger.updateMany(idFilter, {
      $set: {
        status: 'PROCESSED',
        payoutBatchId: batchId,
        paymentMethod,
        paymentReference,
        notes,
        processedAt: new Date(),
      },
    });

    return {
      batchId,
      totalAmount,
      modifiedCount: result.modifiedCount || result.nModified || 0,
    };
  }

  /**
   * 5. Get Aggregate Payout Statistics
   */
  async getPayoutStats(filter = {}) {
    await this.syncStalePendingEntries(filter);
    const records = await TeacherLedger.find(filter).lean();
    let totalAccrued = 0;
    let pendingAmount = 0;
    let pendingCount = 0;
    let validatedAmount = 0;
    let validatedCount = 0;
    let processedAmount = 0;
    let processedCount = 0;
    let reversedAmount = 0;
    let reversedCount = 0;
    const activeTeachersSet = new Set();
    const compensatedClassesSet = new Set();

    records.forEach((r) => {
      const amt = Number(r.calculatedAmount) || 0;
      if (r.status === 'PENDING') {
        pendingAmount += amt;
        pendingCount += 1;
      } else if (r.status === 'VALIDATED') {
        validatedAmount += amt;
        validatedCount += 1;
      } else if (r.status === 'PROCESSED') {
        processedAmount += amt;
        processedCount += 1;
      } else if (r.status === 'REVERSED') {
        reversedAmount += amt;
        reversedCount += 1;
      }

      if (r.status !== 'REVERSED' && r.status !== 'CANCELLED') {
        totalAccrued += amt;
        if (r.teacherId) activeTeachersSet.add(r.teacherId.toString());
        const dateStr = r.classDate ? new Date(r.classDate).toISOString().split('T')[0] : 'date';
        const gId = r.groupId?.toString() || 'group';
        const tId = r.teacherId?.toString() || 'teacher';
        compensatedClassesSet.add(`${dateStr}__${gId}__${tId}`);
      }
    });

    return {
      totalAccrued,
      pendingAmount,
      pendingCount,
      validatedAmount,
      validatedCount,
      processedAmount,
      processedCount,
      reversedAmount,
      reversedCount,
      totalClassesCompensated: compensatedClassesSet.size,
      activeTeachersCount: activeTeachersSet.size,
      totalRecords: records.length,
    };
  }

  /**
   * 6. Aggregated Per-Teacher Payout Summary with Complete Per-Batch Breakdown
   * Groups classes, sessions, and revenue by Teacher AND by each Batch they teach
   */
  async getTeachersSummary(filter = {}) {
    await this.syncStalePendingEntries(filter);
    const records = await TeacherLedger.find(filter)
      .sort({ classDate: -1, createdAt: -1 })
      .lean();

    const studentIds = [...new Set(records.map((r) => r.studentId?.toString()).filter(Boolean))];

    // Hydrate all registered teachers, groups, and students in parallel
    const [allTeachers, allTeacherUsers, allGroups, allStudentsS, allStudentsU] = await Promise.all([
      Teacher.find({}).lean().catch(() => []),
      User.find({ role: 'teacher' }).lean().catch(() => []),
      Group.find({}).lean().catch(() => []),
      Student.find({ _id: { $in: studentIds } }).lean().catch(() => []),
      User.find({ _id: { $in: studentIds } }).lean().catch(() => []),
    ]);

    const groupMap = new Map();
    allGroups.forEach((g) => groupMap.set(g._id.toString(), g));

    const studentMap = new Map();
    allStudentsU.forEach((s) => studentMap.set(s._id.toString(), s));
    allStudentsS.forEach((s) => studentMap.set(s._id.toString(), { ...studentMap.get(s._id.toString()), ...s }));

    const identityMap = new Map();
    allTeacherUsers.forEach((u) => identityMap.set(u._id.toString(), u));
    allTeachers.forEach((t) => identityMap.set(t._id.toString(), { ...identityMap.get(t._id.toString()), ...t }));

    const teacherMap = new Map();

    const createTeacherBucket = (tId) => ({
      teacherId: tId,
      pendingAmount: 0,
      pendingCount: 0,
      validatedAmount: 0,
      validatedCount: 0,
      processedAmount: 0,
      processedCount: 0,
      reversedAmount: 0,
      reversedCount: 0,
      totalEarned: 0,
      totalSessions: 0,
      classesSet: new Set(),
      batchesMap: new Map(),
    });

    const createBatchBucket = (gId) => ({
      groupId: gId,
      classesSet: new Set(),
      sessionsCount: 0,
      pendingAmount: 0,
      pendingCount: 0,
      validatedAmount: 0,
      validatedCount: 0,
      processedAmount: 0,
      processedCount: 0,
      reversedAmount: 0,
      reversedCount: 0,
      totalEarned: 0,
      classesMap: new Map(),
    });

    records.forEach((r) => {
      const tId = r.teacherId?.toString() || 'unknown';
      if (tId === 'unknown') return;

      if (!teacherMap.has(tId)) {
        teacherMap.set(tId, createTeacherBucket(tId));
      }
      const tItem = teacherMap.get(tId);
      const amt = Number(r.calculatedAmount) || 0;
      const gId = r.groupId?.toString() || 'unassigned';
      const dateStr = r.classDate ? new Date(r.classDate).toISOString().split('T')[0] : 'date';

      // Overall teacher totals
      if (r.status === 'PENDING') {
        tItem.pendingAmount += amt;
        tItem.pendingCount += 1;
      } else if (r.status === 'VALIDATED') {
        tItem.validatedAmount += amt;
        tItem.validatedCount += 1;
      } else if (r.status === 'PROCESSED') {
        tItem.processedAmount += amt;
        tItem.processedCount += 1;
      } else if (r.status === 'REVERSED') {
        tItem.reversedAmount += amt;
        tItem.reversedCount += 1;
      }

      if (r.status !== 'REVERSED' && r.status !== 'CANCELLED') {
        tItem.totalEarned += amt;
        tItem.totalSessions += 1;
        tItem.classesSet.add(`${dateStr}__${gId}`);
      }

      // Batch level aggregation
      if (!tItem.batchesMap.has(gId)) {
        tItem.batchesMap.set(gId, createBatchBucket(gId));
      }
      const bItem = tItem.batchesMap.get(gId);

      if (r.status === 'PENDING') {
        bItem.pendingAmount += amt;
        bItem.pendingCount += 1;
      } else if (r.status === 'VALIDATED') {
        bItem.validatedAmount += amt;
        bItem.validatedCount += 1;
      } else if (r.status === 'PROCESSED') {
        bItem.processedAmount += amt;
        bItem.processedCount += 1;
      } else if (r.status === 'REVERSED') {
        bItem.reversedAmount += amt;
        bItem.reversedCount += 1;
      }

      if (r.status !== 'REVERSED' && r.status !== 'CANCELLED') {
        bItem.totalEarned += amt;
        bItem.sessionsCount += 1;
        bItem.classesSet.add(dateStr);

        // Class date level aggregation
        if (!bItem.classesMap.has(dateStr)) {
          bItem.classesMap.set(dateStr, {
            classDate: r.classDate || r.createdAt,
            dateKey: dateStr,
            sessionTime: r.sessionTime || '',
            payoutModel: r.payoutModel || 'COMMISSION',
            calculatedAmount: 0,
            status: r.status,
            studentsCount: 0,
            students: [],
          });
        }
        const cItem = bItem.classesMap.get(dateStr);
        cItem.calculatedAmount += amt;
        cItem.studentsCount += 1;
        if (r.status === 'PENDING') {
          cItem.status = 'PENDING';
        }

        const sDoc = studentMap.get(r.studentId?.toString());
        cItem.students.push({
          ledgerId: r._id,
          studentId: r.studentId,
          studentName: sDoc?.name || 'Enrolled Student',
          studentPhoto: sDoc?.avatarUrl || '',
          studentFee: r.studentFee,
          packageClasses: r.totalPackageClasses,
          frequencyRate: r.totalPackageClasses,
          commissionPercent: r.commissionPercent,
          calculatedAmount: r.calculatedAmount,
          calculationFormula: r.calculationFormula,
          attendanceStatus: r.attendanceStatus || 'PRESENT',
          status: r.status,
          paymentMethod: r.paymentMethod,
          paymentReference: r.paymentReference,
        });
      }
    });

    // Include registered teachers even if they have 0 ledger entries in this period
    for (const [tId, tDoc] of identityMap.entries()) {
      if (!teacherMap.has(tId)) {
        teacherMap.set(tId, createTeacherBucket(tId));
      }
    }

    const results = [];
    for (const [tId, summary] of teacherMap.entries()) {
      if (tId === 'unknown') continue;
      const tDoc = identityMap.get(tId);

      const batchesList = [];
      for (const [gId, bItem] of summary.batchesMap.entries()) {
        const gDoc = groupMap.get(gId);
        const classesArray = Array.from(bItem.classesMap.values()).sort(
          (a, b) => new Date(b.classDate) - new Date(a.classDate)
        );

        batchesList.push({
          groupId: gId,
          groupTitle: gDoc?.title || gDoc?.name || 'Class Batch',
          groupCode: gDoc?.code || '',
          subject: gDoc?.subject || '',
          scheduleTime: gDoc?.scheduleTime || '',
          classesCount: bItem.classesSet.size,
          studentsCount: bItem.sessionsCount,
          pendingAmount: bItem.pendingAmount,
          pendingCount: bItem.pendingCount,
          validatedAmount: bItem.validatedAmount,
          validatedCount: bItem.validatedCount,
          approvedRevenue: bItem.validatedAmount,
          unpaidBalance: bItem.pendingAmount + bItem.validatedAmount,
          processedAmount: bItem.processedAmount,
          processedCount: bItem.processedCount,
          totalRevenue: bItem.totalEarned,
          classes: classesArray,
        });
      }

      // Also include assigned batches with 0 sessions in this period
      allGroups.forEach((g) => {
        const gId = g._id.toString();
        const isAssigned =
          g.teacherId?.toString() === tId ||
          g.teachers?.some((t) => t.toString() === tId) ||
          tDoc?.assignedBatches?.includes(g.title) ||
          tDoc?.assignedBatches?.includes(gId);

        if (isAssigned && !summary.batchesMap.has(gId)) {
          batchesList.push({
            groupId: gId,
            groupTitle: g.title || g.name || 'Class Batch',
            groupCode: g.code || '',
            subject: g.subject || '',
            scheduleTime: g.scheduleTime || '',
            classesCount: 0,
            studentsCount: 0,
            pendingAmount: 0,
            pendingCount: 0,
            validatedAmount: 0,
            validatedCount: 0,
            approvedRevenue: 0,
            unpaidBalance: 0,
            processedAmount: 0,
            processedCount: 0,
            totalRevenue: 0,
            classes: [],
          });
        }
      });

      // Sort batches: most active first
      batchesList.sort((a, b) => b.classesCount - a.classesCount || a.groupTitle.localeCompare(b.groupTitle));

      const resolvedComp = normalizeTeacherCompConfig(tDoc);
      results.push({
        teacherId: tId,
        teacher: {
          id: tId,
          name: tDoc?.name || 'Teacher',
          avatarUrl: tDoc?.avatarUrl || '',
          phoneNumber: tDoc?.phoneNumber || tDoc?.phone || '',
          email: tDoc?.email || '',
          subject: tDoc?.subject || tDoc?.specialization || tDoc?.instruments?.[0] || 'Music',
          payoutType: resolvedComp.payoutModel,
          commissionPercentage: resolvedComp.commissionPercent,
          hourlyOrClassRate: resolvedComp.payoutModel === 'CLASS_RATE' ? resolvedComp.classRate : 0,
          upiId: tDoc?.upiId || '',
          bankDetails: {
            accountNumber: tDoc?.bankAccountNumber || '',
            ifsc: tDoc?.bankIfsc || '',
            bankName: tDoc?.bankName || '',
          },
        },
        pendingAmount: summary.pendingAmount,
        pendingCount: summary.pendingCount,
        validatedAmount: summary.validatedAmount,
        validatedCount: summary.validatedCount,
        approvedRevenue: summary.validatedAmount,
        unpaidBalance: summary.pendingAmount + summary.validatedAmount,
        processedAmount: summary.processedAmount,
        processedCount: summary.processedCount,
        reversedAmount: summary.reversedAmount,
        reversedCount: summary.reversedCount,
        totalEarned: summary.totalEarned,
        totalSessions: summary.totalSessions,
        totalClasses: summary.classesSet.size,
        classesCount: summary.classesSet.size,
        studentsCount: summary.totalSessions,
        batchesCount: batchesList.length,
        batches: batchesList,
      });
    }

    // Sort by unpaid balance descending, then total earned, then name
    results.sort(
      (a, b) =>
        b.unpaidBalance - a.unpaidBalance ||
        b.totalEarned - a.totalEarned ||
        (a.teacher?.name || '').localeCompare(b.teacher?.name || '')
    );
    return results;
  }

  /**
   * 7. List Processed Disbursement Batches
   */
  async getPayoutBatches() {
    const records = await TeacherLedger.find({ payoutBatchId: { $ne: null } })
      .sort({ processedAt: -1 })
      .lean();

    const batchMap = new Map();
    records.forEach((r) => {
      const bId = r.payoutBatchId;
      if (!batchMap.has(bId)) {
        batchMap.set(bId, {
          batchId: bId,
          processedAt: r.processedAt,
          paymentMethod: r.paymentMethod || 'BANK_TRANSFER',
          paymentReference: r.paymentReference || '',
          notes: r.notes || '',
          totalAmount: 0,
          recordCount: 0,
          teacherIds: new Set(),
        });
      }

      const b = batchMap.get(bId);
      b.totalAmount += Number(r.calculatedAmount) || 0;
      b.recordCount += 1;
      if (r.teacherId) b.teacherIds.add(r.teacherId.toString());
    });

    return [...batchMap.values()].map((b) => ({
      ...b,
      teacherCount: b.teacherIds.size,
      teacherIds: undefined,
    }));
  }

  /**
   * 8. Aggregated Completed / Disbursed Payouts Summary
   * Filters on status: 'PROCESSED'
   * Returns per-teacher historical settlement summaries and global disbursement KPIs
   */
  async getCompletedPayoutsSummary(filter = {}) {
    const query = { status: 'PROCESSED' };

    if (filter.teacherId && filter.teacherId !== 'ALL') {
      query.teacherId = toIdMatch(filter.teacherId);
    }

    const utcProcessedRange = toUtcDateRange(filter.startDate, filter.endDate);
    if (utcProcessedRange) {
      query.processedAt = utcProcessedRange;
    }

    const records = await TeacherLedger.find(query).sort({ processedAt: -1 }).lean();

    const teacherMap = new Map();
    let totalDisbursedLifetime = 0;
    const globalBatchesSet = new Set();
    const globalTeachersSet = new Set();
    const globalClassesSet = new Set();

    records.forEach((r) => {
      const tId = r.teacherId?.toString() || 'unknown';
      const amt = Number(r.calculatedAmount) || 0;
      totalDisbursedLifetime += amt;
      if (r.payoutBatchId) globalBatchesSet.add(r.payoutBatchId);
      if (tId !== 'unknown') globalTeachersSet.add(tId);

      const dateStr = r.classDate ? new Date(r.classDate).toISOString().split('T')[0] : 'date';
      const gId = r.groupId?.toString() || 'group';
      const classKey = `${dateStr}__${gId}`;
      globalClassesSet.add(`${tId}__${classKey}`);

      if (!teacherMap.has(tId)) {
        teacherMap.set(tId, {
          teacherId: tId,
          totalDisbursed: 0,
          totalSessions: 0,
          classIds: new Set(),
          batchIds: new Set(),
          latestPaymentDate: r.processedAt || r.updatedAt || r.createdAt,
          latestBatchId: r.payoutBatchId || '',
          paymentMethods: new Set(),
        });
      }

      const item = teacherMap.get(tId);
      item.totalDisbursed += amt;
      item.totalSessions += 1;
      item.classIds.add(classKey);
      if (r.payoutBatchId) item.batchIds.add(r.payoutBatchId);
      if (r.paymentMethod) item.paymentMethods.add(r.paymentMethod);
      if (r.processedAt && (!item.latestPaymentDate || new Date(r.processedAt) > new Date(item.latestPaymentDate))) {
        item.latestPaymentDate = r.processedAt;
        item.latestBatchId = r.payoutBatchId || '';
      }
    });

    // Hydrate all registered teachers in the academy
    const [allTeachers, allTeacherUsers] = await Promise.all([
      Teacher.find({}).lean().catch(() => []),
      User.find({ role: 'teacher' }).lean().catch(() => []),
    ]);

    const identityMap = new Map();
    allTeacherUsers.forEach((u) => identityMap.set(u._id.toString(), u));
    allTeachers.forEach((t) => identityMap.set(t._id.toString(), { ...identityMap.get(t._id.toString()), ...t }));

    // Include all registered teachers even if they haven't had a payout yet
    for (const [tId, tDoc] of identityMap.entries()) {
      if (!teacherMap.has(tId)) {
        teacherMap.set(tId, {
          teacherId: tId,
          totalDisbursed: 0,
          totalSessions: 0,
          classIds: new Set(),
          batchIds: new Set(),
          latestPaymentDate: null,
          latestBatchId: '',
          paymentMethods: new Set(),
        });
      }
    }

    const teacherSummaries = [];
    for (const [tId, item] of teacherMap.entries()) {
      if (tId === 'unknown') continue;
      const tDoc = identityMap.get(tId);
      const resolvedComp = normalizeTeacherCompConfig(tDoc);
      teacherSummaries.push({
        teacherId: tId,
        teacher: {
          id: tId,
          name: tDoc?.name || 'Teacher',
          avatarUrl: tDoc?.avatarUrl || '',
          phoneNumber: tDoc?.phoneNumber || tDoc?.phone || '',
          email: tDoc?.email || '',
          subject: tDoc?.subject || tDoc?.specialization || tDoc?.instruments?.[0] || 'Music',
          payoutType: resolvedComp.payoutModel,
          commissionPercentage: resolvedComp.commissionPercent,
          hourlyOrClassRate: resolvedComp.payoutModel === 'CLASS_RATE' ? resolvedComp.classRate : 0,
        },
        totalDisbursed: item.totalDisbursed,
        totalSessions: item.totalSessions,
        classesCount: item.classIds.size,
        batchesCount: item.batchIds.size,
        latestPaymentDate: item.latestPaymentDate,
        latestBatchId: item.latestBatchId,
        paymentMethods: Array.from(item.paymentMethods),
        hasCompletedPayout: item.totalDisbursed > 0,
      });
    }

    // Sort by total disbursed descending, then name
    teacherSummaries.sort((a, b) => b.totalDisbursed - a.totalDisbursed || (a.teacher?.name || '').localeCompare(b.teacher?.name || ''));

    return {
      kpis: {
        totalDisbursedLifetime,
        totalBatchesCount: globalBatchesSet.size,
        teachersPaidCount: globalTeachersSet.size,
        totalSessionsSettled: records.length,
        totalClassesSettled: globalClassesSet.size,
      },
      teachers: teacherSummaries,
    };
  }
}

const payoutService = new PayoutService();
payoutService.toIdCandidates = toIdCandidates;
payoutService.toIdMatch = toIdMatch;
payoutService.toUtcDateRange = toUtcDateRange;
payoutService.extractUtcDateStr = extractUtcDateStr;
payoutService.hasExplicitNumber = hasExplicitNumber;
payoutService.normalizeTeacherCompConfig = normalizeTeacherCompConfig;

module.exports = payoutService;
