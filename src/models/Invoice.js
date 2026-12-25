const mongoose = require('mongoose');

const InvoiceLineItemSchema = new mongoose.Schema(
  {
    itemName: { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },
    hsnSac: { type: String, default: '999293', trim: true },
    quantity: { type: Number, default: 1, min: 0 },
    unit: { type: String, default: 'Month', trim: true },
    unitPrice: { type: Number, default: 0, min: 0 },
    gstRate: { type: Number, default: 18, min: 0 },
    taxableAmount: { type: Number, default: 0, min: 0 },
    gstAmount: { type: Number, default: 0, min: 0 },
    totalAmount: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

const InvoiceSchema = new mongoose.Schema(
  {
    invoiceNumber: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      index: true,
    },
    invoiceType: {
      type: String,
      enum: ['TAX_INVOICE', 'BILL_OF_SUPPLY'],
      default: 'TAX_INVOICE',
    },
    invoiceDate: {
      type: Date,
      default: Date.now,
      index: true,
    },
    invoiceDateKey: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    invoiceDateDisplay: {
      type: String,
      required: true,
      trim: true,
    },
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Student',
      required: true,
      index: true,
    },
    creditTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Credit',
      default: null,
      index: true,
    },
    groupId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Group',
      default: null,
    },
    seller: {
      businessName: { type: String, default: 'Sapta Swar Academy', trim: true },
      phone: { type: String, default: '9179099793', trim: true },
      email: { type: String, default: 'saptaswarofficial@gmail.com', trim: true },
      gstin: { type: String, default: '23GLFPB5898R1Z9', trim: true },
      stateCode: { type: String, default: '23', trim: true },
      stateName: { type: String, default: 'Madhya Pradesh', trim: true },
      logoUrl: { type: String, default: '/logo.png', trim: true },
      signatoryName: { type: String, default: 'Ankit', trim: true },
      signatureImageUrl: { type: String, default: '', trim: true },
    },
    billTo: {
      name: { type: String, required: true, trim: true },
      phoneNumber: { type: String, default: '', trim: true },
      email: { type: String, default: '', trim: true },
      enrollmentNo: { type: String, default: '', trim: true },
      stateCode: { type: String, default: '', trim: true },
      stateName: { type: String, default: '', trim: true },
      placeOfSupply: { type: String, default: '', trim: true },
      address: { type: String, default: '', trim: true },
    },
    packageDetails: {
      creditsAdded: { type: Number, default: 0 },
      batchTitle: { type: String, default: '', trim: true },
      batchCode: { type: String, default: '', trim: true },
      classesPerCycle: { type: Number, default: 8 },
    },
    lineItems: {
      type: [InvoiceLineItemSchema],
      default: [],
    },
    gstEnabled: {
      type: Boolean,
      default: true,
    },
    priceIncludesGst: {
      type: Boolean,
      default: false,
    },
    taxMode: {
      type: String,
      enum: ['IGST', 'CGST_SGST', 'NONE'],
      default: 'IGST',
    },
    taxableAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    igstRate: { type: Number, default: 0, min: 0 },
    igstAmount: { type: Number, default: 0, min: 0 },
    cgstRate: { type: Number, default: 0, min: 0 },
    cgstAmount: { type: Number, default: 0, min: 0 },
    sgstRate: { type: Number, default: 0, min: 0 },
    sgstAmount: { type: Number, default: 0, min: 0 },
    totalTaxAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    subTotal: {
      type: Number,
      default: 0,
      min: 0,
    },
    totalAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    amountInWords: {
      type: String,
      default: '',
      trim: true,
    },
    receivedAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    balanceAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    paymentStatus: {
      type: String,
      enum: ['PAID', 'PARTIAL', 'UNPAID'],
      default: 'PAID',
      index: true,
    },
    paymentMode: {
      type: String,
      default: 'UPI',
      trim: true,
    },
    paymentReference: {
      type: String,
      default: '',
      trim: true,
    },
    termsAndConditions: {
      type: [String],
      default: [],
    },
    remarks: {
      type: String,
      default: '',
      trim: true,
    },
    sentToStudent: {
      type: Boolean,
      default: true,
      index: true,
    },
    sentToStudentAt: {
      type: Date,
      default: Date.now,
    },
    issuedBy: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    issuedByName: {
      type: String,
      default: 'Academy Admin',
      trim: true,
    },
  },
  {
    timestamps: true,
    collection: 'invoices',
  }
);

InvoiceSchema.index({ studentId: 1, invoiceDate: -1 });
InvoiceSchema.index({ createdAt: -1 });

module.exports = mongoose.model('Invoice', InvoiceSchema);
