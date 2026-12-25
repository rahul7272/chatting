const mongoose = require('mongoose');
require('./Student');
require('./Teacher');
require('./Group');
require('./User');

const AttendanceSchema = new mongoose.Schema(
  {
    groupId: {
      type: mongoose.Schema.Types.Mixed,
      ref: 'Group',
      required: true,
      index: true,
    },
    studentId: {
      type: mongoose.Schema.Types.Mixed,
      ref: 'Student',
      required: true,
      index: true,
    },
    teacherId: {
      type: mongoose.Schema.Types.Mixed,
      ref: 'Teacher',
      required: false,
      index: true,
    },
    sessionTime: {
      type: String,
      default: '',
      trim: true,
    },
    classDate: {
      type: Date,
      required: true,
      index: true,
    },
    status: {
      type: String,
      enum: ['PRESENT', 'ABSENT', 'EXCUSED', 'LEAVE', 'LATE', 'HALF_DAY'],
      required: true,
    },
    creditDeducted: {
      type: Boolean,
      default: false,
    },
    payoutCalculated: {
      type: Boolean,
      default: false,
    },
    markedBy: {
      type: mongoose.Schema.Types.Mixed,
      required: false,
    },
    remarks: {
      type: String,
      default: '',
    },
    topic: {
      type: String,
      default: '',
      trim: true,
    },
  },
  {
    timestamps: true,
  }
);

AttendanceSchema.pre('validate', function (next) {
  for (const field of ['groupId', 'studentId', 'teacherId']) {
    if (typeof this[field] === 'string' && mongoose.Types.ObjectId.isValid(this[field])) {
      this[field] = new mongoose.Types.ObjectId(this[field]);
    }
  }
  next();
});

AttendanceSchema.index({ groupId: 1, studentId: 1, classDate: 1 }, { unique: true });
AttendanceSchema.index({ classDate: -1, status: 1 });
AttendanceSchema.index({ studentId: 1, classDate: -1 });

module.exports = mongoose.model('Attendance', AttendanceSchema);
