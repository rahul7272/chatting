const Attendance = require('../models/Attendance');
const creditService = require('./credit.service');
const payoutService = require('./payout.service');

const ALLOWED_STATUSES = new Set(['PRESENT', 'ABSENT', 'LEAVE', 'EXCUSED']);

class AttendanceService {
  async processClassAttendance({ groupId, teacherId, classDate, records }) {
    const results = [];

    for (const item of records) {
      if (!item || !item.studentId || !item.status) continue;
      const status = String(item.status).trim().toUpperCase();
      if (!ALLOWED_STATUSES.has(status)) continue;

      const isDeductible = status === 'PRESENT' || status === 'ABSENT';
      const attendance = await Attendance.create({
        groupId,
        studentId: item.studentId,
        teacherId,
        classDate: new Date(classDate),
        status,
        markedBy: teacherId,
        creditDeducted: false,
        payoutCalculated: false,
      });

      // Only PRESENT and ABSENT attempt to deduct 1 credit (-1) (clamped at >= 0) and credit teacher payout; LEAVE/EXCUSED/empty never do
      if (isDeductible) {
        const reason = status === 'PRESENT' ? 'CLASS_ATTENDANCE' : 'UNEXCUSED_ABSENCE';
        const remainingBalance = await creditService.deductCreditForClass(item.studentId, attendance._id, reason);
        attendance.creditDeducted = remainingBalance !== null && remainingBalance !== undefined;

        // Teacher payout is earned in both cases (PRESENT and unexcused ABSENT)
        await payoutService.recordTeacherEarning({
          teacherId,
          studentId: item.studentId,
          groupId,
          attendanceId: attendance._id,
          classDate: new Date(classDate),
          attendanceStatus: status,
        });
        attendance.payoutCalculated = true;

        await attendance.save();
      }

      results.push(attendance);
    }

    return results;
  }

  async getBatchAttendance(groupId) {
    return await Attendance.find({ groupId })
      .populate('studentId', 'name phoneNumber avatarUrl')
      .sort({ classDate: -1 });
  }
}

module.exports = new AttendanceService();
