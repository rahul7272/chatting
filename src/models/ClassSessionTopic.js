const mongoose = require('mongoose');

const ClassSessionTopicSchema = new mongoose.Schema(
  {
    groupId: {
      type: mongoose.Schema.Types.Mixed,
      ref: 'Group',
      required: true,
      index: true,
    },
    classDate: {
      type: Date,
      required: true,
      index: true,
    },
    classDateKey: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    teacherId: {
      type: mongoose.Schema.Types.Mixed,
      ref: 'Teacher',
      required: false,
      index: true,
    },
    topic: {
      type: String,
      default: '',
      trim: true,
      maxlength: 600,
    },
    sharedToChat: {
      type: Boolean,
      default: false,
    },
    updatedBy: {
      type: mongoose.Schema.Types.Mixed,
      required: false,
    },
    updatedByName: {
      type: String,
      default: '',
      trim: true,
    },
  },
  {
    timestamps: true,
    collection: 'class_session_topics',
  }
);

ClassSessionTopicSchema.index({ groupId: 1, classDateKey: 1 }, { unique: true });

module.exports = mongoose.model('ClassSessionTopic', ClassSessionTopicSchema);
