const mongoose = require('mongoose');

const ProgressSchema = new mongoose.Schema(
  {
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    groupId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Group',
      required: true,
    },
    currentLevel: {
      type: String,
      default: 'Beginner',
    },
    overallPercentage: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },
    milestones: [
      {
        title: { type: String, required: true },
        description: { type: String },
        completed: { type: Boolean, default: false },
        completedAt: { type: Date },
      },
    ],
  },
  {
    timestamps: true,
  }
);

ProgressSchema.index({ studentId: 1, groupId: 1 });
ProgressSchema.index({ overallPercentage: 1 });

module.exports = mongoose.model('Progress', ProgressSchema);
