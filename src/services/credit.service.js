const Credit = require('../models/Credit');
const Student = require('../models/Student');
const User = require('../models/User');
const RenewalTask = require('../models/RenewalTask');
const {
  clampNonNegativeCredits,
  computeAttendanceDeduction,
  computeManualCreditAdjustment,
} = require('../utils/creditHelpers');

async function findStudentDoc(studentId) {
  if (!studentId) return null;
  const s = await Student.findById(studentId);
  if (s) return s;
  return await User.findById(studentId);
}

class CreditService {
  async deductCreditForClass(studentId, attendanceId, reason = 'CLASS_ATTENDANCE') {
    const student = await findStudentDoc(studentId);
    if (!student) return null;

    const ded = computeAttendanceDeduction(student.enrolledCreditBalance, 1);

    if (ded.shouldDeduct || ded.healLegacyNegative) {
      student.enrolledCreditBalance = ded.newBalance;
      await student.save({ validateModifiedOnly: true });
    }

    if (ded.shouldDeduct) {
      await Credit.create({
        studentId: student._id,
        delta: ded.actualDelta,
        resultingBalance: ded.newBalance,
        reason,
        referenceId: attendanceId,
      });
    }

    // Check low-credit threshold (<= 1) to create Renewal Task
    if (ded.newBalance <= 1) {
      const existingTask = await RenewalTask.findOne({ studentId: student._id, status: 'PENDING' });
      if (!existingTask) {
        await RenewalTask.create({
          studentId: student._id,
          currentBalance: ded.newBalance,
          status: 'PENDING',
        });
      }
    }

    return ded.shouldDeduct ? ded.newBalance : null;
  }

  async adjustStudentCredits({ studentId, delta, reason, adjustedBy, notes }) {
    const student = await findStudentDoc(studentId);
    if (!student) throw new Error('Student not found');

    const adj = computeManualCreditAdjustment(student.enrolledCreditBalance, delta);
    if (!adj.allowed) {
      const err = new Error(adj.error);
      err.statusCode = 400;
      throw err;
    }

    student.enrolledCreditBalance = adj.newBalance;
    await student.save({ validateModifiedOnly: true });

    const record = await Credit.create({
      studentId,
      delta: adj.delta,
      resultingBalance: adj.newBalance,
      reason,
      adjustedBy,
      notes,
    });

    if (adj.newBalance > 1) {
      await RenewalTask.updateMany(
        { studentId, status: 'PENDING' },
        { status: 'RENEWED', lastFollowUpAt: new Date() }
      );
    }

    return { record, newBalance: adj.newBalance };
  }

  async getStudentBalanceAndHistory(studentId) {
    const [user, history] = await Promise.all([
      findStudentDoc(studentId),
      Credit.find({ studentId }).sort({ createdAt: -1 }),
    ]);

    return {
      balance: user ? clampNonNegativeCredits(user.enrolledCreditBalance, 0) : 0,
      history,
    };
  }
}

module.exports = new CreditService();
