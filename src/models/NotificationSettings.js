const mongoose = require('mongoose');

const NotificationSettingsSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      unique: true,
      default: 'global',
    },
    // Master global ON/OFF switch for automated class alerts
    classAlertsEnabled: {
      type: Boolean,
      default: true,
    },
    // Window 1: 15 minutes before class start (Call Alert)
    t15CallAlertEnabled: {
      type: Boolean,
      default: true,
    },
    // Window 2: On class start T-0m (Call Alert)
    classStartCallAlertEnabled: {
      type: Boolean,
      default: true,
    },
    // Legacy T-5m reminder (off by default now that T-15m + T-0m Call Alerts are active)
    legacyT5AlertEnabled: {
      type: Boolean,
      default: false,
    },
    // Deliver automated alerts as high-priority ringing Call Alerts on mobile
    callAlertSoundEnabled: {
      type: Boolean,
      default: true,
    },
    callAlertTimeoutSeconds: {
      type: Number,
      default: 45,
      min: 15,
      max: 120,
    },
    defaultTimezone: {
      type: String,
      default: 'Asia/Kolkata',
      trim: true,
    },
    updatedBy: {
      type: String,
      default: 'Admin Console',
    },
  },
  {
    timestamps: true,
  }
);

NotificationSettingsSchema.statics.getSingleton = async function () {
  let settings = await this.findOne({ key: 'global' }).lean();
  if (!settings) {
    try {
      const created = await this.create({ key: 'global' });
      settings = created.toObject ? created.toObject() : created;
    } catch (err) {
      if (err && err.code === 11000) {
        settings = await this.findOne({ key: 'global' }).lean();
      } else {
        throw err;
      }
    }
  }
  return settings || {
    key: 'global',
    classAlertsEnabled: true,
    t15CallAlertEnabled: true,
    classStartCallAlertEnabled: true,
    legacyT5AlertEnabled: false,
    callAlertSoundEnabled: true,
    callAlertTimeoutSeconds: 45,
    defaultTimezone: 'Asia/Kolkata',
  };
};

module.exports = mongoose.model('NotificationSettings', NotificationSettingsSchema);
