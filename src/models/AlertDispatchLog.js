const mongoose = require('mongoose');

const AlertDispatchLogSchema = new mongoose.Schema(
  {
    groupId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Group',
      required: true,
    },
    occurrenceDateKey: {
      type: String,
      required: true, // YYYY-MM-DD in the batch's configured timezone
      trim: true,
    },
    alertWindow: {
      type: String,
      enum: ['T-15M', 'T-5M', 'T-0M', 'CLASS_END'],
      required: true,
    },
    scheduledStartTime: {
      type: String,
      default: '',
    },
    timezone: {
      type: String,
      default: 'Asia/Kolkata',
    },
    notificationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Notification',
      default: null,
    },
    status: {
      type: String,
      enum: ['RESERVED', 'SENT', 'FAILED'],
      default: 'RESERVED',
    },
    recipientsCount: {
      type: Number,
      default: 0,
    },
    dispatchedAt: {
      type: Date,
      default: Date.now,
    },
  },
  {
    timestamps: true,
  }
);

// Guarantees at most one automated alert per batch, per local class date, per window
AlertDispatchLogSchema.index(
  { groupId: 1, occurrenceDateKey: 1, alertWindow: 1 },
  { unique: true }
);

// Automatically expire historical ledger records after 90 days
AlertDispatchLogSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 60 * 60 * 24 * 90 }
);

/**
 * Atomically claim the dispatch slot for a specific batch occurrence & window.
 * Returns the newly created ledger document if claimed, or null if already claimed/sent.
 */
AlertDispatchLogSchema.statics.claimDispatchSlot = async function ({
  groupId,
  occurrenceDateKey,
  alertWindow,
  scheduledStartTime = '',
  timezone = 'Asia/Kolkata',
}) {
  const existing = await this.findOne({
    groupId,
    occurrenceDateKey,
    alertWindow,
    status: { $in: ['RESERVED', 'SENT'] },
  }).lean();

  if (existing) {
    return null;
  }

  try {
    const created = await this.create({
      groupId,
      occurrenceDateKey,
      alertWindow,
      scheduledStartTime,
      timezone,
      status: 'RESERVED',
      dispatchedAt: new Date(),
    });
    return created;
  } catch (err) {
    // Duplicate key error (concurrent worker or scheduler tick beat us to it)
    if (err && (err.code === 11000 || String(err.message).includes('E11000'))) {
      return null;
    }
    throw err;
  }
};

module.exports = mongoose.model('AlertDispatchLog', AlertDispatchLogSchema);
