const mongoose = require('mongoose');

const DEFAULT_TERMS = [
  'This invoice is issued for online music training services.',
  'Fees once paid are non-refundable and non-transferable.',
  'GST is charged as applicable under GST law.',
  'This is a computer-generated invoice and does not require a signature.',
];

const BillingSettingsSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      default: 'default',
      unique: true,
      immutable: true,
    },
    businessName: {
      type: String,
      default: 'Sapta Swar Academy',
      trim: true,
    },
    phone: {
      type: String,
      default: '9179099793',
      trim: true,
    },
    email: {
      type: String,
      default: 'saptaswarofficial@gmail.com',
      trim: true,
    },
    gstin: {
      type: String,
      default: '23GLFPB5898R1Z9',
      uppercase: true,
      trim: true,
    },
    stateCode: {
      type: String,
      default: '23',
      trim: true,
    },
    stateName: {
      type: String,
      default: 'Madhya Pradesh',
      trim: true,
    },
    logoUrl: {
      type: String,
      default: '/logo.png',
      trim: true,
    },
    signatoryName: {
      type: String,
      default: 'Ankit',
      trim: true,
    },
    signatureImageUrl: {
      type: String,
      default: '',
      trim: true,
    },
    defaultHsnSac: {
      type: String,
      default: '999293',
      trim: true,
    },
    defaultGstRate: {
      type: Number,
      default: 18,
      min: 0,
      max: 28,
    },
    invoicePrefix: {
      type: String,
      default: 'SSA',
      uppercase: true,
      trim: true,
    },
    nextSequence: {
      type: Number,
      default: 26343,
      min: 1,
    },
    termsAndConditions: {
      type: [String],
      default: () => [...DEFAULT_TERMS],
    },
  },
  {
    timestamps: true,
    collection: 'billing_settings',
  }
);

module.exports = mongoose.model('BillingSettings', BillingSettingsSchema);
module.exports.DEFAULT_TERMS = DEFAULT_TERMS;
