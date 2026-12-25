const mongoose = require('mongoose');
const Credit = require('../models/Credit');
const User = require('../models/User');
const Student = require('../models/Student');
const Admin = require('../models/Admin');
const RenewalTask = require('../models/RenewalTask');
const Attendance = require('../models/Attendance');
const Group = require('../models/Group');
const Teacher = require('../models/Teacher');
const payoutService = require('../services/payout.service');
const { createInvoiceForCreditAdjustment } = require('./invoice.controller');
const { broadcastToUsers } = require('../config/socket');
const { extractFrequencyInput, parseFrequencyRate, parseStudentFee } = require('../utils/studentBilling');
const { clampNonNegativeCredits, computeManualCreditAdjustment } = require('../utils/creditHelpers');
const { successResponse, errorResponse } = require('../utils/response');
const statusCodes = require('../constants/statusCodes');

// Helper to reliably locate student in Student or User model
const findStudent = async (id) => {
  if (!id) return null;
  let s = await Student.findById(id);
  if (!s) s = await User.findById(id);
  return s;
};

const getStudentCredits = async (req, res, next) => {
  try {
    const studentId = req.params.studentId || req.user.userId;
    const student = await findStudent(studentId);

    if (!student) {
      return errorResponse(res, 'Student not found.', statusCodes.NOT_FOUND);
    }

    const targetIds = [student._id];
    if (studentId && !targetIds.some(id => id.toString() === studentId.toString())) {
      targetIds.push(studentId);
    }
    try {
      if (student.phone) {
        const alt = student.constructor.modelName === 'Student'
          ? await User.findOne({ phone: student.phone }).select('_id')
          : await Student.findOne({ phone: student.phone }).select('_id');
        if (alt && !targetIds.some(id => id.toString() === alt._id.toString())) {
          targetIds.push(alt._id);
        }
      }
    } catch (_) {}

    const rawHistory = await Credit.find({ studentId: { $in: targetIds } })
      .populate(
        'invoiceId',
        'invoiceNumber invoiceType invoiceDateDisplay taxableAmount totalTaxAmount totalAmount receivedAmount balanceAmount paymentStatus sentToStudent'
      )
      .sort({ createdAt: -1 })
      .lean();

    // Collect all valid Attendance reference IDs
    const attendanceIds = rawHistory
      .map(h => h.referenceId)
      .filter(id => id && mongoose.Types.ObjectId.isValid(id));

    const attendanceMap = {};
    if (attendanceIds.length > 0) {
      const attendances = await Attendance.find({ _id: { $in: attendanceIds } })
        .populate('groupId', 'title code subject')
        .populate('teacherId', 'name')
        .lean();

      // Check for teachers stored in User model as fallback
      const unresolvedTeacherIds = [];
      for (const att of attendances) {
        if (att.teacherId && (!att.teacherId.name || typeof att.teacherId === 'string')) {
          unresolvedTeacherIds.push(att.teacherId._id || att.teacherId);
        }
      }

      let userTeacherMap = {};
      if (unresolvedTeacherIds.length > 0) {
        const users = await User.find({ _id: { $in: unresolvedTeacherIds } }).select('name').lean();
        for (const u of users) {
          userTeacherMap[u._id.toString()] = u.name;
        }
      }

      for (const att of attendances) {
        let tName = '';
        if (att.teacherId && typeof att.teacherId === 'object' && att.teacherId.name) {
          tName = att.teacherId.name;
        } else if (att.teacherId) {
          const tIdStr = (att.teacherId._id || att.teacherId).toString();
          tName = userTeacherMap[tIdStr] || '';
        }

        const grp = att.groupId && typeof att.groupId === 'object' ? att.groupId : {};
        attendanceMap[att._id.toString()] = {
          batchName: grp.title || grp.name || '',
          subject: grp.subject || '',
          batchCode: grp.code || '',
          teacherName: tName,
          sessionTime: att.sessionTime || '',
          classDate: att.classDate || null,
          status: att.status || '',
        };
      }
    }

    const history = rawHistory.map((item) => {
      const classDetails = item.referenceId ? attendanceMap[item.referenceId.toString()] || null : null;
      const populatedInv = item.invoiceId && typeof item.invoiceId === 'object' ? item.invoiceId : null;
      const invoiceIdStr = populatedInv ? populatedInv._id?.toString() : item.invoiceId ? item.invoiceId.toString() : '';
      const invoiceNo = populatedInv?.invoiceNumber || item.invoiceNo || '';
      const invoiceSummary = populatedInv
        ? {
            id: populatedInv._id?.toString() || '',
            invoiceNumber: populatedInv.invoiceNumber || '',
            invoiceType: populatedInv.invoiceType || 'TAX_INVOICE',
            invoiceDateDisplay: populatedInv.invoiceDateDisplay || '',
            taxableAmount: Number(populatedInv.taxableAmount || 0),
            totalTaxAmount: Number(populatedInv.totalTaxAmount || 0),
            totalAmount: Number(populatedInv.totalAmount || 0),
            receivedAmount: Number(populatedInv.receivedAmount || 0),
            balanceAmount: Number(populatedInv.balanceAmount || 0),
            paymentStatus: populatedInv.paymentStatus || 'PAID',
            sentToStudent: populatedInv.sentToStudent !== false,
          }
        : null;

      return {
        ...item,
        resultingBalance: clampNonNegativeCredits(item.resultingBalance, 0),
        invoiceId: invoiceIdStr || null,
        invoiceNo,
        invoiceSummary,
        classDetails,
      };
    });

    return successResponse(res, {
      studentId: student._id,
      name: student.name,
      balance: clampNonNegativeCredits(student.enrolledCreditBalance, 0),
      history,
    });
  } catch (err) {
    next(err);
  }
};

const adjustCredits = async (req, res, next) => {
  try {
    const {
      studentId,
      delta,
      reason,
      notes,
      generateInvoice = false,
      sendToStudent = true,
      invoiceDetails = {},
    } = req.body;
    const adjustedBy = req.user?.userId && mongoose.Types.ObjectId.isValid(req.user.userId)
      ? req.user.userId
      : null;

    if (!studentId || delta === undefined || !reason) {
      return errorResponse(res, 'studentId, delta, and reason are required.', statusCodes.BAD_REQUEST);
    }

    const freqParsed = parseFrequencyRate(extractFrequencyInput(req.body));
    if (freqParsed.provided && !freqParsed.valid) {
      return errorResponse(res, 'Frequency Rate must be at least 1 class.', statusCodes.BAD_REQUEST);
    }
    const feeParsed = parseStudentFee(req.body.fee);
    if (feeParsed.provided && !feeParsed.valid) {
      return errorResponse(res, 'Fee must be a non-negative number.', statusCodes.BAD_REQUEST);
    }

    const student = await findStudent(studentId);
    if (!student) {
      return errorResponse(res, 'Student not found.', statusCodes.NOT_FOUND);
    }

    const adj = computeManualCreditAdjustment(student.enrolledCreditBalance, delta);
    if (!adj.allowed) {
      return errorResponse(res, adj.error, statusCodes.BAD_REQUEST);
    }

    const numericDelta = adj.delta;
    const newBalance = adj.newBalance;
    student.enrolledCreditBalance = newBalance;
    if (freqParsed.provided && freqParsed.valid) {
      student.frequencyRate = freqParsed.value;
      student.packageClasses = freqParsed.value;
    }
    if (feeParsed.provided && feeParsed.valid) {
      student.fee = feeParsed.value;
    }
    await student.save({ validateModifiedOnly: true });

    // Keep corresponding account in other collection in sync if exists
    try {
      const otherAccount = student.constructor.modelName === 'Student'
        ? await User.findById(studentId)
        : await Student.findById(studentId);
      if (otherAccount) {
        otherAccount.enrolledCreditBalance = newBalance;
        if (freqParsed.provided && freqParsed.valid) {
          otherAccount.frequencyRate = freqParsed.value;
          otherAccount.packageClasses = freqParsed.value;
        }
        if (feeParsed.provided && feeParsed.valid) {
          otherAccount.fee = feeParsed.value;
        }
        await otherAccount.save({ validateModifiedOnly: true });
      }
    } catch (_) {}

    const record = await Credit.create({
      studentId: student._id,
      delta: numericDelta,
      resultingBalance: newBalance,
      reason,
      adjustedBy,
      notes: notes || '',
    });

    let createdInvoice = null;
    if (generateInvoice && numericDelta > 0) {
      createdInvoice = await createInvoiceForCreditAdjustment({
        student,
        creditRecord: record,
        creditsAdded: numericDelta,
        invoiceDetails: invoiceDetails || {},
        sendToStudent: sendToStudent !== false,
        issuedBy: req.user?.userId || null,
        issuedByName: req.user?.name || 'Academy Admin',
      });
      record.invoiceId = createdInvoice._id;
      record.invoiceNo = createdInvoice.invoiceNumber;
      await record.save();
    }

    // Emit live balance update to student app
    try {
      broadcastToUsers(
        'credits_updated',
        {
          studentId: student._id.toString(),
          currentBalance: newBalance,
          delta: numericDelta,
          invoiceId: createdInvoice?._id?.toString() || null,
          invoiceNumber: createdInvoice?.invoiceNumber || '',
        },
        [student._id.toString()]
      );
    } catch (_) {}

    // If topup renewed and balance > 1, resolve pending renewal task
    if (newBalance > 1) {
      await RenewalTask.updateMany(
        { studentId: student._id, status: 'PENDING' },
        { status: 'RENEWED', lastFollowUpAt: new Date() }
      );
    }

    // Automatically recalculate unvalidated PENDING payouts whenever billing fee or frequency changed
    let recalculatedPendingCount = 0;
    if ((freqParsed.provided && freqParsed.valid) || (feeParsed.provided && feeParsed.valid)) {
      const recalc = await payoutService.recalculatePendingForStudent(student._id);
      recalculatedPendingCount = recalc.updatedCount || 0;
    }

    return successResponse(
      res,
      {
        record,
        currentBalance: newBalance,
        student,
        recalculatedPendingCount,
        invoice: createdInvoice,
      },
      createdInvoice
        ? `Credits updated & Tax Invoice ${createdInvoice.invoiceNumber} generated.`
        : 'Credits successfully adjusted.'
    );
  } catch (err) {
    next(err);
  }
};

const escapeRegex = (val) => String(val || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const getAllTransactions = async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const flow = String(req.query.flow || 'ALL').toUpperCase();
    const reason = String(req.query.reason || 'ALL').toUpperCase();
    const studentIdParam = String(req.query.studentId || '').trim();
    const search = String(req.query.search || '').trim();
    const startDateRaw = String(req.query.startDate || '').trim();
    const endDateRaw = String(req.query.endDate || '').trim();

    const filter = {};

    if (flow === 'ADDED') {
      filter.delta = { $gt: 0 };
    } else if (flow === 'DEDUCTED') {
      filter.delta = { $lt: 0 };
    }

    if (reason && reason !== 'ALL') {
      filter.reason = reason;
    }

    if (studentIdParam && studentIdParam !== 'ALL' && mongoose.Types.ObjectId.isValid(studentIdParam)) {
      filter.studentId = new mongoose.Types.ObjectId(studentIdParam);
    }

    if (startDateRaw || endDateRaw) {
      const dateCond = {};
      if (startDateRaw && /^\d{4}-\d{2}-\d{2}$/.test(startDateRaw)) {
        const sDt = new Date(`${startDateRaw}T00:00:00.000+05:30`);
        if (!Number.isNaN(sDt.getTime())) dateCond.$gte = sDt;
      }
      if (endDateRaw && /^\d{4}-\d{2}-\d{2}$/.test(endDateRaw)) {
        const eDt = new Date(`${endDateRaw}T23:59:59.999+05:30`);
        if (!Number.isNaN(eDt.getTime())) dateCond.$lte = eDt;
      }
      if (Object.keys(dateCond).length > 0) {
        filter.createdAt = dateCond;
      }
    }

    if (search) {
      const regex = new RegExp(escapeRegex(search), 'i');
      const studentSearchFilter = {
        $or: [
          { name: regex },
          { email: regex },
          { phoneNumber: regex },
          { enrollmentNo: regex },
          { batchName: regex },
        ],
      };

      const [matchedStudents, matchedUsers] = await Promise.all([
        Student.find(studentSearchFilter).select('_id').lean(),
        User.find(studentSearchFilter).select('_id').lean(),
      ]);
      const matchedIds = Array.from(
        new Set([...matchedStudents, ...matchedUsers].map((d) => d._id.toString()))
      ).map((id) => new mongoose.Types.ObjectId(id));

      filter.$or = [
        { reason: regex },
        { notes: regex },
        ...(matchedIds.length > 0 ? [{ studentId: { $in: matchedIds } }] : []),
      ];
    }

    const skip = (page - 1) * limit;

    const [rawHistory, aggStats] = await Promise.all([
      Credit.find(filter)
        .populate(
          'studentId',
          'name email phoneNumber enrollmentNo instruments enrolledCreditBalance createdAt admissionDate batchName teacherName'
        )
        .populate(
          'invoiceId',
          'invoiceNumber invoiceType invoiceDateDisplay taxableAmount totalTaxAmount totalAmount receivedAmount balanceAmount paymentStatus sentToStudent'
        )
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Credit.aggregate([
        { $match: filter },
        {
          $group: {
            _id: null,
            totalCount: { $sum: 1 },
            totalAdded: {
              $sum: { $cond: [{ $gt: ['$delta', 0] }, '$delta', 0] },
            },
            totalDeducted: {
              $sum: { $cond: [{ $lt: ['$delta', 0] }, { $abs: '$delta' }, 0] },
            },
            netDelta: { $sum: '$delta' },
            studentIds: { $addToSet: '$studentId' },
          },
        },
      ]),
    ]);

    // Fallback resolve any studentId pointing to User model & resolve adjustedBy actor across Admin/Teacher/User
    const missingStudentIds = [];
    const actorIds = new Set();
    for (const tx of rawHistory) {
      if (tx.studentId && typeof tx.studentId !== 'object' && mongoose.Types.ObjectId.isValid(tx.studentId)) {
        missingStudentIds.push(tx.studentId);
      }
      if (tx.adjustedBy && mongoose.Types.ObjectId.isValid(tx.adjustedBy)) {
        actorIds.add(tx.adjustedBy.toString());
      }
    }

    const actorIdArr = Array.from(actorIds).map((id) => new mongoose.Types.ObjectId(id));
    const [fallbackUsers, adminActors, teacherActors, userActors] = await Promise.all([
      missingStudentIds.length > 0
        ? User.find({ _id: { $in: missingStudentIds } })
            .select('name email phoneNumber enrollmentNo instruments enrolledCreditBalance createdAt admissionDate batchName teacherName')
            .lean()
        : Promise.resolve([]),
      actorIdArr.length > 0
        ? Admin.find({ _id: { $in: actorIdArr } }).select('name email role').lean()
        : Promise.resolve([]),
      actorIdArr.length > 0
        ? Teacher.find({ _id: { $in: actorIdArr } }).select('name email').lean()
        : Promise.resolve([]),
      actorIdArr.length > 0
        ? User.find({ _id: { $in: actorIdArr } }).select('name email role').lean()
        : Promise.resolve([]),
    ]);

    const fallbackStudentMap = new Map(fallbackUsers.map((u) => [u._id.toString(), u]));
    const actorMap = new Map();
    for (const u of userActors) {
      actorMap.set(u._id.toString(), { id: u._id.toString(), name: u.name || 'User', role: u.role || 'USER' });
    }
    for (const t of teacherActors) {
      actorMap.set(t._id.toString(), { id: t._id.toString(), name: t.name || 'Teacher', role: 'TEACHER' });
    }
    for (const a of adminActors) {
      actorMap.set(a._id.toString(), { id: a._id.toString(), name: a.name || 'Admin', role: a.role || 'ADMIN' });
    }

    const transactions = rawHistory.map((tx) => {
      let resolvedStudent = tx.studentId;
      if (resolvedStudent && typeof resolvedStudent !== 'object') {
        resolvedStudent = fallbackStudentMap.get(resolvedStudent.toString()) || resolvedStudent;
      }
      const actorStr = tx.adjustedBy ? tx.adjustedBy.toString() : '';
      const adjustedByActor = actorStr ? actorMap.get(actorStr) || null : null;

      const populatedInv = tx.invoiceId && typeof tx.invoiceId === 'object' ? tx.invoiceId : null;
      const invoiceIdStr = populatedInv ? populatedInv._id?.toString() : tx.invoiceId ? tx.invoiceId.toString() : '';
      const invoiceNo = populatedInv?.invoiceNumber || tx.invoiceNo || '';

      return {
        ...tx,
        studentId: resolvedStudent,
        adjustedByActor,
        invoiceId: invoiceIdStr || null,
        invoiceNo,
        invoiceSummary: populatedInv
          ? {
              id: populatedInv._id?.toString() || '',
              invoiceNumber: populatedInv.invoiceNumber || '',
              totalAmount: Number(populatedInv.totalAmount || 0),
              paymentStatus: populatedInv.paymentStatus || 'PAID',
              invoiceDateDisplay: populatedInv.invoiceDateDisplay || '',
            }
          : null,
      };
    });

    const statsRow = aggStats[0] || {
      totalCount: 0,
      totalAdded: 0,
      totalDeducted: 0,
      netDelta: 0,
      studentIds: [],
    };

    const total = statsRow.totalCount || 0;
    const summary = {
      totalCount: total,
      totalAdded: statsRow.totalAdded || 0,
      totalDeducted: statsRow.totalDeducted || 0,
      netDelta: statsRow.netDelta || 0,
      uniqueStudentsCount: Array.isArray(statsRow.studentIds) ? statsRow.studentIds.filter(Boolean).length : 0,
    };

    return successResponse(res, {
      transactions,
      summary,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (err) {
    next(err);
  }
};

const requestRenewal = async (req, res, next) => {
  try {
    const studentId = req.user.userId;
    const student = await findStudent(studentId);
    if (!student) {
      return errorResponse(res, 'Student account not found.', statusCodes.NOT_FOUND);
    }
    const currentBalance = clampNonNegativeCredits(student.enrolledCreditBalance, 0);
    const { packageName = '10-Class Musical Pack', requestedCredits = 10, note = '' } = req.body;

    const task = await RenewalTask.create({
      studentId: student._id,
      currentBalance,
      status: 'PENDING',
      notes: [
        {
          authorId: student._id,
          note: note ? `${packageName}: ${note}` : `Student submitted renewal request for ${packageName} (${requestedCredits} Credits).`,
        },
      ],
    });

    return successResponse(
      res,
      { task },
      'Credit renewal request submitted successfully. Academy counselors will contact you shortly.',
      statusCodes.CREATED
    );
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getStudentCredits,
  adjustCredits,
  getAllTransactions,
  requestRenewal,
};

