const mongoose = require('mongoose');

const StudentSchema = new mongoose.Schema(
  {
    // Full Name
    name: {
      type: String,
      required: true,
      trim: true,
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
    // Alternative Email / Gmail Address
    alternativeEmail: {
      type: String,
      default: '',
      index: true,
      sparse: true,
      lowercase: true,
      trim: true,
    },
    // Date of Birth (YYYY-MM-DD)
    dob: {
      type: String,
      default: null,
      trim: true,
    },
    // Age in years (Auto-calculated)
    age: {
      type: Number,
      default: null,
    },
    // City
    city: {
      type: String,
      default: '',
      trim: true,
    },
    // State
    state: {
      type: String,
      default: '',
      trim: true,
    },
    // Status: Active / Left
    status: {
      type: String,
      enum: ['Active', 'Left'],
      default: 'Active',
      index: true,
    },
    // Assigned Teacher Name (String summary)
    teacherName: {
      type: String,
      default: '',
      trim: true,
    },
    // Assigned Teachers (Multiple teachers supported)
    teachers: {
      type: [String],
      default: [],
    },
    // Course / Admission Fee (e.g. 800; explicit 0 allowed for scholarship/free)
    fee: {
      type: Number,
      min: 0,
      default: 800,
    },
    // Student Frequency Rate / Classes covered by Fee (e.g. 4, 8, 12, 16)
    frequencyRate: {
      type: Number,
      min: 1,
      default: 8,
    },
    // Legacy alias synchronized with frequencyRate for package class divisor
    packageClasses: {
      type: Number,
      min: 1,
      default: 8,
    },
    // Batch Name / Group
    batchName: {
      type: String,
      default: '',
      trim: true,
    },
    // GST Applicable: YES / NO
    gst: {
      type: String,
      enum: ['YES', 'NO'],
      default: 'NO',
    },
    // Enrollment Number / Admission ID
    enrollmentNo: {
      type: String,
      default: '',
      trim: true,
      index: true,
    },
    // Enrolled Instrument Name / Course Name (Multiple courses supported)
    instruments: {
      type: [String],
      default: [],
    },
    // Student Level
    studentLevel: {
      type: String,
      enum: ['Beginner', 'Intermediate', 'Advance', 'Master'],
      default: 'Beginner',
    },
    // Class Credit Balance (never negative)
    enrolledCreditBalance: {
      type: Number,
      min: [0, 'Credit balance cannot be negative'],
      default: 0,
    },
    // Parent / Guardian Name
    guardianName: {
      type: String,
      default: '',
      trim: true,
    },
    // Residential Address
    address: {
      type: String,
      default: '',
      trim: true,
    },
    role: {
      type: String,
      default: 'STUDENT',
      immutable: true,
    },
    avatarUrl: {
      type: String,
      default: null,
    },
    avatar: {
      type: String,
      default: null,
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true,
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
    admissionDate: {
      type: Date,
      default: Date.now,
    },
    // Self-signup selected course interest (does not mark student as enrolled until admission)
    preferredCourse: {
      type: String,
      default: '',
      trim: true,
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
    collection: 'students', // Saved in dedicated 'students' collection in MongoDB
  }
);

StudentSchema.pre('save', function (next) {
  if (this.phoneNumber) {
    const digits = String(this.phoneNumber).replace(/\D/g, '');
    if (digits) {
      this.normalizedPhone = digits.length >= 10 ? digits.slice(-10) : digits;
    }
  }
  if (this.status) {
    this.isActive = this.status !== 'Left';
  }
  if (this.isModified('frequencyRate') && !this.isModified('packageClasses')) {
    this.packageClasses = this.frequencyRate;
  } else if (this.isModified('packageClasses') && !this.isModified('frequencyRate')) {
    this.frequencyRate = this.packageClasses;
  } else {
    const syncedFrequency = Number(this.frequencyRate) >= 1
      ? Math.round(Number(this.frequencyRate))
      : Number(this.packageClasses) >= 1
        ? Math.round(Number(this.packageClasses))
        : 8;
    this.frequencyRate = syncedFrequency;
    this.packageClasses = syncedFrequency;
  }
  next();
});

StudentSchema.index({ createdAt: -1 });
StudentSchema.index({ admissionDate: -1 });
StudentSchema.index({ status: 1, isActive: 1 });

module.exports = mongoose.model('Student', StudentSchema);
