const mongoose = require('mongoose');

const TeacherSessionLogSchema = new mongoose.Schema(
  {
    groupId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Group',
      required: true,
      index: true,
    },
    teacherId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Teacher',
      required: true,
      index: true,
    },
    teacherName: {
      type: String,
      default: '',
      trim: true,
    },
    batchTitle: {
      type: String,
      default: '',
      trim: true,
    },
    sessionDateKey: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    classDate: {
      type: Date,
      required: true,
      index: true,
    },
    status: {
      type: String,
      enum: ['CONDUCTED', 'CANCELLED', 'RESCHEDULED'],
      default: 'CONDUCTED',
      index: true,
    },
    lateJoin: {
      type: Boolean,
      default: false,
    },
    lateMinutes: {
      type: Number,
      default: 0,
      min: 0,
    },
    earlyEnd: {
      type: Boolean,
      default: false,
    },
    earlyEndMinutes: {
      type: Number,
      default: 0,
      min: 0,
    },
    rescheduledToDate: {
      type: String,
      default: '',
      trim: true,
    },
    notesSent: {
      type: Boolean,
      default: false,
    },
    otherIssue: {
      type: Boolean,
      default: false,
    },
    otherIssueCategory: {
      type: String,
      default: '',
      trim: true,
    },
    otherIssueNote: {
      type: String,
      default: '',
      trim: true,
    },
    remarks: {
      type: String,
      default: '',
      trim: true,
    },
    loggedBy: {
      type: String,
      default: '',
    },
    loggedByName: {
      type: String,
      default: 'Admin',
      trim: true,
    },
  },
  {
    timestamps: true,
  }
);

TeacherSessionLogSchema.index(
  { groupId: 1, teacherId: 1, sessionDateKey: 1 },
  { unique: true }
);

module.exports = mongoose.model('TeacherSessionLog', TeacherSessionLogSchema);
