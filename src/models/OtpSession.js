const mongoose = require('mongoose');

const OtpSessionSchema = new mongoose.Schema(
  {
    normalizedPhone: {
      type: String,
      required: true,
      index: true,
      trim: true,
    },
    role: {
      type: String,
      enum: ['STUDENT', 'TEACHER', 'TEACHER_REGISTER', 'ACCOUNT_DELETE'],
      required: true,
    },
    otpHash: {
      type: String,
      required: true,
    },
    salt: {
      type: String,
      required: true,
    },
    attempts: {
      type: Number,
      default: 0,
    },
    resendAvailableAt: {
      type: Date,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: { expires: 0 }, // Automatic TTL cleanup when expiresAt passes
    },
  },
  {
    timestamps: true,
    collection: 'otp_sessions',
  }
);

OtpSessionSchema.index({ normalizedPhone: 1, role: 1 }, { unique: true });

module.exports = mongoose.model('OtpSession', OtpSessionSchema);
