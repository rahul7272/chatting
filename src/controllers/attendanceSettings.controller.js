const AttendanceSettings = require('../models/AttendanceSettings');
const {
  ALL_STUDENT_STATUSES,
  ALL_TEACHER_STATUSES,
} = require('../models/AttendanceSettings');
const { writeAuditLog } = require('../utils/auditLogger');
const { successResponse, errorResponse } = require('../utils/response');
const statusCodes = require('../constants/statusCodes');
const socketEvents = require('../constants/socketEvents');

/**
 * GET /api/v1/attendance/settings
 */
const getSettings = async (req, res, next) => {
  try {
    const settings = await AttendanceSettings.getSingleton();
    return successResponse(res, {
      settings,
      availableStudentStatuses: ALL_STUDENT_STATUSES,
      availableTeacherStatuses: ALL_TEACHER_STATUSES,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/v1/attendance/settings
 */
const updateSettings = async (req, res, next) => {
  try {
    const previous = await AttendanceSettings.getSingleton();
    const body = req.body || {};
    const updates = {};

    if (Array.isArray(body.permittedStudentStatuses)) {
      const cleaned = body.permittedStudentStatuses
        .map((s) => String(s).trim().toUpperCase())
        .filter((s) => ALL_STUDENT_STATUSES.includes(s));
      if (!cleaned.includes('PRESENT') || !cleaned.includes('ABSENT')) {
        return errorResponse(
          res,
          'Student permitted statuses must include PRESENT and ABSENT.',
          statusCodes.BAD_REQUEST
        );
      }
      updates.permittedStudentStatuses = [...new Set(cleaned)];
    }

    if (Array.isArray(body.permittedTeacherStatuses)) {
      const cleaned = body.permittedTeacherStatuses
        .map((s) => String(s).trim().toUpperCase())
        .filter((s) => ALL_TEACHER_STATUSES.includes(s));
      if (!cleaned.includes('PRESENT') || !cleaned.includes('ABSENT')) {
        return errorResponse(
          res,
          'Teacher permitted statuses must include PRESENT and ABSENT.',
          statusCodes.BAD_REQUEST
        );
      }
      updates.permittedTeacherStatuses = [...new Set(cleaned)];
    }

    if (body.attendanceMode !== undefined) {
      const mode = String(body.attendanceMode).trim().toUpperCase();
      if (!['SESSION_BASED', 'DAILY'].includes(mode)) {
        return errorResponse(res, 'attendanceMode must be SESSION_BASED or DAILY.', statusCodes.BAD_REQUEST);
      }
      updates.attendanceMode = mode;
    }

    if (body.minimumAttendancePercentage !== undefined) {
      const val = Number(body.minimumAttendancePercentage);
      if (!Number.isFinite(val) || val < 1 || val > 100) {
        return errorResponse(
          res,
          'minimumAttendancePercentage must be between 1 and 100.',
          statusCodes.BAD_REQUEST
        );
      }
      updates.minimumAttendancePercentage = Math.round(val);
    }

    if (body.lateArrivalGraceMinutes !== undefined) {
      const val = Number(body.lateArrivalGraceMinutes);
      if (!Number.isFinite(val) || val < 0 || val > 180) {
        return errorResponse(
          res,
          'lateArrivalGraceMinutes must be between 0 and 180.',
          statusCodes.BAD_REQUEST
        );
      }
      updates.lateArrivalGraceMinutes = Math.round(val);
    }

    if (body.halfDayWeight !== undefined) {
      const val = Number(body.halfDayWeight);
      if (![0, 0.5, 1].includes(val)) {
        return errorResponse(res, 'halfDayWeight must be 0, 0.5, or 1.', statusCodes.BAD_REQUEST);
      }
      updates.halfDayWeight = val;
    }

    if (body.teacherCanEditPastDays !== undefined) {
      const val = Number(body.teacherCanEditPastDays);
      if (!Number.isFinite(val) || val < 0 || val > 30) {
        return errorResponse(
          res,
          'teacherCanEditPastDays must be between 0 and 30.',
          statusCodes.BAD_REQUEST
        );
      }
      updates.teacherCanEditPastDays = Math.round(val);
    }

    const booleanFields = [
      'lateCountsAsPresent',
      'deductCreditOnLate',
      'deductCreditOnHalfDay',
      'teacherCanMarkStudentAttendance',
      'adminUnrestrictedEdit',
      'enforceClassStartTimeForTeachers',
      'allowFutureDates',
    ];
    for (const field of booleanFields) {
      if (body[field] !== undefined) {
        updates[field] = Boolean(body[field]);
      }
    }

    updates.updatedBy = req.user?.name || 'Admin Console';

    const updated = await AttendanceSettings.findOneAndUpdate(
      { key: 'global' },
      { $set: { key: 'global', ...updates } },
      { upsert: true, new: true, runValidators: true }
    ).lean();

    await writeAuditLog({
      req,
      action: 'ATTENDANCE_SETTINGS_UPDATED',
      entity: 'AttendanceSettings',
      entityId: updated?._id || 'global',
      oldValue: previous,
      newValue: updated,
    });

    try {
      const { broadcast } = require('../config/socket');
      broadcast(socketEvents.ATTENDANCE_SETTINGS_UPDATED, { settings: updated }, null);
    } catch (_) {}

    return successResponse(
      res,
      {
        settings: updated,
        availableStudentStatuses: ALL_STUDENT_STATUSES,
        availableTeacherStatuses: ALL_TEACHER_STATUSES,
      },
      'Attendance settings updated successfully.'
    );
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getSettings,
  updateSettings,
};
