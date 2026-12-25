const mongoose = require('mongoose');

const SmtpConfigSchema = new mongoose.Schema(
  {
    configKey: {
      type: String,
      unique: true,
      default: 'default',
    },
    enabled: {
      type: Boolean,
      default: true,
    },
    host: {
      type: String,
      default: '',
      trim: true,
    },
    port: {
      type: Number,
      default: 587,
    },
    secure: {
      type: Boolean,
      default: false,
    },
    username: {
      type: String,
      default: '',
      trim: true,
    },
    passwordEncrypted: {
      type: String,
      default: '',
    },
    passwordIv: {
      type: String,
      default: '',
    },
    passwordTag: {
      type: String,
      default: '',
    },
    fromName: {
      type: String,
      default: 'Sapta Swar Academy',
      trim: true,
    },
    fromEmail: {
      type: String,
      default: '',
      trim: true,
      lowercase: true,
    },
    replyTo: {
      type: String,
      default: '',
      trim: true,
      lowercase: true,
    },
    otpSubjectPrefix: {
      type: String,
      default: 'Sapta Swar Academy',
      trim: true,
    },
    lastTestedAt: {
      type: Date,
      default: null,
    },
    lastTestRecipient: {
      type: String,
      default: '',
      trim: true,
      lowercase: true,
    },
    lastTestStatus: {
      type: String,
      enum: ['IDLE', 'SUCCESS', 'FAILED'],
      default: 'IDLE',
    },
    lastTestError: {
      type: String,
      default: '',
      trim: true,
    },
    updatedBy: {
      type: String,
      default: '',
      trim: true,
    },
    updatedByName: {
      type: String,
      default: 'Admin Console',
      trim: true,
    },
  },
  {
    timestamps: true,
  }
);

SmtpConfigSchema.statics.getSingleton = async function () {
  return this.findOne({ configKey: 'default' }).lean();
};

SmtpConfigSchema.statics.toSafeAdminJson = function (doc) {
  if (!doc) {
    return {
      enabled: true,
      host: '',
      port: 587,
      secure: false,
      username: '',
      hasPassword: false,
      passwordPreview: '',
      fromName: 'Sapta Swar Academy',
      fromEmail: '',
      replyTo: '',
      otpSubjectPrefix: 'Sapta Swar Academy',
      lastTestedAt: null,
      lastTestRecipient: '',
      lastTestStatus: 'IDLE',
      lastTestError: '',
      updatedByName: '',
      updatedAt: null,
    };
  }

  const hasPassword = Boolean(doc.passwordEncrypted && doc.passwordIv && doc.passwordTag);

  return {
    enabled: doc.enabled !== false,
    host: doc.host || '',
    port: Number(doc.port) || 587,
    secure: Boolean(doc.secure),
    username: doc.username || '',
    hasPassword,
    passwordPreview: hasPassword ? '•••••••••••• (encrypted in MongoDB)' : '',
    fromName: doc.fromName || 'Sapta Swar Academy',
    fromEmail: doc.fromEmail || '',
    replyTo: doc.replyTo || '',
    otpSubjectPrefix: doc.otpSubjectPrefix || 'Sapta Swar Academy',
    lastTestedAt: doc.lastTestedAt || null,
    lastTestRecipient: doc.lastTestRecipient || '',
    lastTestStatus: doc.lastTestStatus || 'IDLE',
    lastTestError: doc.lastTestError || '',
    updatedByName: doc.updatedByName || '',
    updatedAt: doc.updatedAt || null,
  };
};

module.exports = mongoose.model('SmtpConfig', SmtpConfigSchema);
