const mongoose = require('mongoose');
require('./Teacher');
require('./Group');

const TEACHER_ATTENDANCE_STATUSES = ['PRESENT', 'ABSENT', 'LATE', 'HALF_DAY', 'LEAVE'];

const TeacherAttendanceSchema = new mongoose.Schema(
  {
    teacherId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Teacher',
      required: true,
      index: true,
    },
    groupId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Group',
      default: null,
      index: true,
    },
    attendanceDateKey: {
      type: String,
      required: true,
      trim: true,
      match: /^\d{4}-\d{2}-\d{2}$/,
      index: true,
    },
    attendanceDate: {
      type: Date,
      required: true,
      index: true,
    },
    status: {
      type: String,
      enum: TEACHER_ATTENDANCE_STATUSES,
      required: true,
      index: true,
    },
    checkInTime: {
      type: String,
      default: '',
      trim: true,
    },
    checkOutTime: {
      type: String,
      default: '',
      trim: true,
    },
    subject: {
      type: String,
      default: '',
      trim: true,
    },
    batchTitle: {
      type: String,
      default: '',
      trim: true,
    },
    remarks: {
      type: String,
      default: '',
      trim: true,
      maxlength: 500,
    },
    markedBy: {
      type: mongoose.Schema.Types.Mixed,
      default: 'ADMIN',
    },
    markedByName: {
      type: String,
      default: 'Admin',
      trim: true,
    },
    updatedBy: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    updatedByName: {
      type: String,
      default: '',
      trim: true,
    },
  },
  {
    timestamps: true,
    collection: 'teacher_attendances',
  }
);

// Prevent duplicate teacher attendance for the same teacher + date + optional batch context
TeacherAttendanceSchema.index(
  { teacherId: 1, attendanceDateKey: 1, groupId: 1 },
  { unique: true }
);
TeacherAttendanceSchema.index({ attendanceDate: -1, status: 1 });
TeacherAttendanceSchema.index({ teacherId: 1, attendanceDate: -1 });

module.exports = mongoose.model('TeacherAttendance', TeacherAttendanceSchema);
module.exports.TEACHER_ATTENDANCE_STATUSES = TEACHER_ATTENDANCE_STATUSES;
