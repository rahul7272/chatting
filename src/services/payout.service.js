const mongoose = require('mongoose');
const TeacherLedger = require('../models/TeacherLedger');
const Student = require('../models/Student');
const Teacher = require('../models/Teacher');
const User = require('../models/User');
const Group = require('../models/Group');
const { resolveStudentBillingMetrics } = require('../utils/studentBilling');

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
   * If teacher has Fixed Class Rate: Payout = Fixed Rate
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

    // 2. Determine Payout Model
    const isFixedClassRate = teacher && teacher.payoutType === 'CLASS_RATE';
    const payoutModel = isFixedClassRate ? 'CLASS_RATE' : 'COMMISSION';
    const commissionPercent = teacher ? Number(teacher.commissionPercentage ?? 50) : 50;

    // 3. Compute Net Payout Amount & Human-readable Audit Formula
    let calculatedAmount = 0;
    let calculationFormula = '';
    const statusTag = attendanceStatus === 'ABSENT' ? ' [Absent - Billable]' : ' [Present]';

    if (isFixedClassRate) {
      calculatedAmount = teacher?.hourlyOrClassRate ? Number(teacher.hourlyOrClassRate) : 500;
      calculationFormula = `₹${calculatedAmount} Fixed Rate / Session${statusTag}`;
    } else {
      calculatedAmount = Math.round((effectiveClassFee * commissionPercent) / 100);
      calculationFormula = `(₹${studentFee} ÷ ${totalClasses}) × ${commissionPercent}% = ₹${calculatedAmount}${statusTag}`;
    }

    // 4. Normalize IDs for robust querying & upserting
    const gId = groupId?.toString();
    const sId = studentId?.toString();
    const tId = teacherId?.toString();
    const aId = attendanceId?.toString();

    // 5. Upsert ledger record
    const ledgerEntry = await TeacherLedger.findOneAndUpdate(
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
          classDate: classDate ? new Date(classDate) : new Date(),
          status: 'PENDING',
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    return ledgerEntry;
  }

  /**
   * 2. Reversing Attendance automatically reverses the payout entry
   */
  async reverseTeacherEarning(attendanceId, reason = 'ATTENDANCE_CORRECTION') {
    if (!attendanceId) return null;
    const aId = attendanceId.toString();

    return await TeacherLedger.findOneAndUpdate(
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
  }

  /**
   * 2B. Recalculate ONLY unvalidated PENDING payouts for a single student
   * (Used when an admin explicitly opts in after updating a student's fee/frequencyRate.)
   */
  async recalculatePendingForStudent(studentId) {
    if (!studentId) return { updatedCount: 0 };
    const sIdStr = studentId.toString();
    const sIdFilter = mongoose.Types.ObjectId.isValid(sIdStr)
      ? [sIdStr, new mongoose.Types.ObjectId(sIdStr)]
      : [sIdStr];

    const pendingRecords = await TeacherLedger.find({
      studentId: { $in: sIdFilter },
      status: 'PENDING',
    }).lean();

    let updatedCount = 0;
    for (const record of pendingRecords) {
      if (!record.attendanceId) continue;
      await this.recordTeacherEarning({
        teacherId: record.teacherId,
        studentId: record.studentId,
        groupId: record.groupId,
        attendanceId: record.attendanceId,
        classDate: record.classDate,
        attendanceStatus: record.attendanceStatus || 'PRESENT',
      });
      updatedCount++;
    }
    return { updatedCount };
  }

  /**
   * 3. Lock / Validate Payouts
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
      const tIdObj = mongoose.Types.ObjectId.isValid(teacherId)
        ? [teacherId.toString(), new mongoose.Types.ObjectId(teacherId)]
        : [teacherId.toString()];
      filter.teacherId = { $in: tIdObj };
    }
    if (startDate || endDate) {
      filter.classDate = {};
      if (startDate) filter.classDate.$gte = new Date(startDate);
      if (endDate) {
        const e = new Date(endDate);
        e.setHours(23, 59, 59, 999);
        filter.classDate.$lte = e;
      }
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
      const tIdObj = mongoose.Types.ObjectId.isValid(teacherId)
        ? [teacherId.toString(), new mongoose.Types.ObjectId(teacherId)]
        : [teacherId.toString()];

      const query = {
        teacherId: { $in: tIdObj },
        status: { $in: ['PENDING', 'VALIDATED'] },
      };
      if (startDate || endDate) {
        query.classDate = {};
        if (startDate) query.classDate.$gte = new Date(startDate);
        if (endDate) {
          const e = new Date(endDate);
          e.setHours(23, 59, 59, 999);
          query.classDate.$lte = e;
        }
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

      results.push({
        teacherId: tId,
        teacher: {
          id: tId,
          name: tDoc?.name || 'Teacher',
          avatarUrl: tDoc?.avatarUrl || '',
          phoneNumber: tDoc?.phoneNumber || tDoc?.phone || '',
          email: tDoc?.email || '',
          subject: tDoc?.subject || tDoc?.specialization || tDoc?.instruments?.[0] || 'Music',
          payoutType: tDoc?.payoutType === 'CLASS_RATE' ? 'CLASS_RATE' : 'COMMISSION',
          commissionPercentage: tDoc?.payoutType === 'CLASS_RATE' ? 0 : (tDoc?.commissionPercentage || 50),
          hourlyOrClassRate: tDoc?.payoutType === 'CLASS_RATE' ? (tDoc?.hourlyOrClassRate || 500) : 0,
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
      query.teacherId = filter.teacherId;
    }

    if (filter.startDate || filter.endDate) {
      query.processedAt = {};
      if (filter.startDate) query.processedAt.$gte = new Date(filter.startDate);
      if (filter.endDate) {
        const e = new Date(filter.endDate);
        e.setHours(23, 59, 59, 999);
        query.processedAt.$lte = e;
      }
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
      teacherSummaries.push({
        teacherId: tId,
        teacher: {
          id: tId,
          name: tDoc?.name || 'Teacher',
          avatarUrl: tDoc?.avatarUrl || '',
          phoneNumber: tDoc?.phoneNumber || tDoc?.phone || '',
          email: tDoc?.email || '',
          subject: tDoc?.subject || tDoc?.specialization || tDoc?.instruments?.[0] || 'Music',
          payoutType: tDoc?.payoutType === 'CLASS_RATE' ? 'CLASS_RATE' : 'COMMISSION',
          commissionPercentage: tDoc?.payoutType === 'CLASS_RATE' ? 0 : (tDoc?.commissionPercentage || 50),
          hourlyOrClassRate: tDoc?.payoutType === 'CLASS_RATE' ? (tDoc?.hourlyOrClassRate || 500) : 0,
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

module.exports = new PayoutService();
