const mongoose = require('mongoose');

const ALL_STUDENT_STATUSES = ['PRESENT', 'ABSENT', 'LEAVE', 'EXCUSED', 'LATE', 'HALF_DAY'];
const ALL_TEACHER_STATUSES = ['PRESENT', 'ABSENT', 'LATE', 'HALF_DAY', 'LEAVE'];

const DEFAULT_ATTENDANCE_SETTINGS = {
  key: 'global',
  permittedStudentStatuses: ['PRESENT', 'ABSENT', 'LEAVE', 'EXCUSED', 'LATE', 'HALF_DAY'],
  permittedTeacherStatuses: ['PRESENT', 'ABSENT', 'LATE', 'HALF_DAY', 'LEAVE'],
  attendanceMode: 'SESSION_BASED',
  minimumAttendancePercentage: 75,
  lateArrivalGraceMinutes: 15,
  lateCountsAsPresent: true,
  halfDayWeight: 0.5,
  deductCreditOnLate: true,
  deductCreditOnHalfDay: false,
  teacherCanMarkStudentAttendance: true,
  teacherCanEditPastDays: 1,
  adminUnrestrictedEdit: true,
  enforceClassStartTimeForTeachers: true,
  allowFutureDates: false,
  updatedBy: 'Admin Console',
};

const AttendanceSettingsSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      unique: true,
      default: 'global',
    },
    permittedStudentStatuses: {
      type: [String],
      enum: ALL_STUDENT_STATUSES,
      default: DEFAULT_ATTENDANCE_SETTINGS.permittedStudentStatuses,
    },
    permittedTeacherStatuses: {
      type: [String],
      enum: ALL_TEACHER_STATUSES,
      default: DEFAULT_ATTENDANCE_SETTINGS.permittedTeacherStatuses,
    },
    attendanceMode: {
      type: String,
      enum: ['SESSION_BASED', 'DAILY'],
      default: 'SESSION_BASED',
    },
    minimumAttendancePercentage: {
      type: Number,
      default: 75,
      min: 1,
      max: 100,
    },
    lateArrivalGraceMinutes: {
      type: Number,
      default: 15,
      min: 0,
      max: 180,
    },
    lateCountsAsPresent: {
      type: Boolean,
      default: true,
    },
    halfDayWeight: {
      type: Number,
      default: 0.5,
      min: 0,
      max: 1,
    },
    deductCreditOnLate: {
      type: Boolean,
      default: true,
    },
    deductCreditOnHalfDay: {
      type: Boolean,
      default: false,
    },
    teacherCanMarkStudentAttendance: {
      type: Boolean,
      default: true,
    },
    teacherCanEditPastDays: {
      type: Number,
      default: 1,
      min: 0,
      max: 30,
    },
    adminUnrestrictedEdit: {
      type: Boolean,
      default: true,
    },
    enforceClassStartTimeForTeachers: {
      type: Boolean,
      default: true,
    },
    allowFutureDates: {
      type: Boolean,
      default: false,
    },
    updatedBy: {
      type: String,
      default: 'Admin Console',
      trim: true,
    },
  },
  {
    timestamps: true,
  }
);

AttendanceSettingsSchema.statics.getSingleton = async function () {
  let settings = await this.findOne({ key: 'global' }).lean();
  if (!settings) {
    try {
      const created = await this.create(DEFAULT_ATTENDANCE_SETTINGS);
      settings = created.toObject ? created.toObject() : created;
    } catch (err) {
      if (err && err.code === 11000) {
        settings = await this.findOne({ key: 'global' }).lean();
      } else {
        throw err;
      }
    }
  }
  return {
    ...DEFAULT_ATTENDANCE_SETTINGS,
    ...(settings || {}),
  };
};

module.exports = mongoose.model('AttendanceSettings', AttendanceSettingsSchema);
module.exports.ALL_STUDENT_STATUSES = ALL_STUDENT_STATUSES;
module.exports.ALL_TEACHER_STATUSES = ALL_TEACHER_STATUSES;
module.exports.DEFAULT_ATTENDANCE_SETTINGS = DEFAULT_ATTENDANCE_SETTINGS;
