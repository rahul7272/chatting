const mongoose = require('mongoose');

const EmailOtpSessionSchema = new mongoose.Schema(
  {
    normalizedEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    purpose: {
      type: String,
      enum: ['EMAIL_REGISTER', 'EMAIL_LOGIN', 'PASSWORD_RESET'],
      required: true,
    },
    role: {
      type: String,
      enum: ['STUDENT', 'TEACHER'],
      default: 'STUDENT',
      required: true,
    },
    accountId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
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
      index: { expires: 0 },
    },
  },
  {
    timestamps: true,
    collection: 'email_otp_sessions',
  }
);

EmailOtpSessionSchema.index(
  { normalizedEmail: 1, purpose: 1, role: 1 },
  { unique: true }
);

module.exports = mongoose.model('EmailOtpSession', EmailOtpSessionSchema);
