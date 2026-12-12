const mongoose = require('mongoose');

const AuditLogSchema = new mongoose.Schema(
  {
    // Supports User/Teacher/Admin ObjectIds as well as string service/admin identifiers
    actorId: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
      default: 'SYSTEM',
      index: true,
    },
    actorName: {
      type: String,
      default: '',
    },
    actorRole: {
      type: String,
      default: '',
    },
    action: {
      type: String,
      required: true,
      index: true, // e.g., 'CREDIT_ADJUSTMENT', 'ATTENDANCE_CORRECTION', 'PAYOUT_BATCH_PROCESSED'
    },
    entity: {
      type: String,
      required: true, // e.g., 'User', 'Attendance', 'Credit', 'TeacherLedger'
    },
    // Supports both Mongo ObjectIds and string batch/reference IDs (e.g. 'PAYOUT-20261207-XPUY')
    entityId: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
      index: true,
    },
    oldValue: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    newValue: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    ipAddress: {
      type: String,
      default: '',
    },
    userAgent: {
      type: String,
      default: '',
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  }
);

module.exports = mongoose.model('AuditLog', AuditLogSchema);
