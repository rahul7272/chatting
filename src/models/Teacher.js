const mongoose = require('mongoose');

const TeacherSchema = new mongoose.Schema(
  {
    // Full Name
    name: {
      type: String,
      required: true,
      trim: true,
    },
    // Profile Picture / Avatar URL
    avatarUrl: {
      type: String,
      default: '',
    },
    // Mobile Number
    phoneNumber: {
      type: String,
      unique: true,
      sparse: true,
      index: true,
      trim: true,
    },
    normalizedPhone: {
      type: String,
      index: true,
      sparse: true,
      trim: true,
    },
    // Alternative Mobile Number
    alternativePhoneNumber: {
      type: String,
      default: null,
      index: true,
      sparse: true,
      trim: true,
    },
    // Email Address
    email: {
      type: String,
      unique: true,
      sparse: true,
      lowercase: true,
      trim: true,
    },
    // Alternative Email Address
    alternativeEmail: {
      type: String,
      default: '',
      index: true,
      sparse: true,
      lowercase: true,
      trim: true,
    },
    // Specialization / Instruments Taught (Multiple)
    instruments: {
      type: [String],
      default: [],
    },
    experienceYears: {
      type: Number,
      default: 0,
    },
    qualification: {
      type: String,
      default: '',
      trim: true,
    },
    bio: {
      type: String,
      default: '',
      trim: true,
    },
    city: {
      type: String,
      default: '',
      trim: true,
    },
    state: {
      type: String,
      default: '',
      trim: true,
    },
    // Payout Model Type: Commission Percentage vs Fixed Class Rate
    payoutType: {
      type: String,
      enum: ['COMMISSION', 'CLASS_RATE'],
      default: 'COMMISSION',
    },
    // Class Payout Rate (₹ per class/hour) - applicable ONLY when payoutType === 'CLASS_RATE'
    hourlyOrClassRate: {
      type: Number,
      default: 0,
    },
    // Commission Percentage - applicable ONLY when payoutType === 'COMMISSION'
    commissionPercentage: {
      type: Number,
      default: 50,
    },
    // Status: Active / Left / Inactive
    status: {
      type: String,
      enum: ['Active', 'Left', 'Inactive'],
      default: 'Active',
      index: true,
    },
    registrationSource: {
      type: String,
      enum: ['ADMIN', 'SELF_SIGNUP'],
      default: 'ADMIN',
    },
    approvalStatus: {
      type: String,
      enum: ['APPROVED', 'PENDING', 'REJECTED'],
      default: 'APPROVED',
      index: true,
    },
    role: {
      type: String,
      default: 'TEACHER',
      immutable: true,
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
    assignedBatches: {
      type: [String],
      default: [],
    },
    fcmTokens: [
      {
        type: String,
      },
    ],
    lastSeenAt: {
      type: Date,
      default: Date.now,
    },
    joiningDate: {
      type: Date,
      default: Date.now,
    },
    emailVerified: {
      type: Boolean,
      default: false,
    },
    passwordHash: {
      type: String,
      default: null,
      select: false,
    },
    passwordUpdatedAt: {
      type: Date,
      default: null,
    },
    notes: {
      type: String,
      default: '',
    },
    averageRating: {
      type: Number,
      default: 0,
      min: 0,
      max: 5,
    },
    totalRatings: {
      type: Number,
      default: 0,
      min: 0,
    },
    ratingBreakdown: {
      type: mongoose.Schema.Types.Mixed,
      default: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
    },
    chatLabels: {
      type: [
        {
          _id: false,
          id: { type: String, required: true, trim: true },
          name: { type: String, required: true, trim: true },
          colorValue: { type: Number, default: 0xFF2563EB },
          iconKey: { type: String, default: 'label', trim: true },
          iconCode: { type: Number, default: 0 },
        },
      ],
      default: [],
    },
    chatLabelAssignments: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  {
    timestamps: true,
    collection: 'teachers', // Saved in dedicated 'teachers' collection in MongoDB
  }
);

// Pre-save hook to keep normalizedPhone and isActive in sync with status
TeacherSchema.pre('save', function (next) {
  if (this.phoneNumber) {
    const digits = String(this.phoneNumber).replace(/\D/g, '');
    if (digits) {
      this.normalizedPhone = digits.length >= 10 ? digits.slice(-10) : digits;
    }
  }
  if (this.status) {
    this.isActive = this.status === 'Active';
  }
  next();
});

module.exports = mongoose.model('Teacher', TeacherSchema);
