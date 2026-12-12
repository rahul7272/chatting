const mongoose = require('mongoose');

const TeacherRatingSchema = new mongoose.Schema(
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
      required: true,
      index: true,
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
    rating: {
      type: Number,
      required: true,
      min: 1,
      max: 5,
    },
    comment: {
      type: String,
      default: '',
      trim: true,
      maxlength: 500,
    },
    classTopic: {
      type: String,
      default: '',
      trim: true,
    },
    batchTitle: {
      type: String,
      default: '',
      trim: true,
    },
    studentName: {
      type: String,
      default: 'Student',
      trim: true,
    },
    teacherName: {
      type: String,
      default: '',
      trim: true,
    },
  },
  {
    timestamps: true,
    collection: 'teacher_ratings',
  }
);

TeacherRatingSchema.index(
  { groupId: 1, studentId: 1, sessionDateKey: 1 },
  { unique: true }
);

module.exports = mongoose.model('TeacherRating', TeacherRatingSchema);
