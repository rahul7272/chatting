const mongoose = require('mongoose');
const { ALL_ROLES, ROLES } = require('../constants/roles');

const UserSchema = new mongoose.Schema(
  {
    // पूरा नाम (Name)
    name: {
      type: String,
      required: true,
      trim: true,
    },
    // मोबाइल नंबर (Mobile Number)
    phoneNumber: {
      type: String,
      unique: true,
      sparse: true,
      index: true,
      trim: true,
    },
    // Alternative Mobile Number
    alternativePhoneNumber: {
      type: String,
      default: null,
      trim: true,
    },
    // ईमेल (Email)
    email: {
      type: String,
      unique: true,
      sparse: true,
      lowercase: true,
      trim: true,
    },
    // (DOB)
    dob: {
      type: String, // String or Date for flexible formatting like DD/MM/YYYY or YYYY-MM-DD
      default: null,
      trim: true,
    },
    // उम्र (Age)
    age: {
      type: Number,
      default: null,
    },
    // शहर (City)
    city: {
      type: String,
      default: '',
      trim: true,
    },
    // राज्य (State)
    state: {
      type: String,
      default: '',
      trim: true,
    },
    // Instrument Name / Course Name (Multiple batches / instruments enrolled)
    // e.g. ["Harmonium", "Keyboard", "Vocal", "Tabla", "Guitar", "Flute"]
    instruments: {
      type: [String],
      default: [],
    },
    // Student Level - Beginner, Intermediate, Advance, etc.
    studentLevel: {
      type: String,
      enum: ['Beginner', 'Intermediate', 'Advance', 'Master'],
      default: 'Beginner',
    },
    // Admission / Enrollment Date
    admissionDate: {
      type: Date,
      default: Date.now,
    },
    // Guardian / Parent Name (if student is minor)
    guardianName: {
      type: String,
      default: '',
      trim: true,
    },
    // Full Address
    address: {
      type: String,
      default: '',
      trim: true,
    },
    // Role (STUDENT, TEACHER, MANAGER, ADMIN)
    role: {
      type: String,
      enum: ALL_ROLES,
      default: ROLES.STUDENT,
      required: true,
      index: true,
    },
    avatarUrl: {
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
    // Live Class Credit Balance (never negative)
    enrolledCreditBalance: {
      type: Number,
      min: [0, 'Credit balance cannot be negative'],
      default: 0,
    },
    // Relevant for teachers
    payoutType: {
      type: String,
      enum: ['COMMISSION', 'CLASS_RATE'],
      default: 'COMMISSION',
    },
    hourlyOrClassRate: {
      type: Number,
      default: 0,
    },
    commissionPercentage: {
      type: Number,
      default: 50,
    },
    // Admin Notes
    notes: {
      type: String,
      default: '',
    },
    dob: {
      type: String,
      default: null,
      trim: true,
    },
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
  }
);

// Virtual for formatted instruments string
UserSchema.virtual('coursesList').get(function () {
  return (this.instruments || []).join(', ');
});

module.exports = mongoose.model('User', UserSchema);
