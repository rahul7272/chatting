const mongoose = require('mongoose');
const Invoice = require('../models/Invoice');
const BillingSettings = require('../models/BillingSettings');
const Student = require('../models/Student');
const User = require('../models/User');
const Group = require('../models/Group');
const Notification = require('../models/Notification');
const fcmService = require('../services/fcm.service');
const { broadcastToUsers } = require('../config/socket');
const {
  INDIAN_GST_STATES,
  resolveStateSelection,
  calculateInvoiceFinancials,
  formatInvoiceDateStrings,
  getOrCreateBillingSettings,
  allocateNextInvoiceNumber,
} = require('../utils/invoiceUtils');
const { successResponse, errorResponse } = require('../utils/response');
const statusCodes = require('../constants/statusCodes');
const { ROLES } = require('../constants/roles');

const escapeRegex = (val) => String(val || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const resolveStudentCandidateIds = async (rawUserId) => {
  if (!rawUserId) return [];
  const ids = [];
  if (mongoose.Types.ObjectId.isValid(rawUserId)) {
    ids.push(new mongoose.Types.ObjectId(rawUserId));
  }
  const s = (await Student.findById(rawUserId).lean().catch(() => null)) ||
    (await User.findById(rawUserId).lean().catch(() => null));
  if (s) {
    if (!ids.some((id) => id.toString() === s._id.toString())) {
      ids.push(s._id);
    }
    const phoneVal = s.phoneNumber || s.phone;
    if (phoneVal) {
      const [altStudent, altUser] = await Promise.all([
        Student.findOne({ $or: [{ phoneNumber: phoneVal }, { phone: phoneVal }] }).select('_id').lean().catch(() => null),
        User.findOne({ $or: [{ phoneNumber: phoneVal }, { phone: phoneVal }] }).select('_id').lean().catch(() => null),
      ]);
      if (altStudent && !ids.some((id) => id.toString() === altStudent._id.toString())) {
        ids.push(altStudent._id);
      }
      if (altUser && !ids.some((id) => id.toString() === altUser._id.toString())) {
        ids.push(altUser._id);
      }
    }
  }
  return ids;
};

/**
 * Deliver invoice notification + socket event + best-effort FCM push to student
 */
const deliverInvoiceNotificationToStudent = async (invoice, student) => {
  if (!invoice || !student) return;
  const studentIdStr = student._id.toString();
  const amtStr = `₹${Number(invoice.totalAmount || 0).toFixed(2)}`;
  const creditsAdded = Number(invoice.packageDetails?.creditsAdded || 0);
  const title = `Bill ${invoice.invoiceNumber} Generated (${amtStr})`;
  const message =
    creditsAdded > 0
      ? `+${creditsAdded} class credits added for ${invoice.packageDetails?.batchTitle || 'your music classes'}. Amount: ${amtStr} (${invoice.paymentStatus}). Tap View Bill in Wallet & Class Credits.`
      : `Tax Invoice ${invoice.invoiceNumber} for ${amtStr} has been issued to your account.`;

  try {
    await Notification.create({
      title,
      message,
      type: 'INVOICE_ISSUED',
      priority: 'HIGH',
      targetAudience: 'INDIVIDUAL',
      targetUserIds: [studentIdStr],
      targetUserNames: [student.name || 'Student'],
      actionUrl: `/credits/invoice/${invoice._id.toString()}`,
      sentBy: invoice.issuedByName || 'Academy Admin',
      sentAt: new Date(),
    });
  } catch (err) {
    console.warn('[Invoice Notification] DB save skipped:', err.message);
  }

  try {
    broadcastToUsers(
      'invoice_issued',
      {
        invoiceId: invoice._id.toString(),
        invoiceNumber: invoice.invoiceNumber,
        totalAmount: invoice.totalAmount,
        creditsAdded,
      },
      [studentIdStr]
    );
  } catch (_) {}

  try {
    await fcmService.sendSinglePush({
      userId: studentIdStr,
      title,
      body: message,
      data: {
        screen: 'credits',
        invoiceId: invoice._id.toString(),
        invoiceNumber: invoice.invoiceNumber,
      },
    });
  } catch (_) {}
};

/**
 * Build and persist an immutable Invoice linked to a Credit adjustment
 */
const createInvoiceForCreditAdjustment = async ({
  student,
  creditRecord,
  creditsAdded = 0,
  invoiceDetails = {},
  sendToStudent = true,
  issuedBy = null,
  issuedByName = 'Academy Admin',
}) => {
  const { invoiceNumber, settings } = await allocateNextInvoiceNumber(
    invoiceDetails.invoiceNumber
  );

  // Resolve student's primary assigned group if batchTitle wasn't passed explicitly
  let resolvedGroup = null;
  if (invoiceDetails.groupId && mongoose.Types.ObjectId.isValid(invoiceDetails.groupId)) {
    resolvedGroup = await Group.findById(invoiceDetails.groupId)
      .select('title code subject')
      .lean()
      .catch(() => null);
  } else {
    resolvedGroup = await Group.findOne({ studentIds: student._id })
      .select('title code subject')
      .lean()
      .catch(() => null);
  }

  const sellerState = resolveStateSelection(
    `${invoiceDetails.sellerStateCode || settings.stateCode || '23'}-${invoiceDetails.sellerStateName || settings.stateName || 'Madhya Pradesh'}`
  );
  const placeOfSupplyResolved = resolveStateSelection(
    invoiceDetails.placeOfSupply || invoiceDetails.buyerState || student.state || sellerState.placeOfSupply
  );

  const gstEnabled =
    invoiceDetails.gstEnabled !== undefined
      ? Boolean(invoiceDetails.gstEnabled)
      : String(student.gst || 'YES').toUpperCase() !== 'NO';

  const gstRate =
    invoiceDetails.gstRate !== undefined && invoiceDetails.gstRate !== ''
      ? Number(invoiceDetails.gstRate)
      : Number(settings.defaultGstRate ?? 18);

  const unitPrice =
    invoiceDetails.unitPrice !== undefined && invoiceDetails.unitPrice !== ''
      ? Number(invoiceDetails.unitPrice)
      : Number(student.fee ?? 0);

  const quantity =
    invoiceDetails.quantity !== undefined && invoiceDetails.quantity !== ''
      ? Math.max(1, Number(invoiceDetails.quantity) || 1)
      : 1;

  const priceIncludesGst = Boolean(invoiceDetails.priceIncludesGst);

  const calc = calculateInvoiceFinancials({
    unitPrice,
    quantity,
    gstEnabled,
    gstRate,
    priceIncludesGst,
    sellerStateCode: sellerState.code || settings.stateCode || '23',
    supplyStateCode: placeOfSupplyResolved.code,
    receivedAmount: invoiceDetails.receivedAmount,
  });

  const dateInfo = formatInvoiceDateStrings(invoiceDetails.invoiceDate);

  const batchTitle =
    String(
      invoiceDetails.batchTitle ||
        resolvedGroup?.title ||
        student.batchName ||
        (Array.isArray(student.instruments) && student.instruments[0]) ||
        'Music Class Package'
    ).trim();

  const itemName = String(invoiceDetails.itemName || batchTitle || 'Music Class Package').trim();
  const description = String(
    invoiceDetails.description !== undefined
      ? invoiceDetails.description
      : `Online Music Class – ${batchTitle} (${creditsAdded} Classes)`
  ).trim();
  const hsnSac = String(invoiceDetails.hsnSac || settings.defaultHsnSac || '999293').trim();
  const unit = String(invoiceDetails.unit || 'Month').trim();

  const termsList =
    Array.isArray(invoiceDetails.termsAndConditions) && invoiceDetails.termsAndConditions.length > 0
      ? invoiceDetails.termsAndConditions.map((t) => String(t).trim()).filter(Boolean)
      : Array.isArray(settings.termsAndConditions) && settings.termsAndConditions.length > 0
      ? settings.termsAndConditions
      : BillingSettings.DEFAULT_TERMS;

  const invoice = await Invoice.create({
    invoiceNumber,
    invoiceType: calc.gstEnabled ? 'TAX_INVOICE' : 'BILL_OF_SUPPLY',
    invoiceDate: dateInfo.invoiceDate,
    invoiceDateKey: dateInfo.invoiceDateKey,
    invoiceDateDisplay: dateInfo.invoiceDateDisplay,
    studentId: student._id,
    creditTransactionId: creditRecord?._id || null,
    groupId: resolvedGroup?._id || null,
    seller: {
      businessName: invoiceDetails.businessName || settings.businessName || 'Sapta Swar Academy',
      phone: invoiceDetails.sellerPhone || settings.phone || '9179099793',
      email: invoiceDetails.sellerEmail || settings.email || 'saptaswarofficial@gmail.com',
      gstin: invoiceDetails.sellerGstin || settings.gstin || '23GLFPB5898R1Z9',
      stateCode: sellerState.code || settings.stateCode || '23',
      stateName: sellerState.name || settings.stateName || 'Madhya Pradesh',
      logoUrl: settings.logoUrl || '/logo.png',
      signatoryName: invoiceDetails.signatoryName || settings.signatoryName || 'Ankit',
      signatureImageUrl: settings.signatureImageUrl || '',
    },
    billTo: {
      name: String(invoiceDetails.buyerName || student.name || 'Student').trim(),
      phoneNumber: String(invoiceDetails.buyerPhone || student.phoneNumber || student.phone || '').trim(),
      email: String(invoiceDetails.buyerEmail || student.email || '').trim(),
      enrollmentNo: String(student.enrollmentNo || '').trim(),
      stateCode: placeOfSupplyResolved.code,
      stateName: placeOfSupplyResolved.name,
      placeOfSupply:
        placeOfSupplyResolved.placeOfSupply ||
        String(student.state || sellerState.placeOfSupply || '').trim(),
      address: String(invoiceDetails.buyerAddress || student.address || '').trim(),
    },
    packageDetails: {
      creditsAdded: Number(creditsAdded || 0),
      batchTitle,
      batchCode: resolvedGroup?.code || '',
      classesPerCycle: Number(student.frequencyRate || student.packageClasses || 8),
    },
    lineItems: [
      {
        itemName,
        description,
        hsnSac,
        quantity: calc.quantity,
        unit,
        unitPrice: calc.unitPriceExclTax,
        gstRate: calc.gstRate,
        taxableAmount: calc.taxableAmount,
        gstAmount: calc.totalTaxAmount,
        totalAmount: calc.totalAmount,
      },
    ],
    gstEnabled: calc.gstEnabled,
    priceIncludesGst,
    taxMode: calc.taxMode,
    taxableAmount: calc.taxableAmount,
    igstRate: calc.igstRate,
    igstAmount: calc.igstAmount,
    cgstRate: calc.cgstRate,
    cgstAmount: calc.cgstAmount,
    sgstRate: calc.sgstRate,
    sgstAmount: calc.sgstAmount,
    totalTaxAmount: calc.totalTaxAmount,
    subTotal: calc.subTotal,
    totalAmount: calc.totalAmount,
    amountInWords: calc.amountInWords,
    receivedAmount: calc.receivedAmount,
    balanceAmount: calc.balanceAmount,
    paymentStatus: calc.paymentStatus,
    paymentMode: String(invoiceDetails.paymentMode || 'UPI').trim(),
    paymentReference: String(invoiceDetails.paymentReference || '').trim(),
    termsAndConditions: termsList,
    remarks: String(invoiceDetails.remarks || creditRecord?.notes || '').trim(),
    sentToStudent: Boolean(sendToStudent),
    sentToStudentAt: sendToStudent ? new Date() : null,
    issuedBy,
    issuedByName,
  });

  if (sendToStudent) {
    await deliverInvoiceNotificationToStudent(invoice, student);
  }

  return invoice;
};

/**
 * GET /api/v1/invoices/settings
 */
const getBillingSettings = async (req, res, next) => {
  try {
    const settings = await getOrCreateBillingSettings();
    const prefix = String(settings.invoicePrefix || 'SSA').trim().toUpperCase() || 'SSA';
    const nextInvoiceNumberPreview = `${prefix}${settings.nextSequence || 26343}`;

    return successResponse(res, {
      settings,
      nextInvoiceNumberPreview,
      states: INDIAN_GST_STATES,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/v1/invoices/settings
 */
const updateBillingSettings = async (req, res, next) => {
  try {
    const settings = await getOrCreateBillingSettings();
    const {
      businessName,
      phone,
      email,
      gstin,
      state,
      stateCode,
      stateName,
      signatoryName,
      signatureImageUrl,
      defaultHsnSac,
      defaultGstRate,
      invoicePrefix,
      nextSequence,
      termsAndConditions,
    } = req.body;

    if (businessName !== undefined) settings.businessName = String(businessName).trim() || 'Sapta Swar Academy';
    if (phone !== undefined) settings.phone = String(phone).trim();
    if (email !== undefined) settings.email = String(email).trim();
    if (gstin !== undefined) settings.gstin = String(gstin).trim().toUpperCase();
    if (state !== undefined || stateCode !== undefined || stateName !== undefined) {
      const resolved = resolveStateSelection(state || `${stateCode || ''}-${stateName || ''}`);
      if (resolved.code) settings.stateCode = resolved.code;
      if (resolved.name) settings.stateName = resolved.name;
    }
    if (signatoryName !== undefined) settings.signatoryName = String(signatoryName).trim();
    if (signatureImageUrl !== undefined) settings.signatureImageUrl = String(signatureImageUrl).trim();
    if (defaultHsnSac !== undefined) settings.defaultHsnSac = String(defaultHsnSac).trim() || '999293';
    if (defaultGstRate !== undefined && !Number.isNaN(Number(defaultGstRate))) {
      settings.defaultGstRate = Math.min(28, Math.max(0, Number(defaultGstRate)));
    }
    if (invoicePrefix !== undefined && String(invoicePrefix).trim()) {
      settings.invoicePrefix = String(invoicePrefix).trim().toUpperCase();
    }
    if (nextSequence !== undefined && Number(nextSequence) >= 1) {
      settings.nextSequence = Math.round(Number(nextSequence));
    }
    if (Array.isArray(termsAndConditions)) {
      settings.termsAndConditions = termsAndConditions.map((t) => String(t).trim()).filter(Boolean);
    }

    await settings.save();
    const nextInvoiceNumberPreview = `${settings.invoicePrefix}${settings.nextSequence}`;
    return successResponse(
      res,
      { settings, nextInvoiceNumberPreview, states: INDIAN_GST_STATES },
      'Academy Tax Invoice billing settings updated.'
    );
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/invoices (Admin list with filters & pagination)
 */
const listInvoices = async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const search = String(req.query.search || '').trim();
    const status = String(req.query.paymentStatus || 'ALL').toUpperCase();
    const studentId = String(req.query.studentId || '').trim();
    const startDate = String(req.query.startDate || '').trim();
    const endDate = String(req.query.endDate || '').trim();

    const filter = {};
    if (status && status !== 'ALL') {
      filter.paymentStatus = status;
    }
    if (studentId && studentId !== 'ALL' && mongoose.Types.ObjectId.isValid(studentId)) {
      filter.studentId = new mongoose.Types.ObjectId(studentId);
    }
    if (startDate || endDate) {
      filter.invoiceDateKey = {};
      if (startDate) filter.invoiceDateKey.$gte = startDate;
      if (endDate) filter.invoiceDateKey.$lte = endDate;
    }
    if (search) {
      const regex = new RegExp(escapeRegex(search), 'i');
      filter.$or = [
        { invoiceNumber: regex },
        { 'billTo.name': regex },
        { 'billTo.phoneNumber': regex },
        { 'billTo.enrollmentNo': regex },
        { 'packageDetails.batchTitle': regex },
      ];
    }

    const skip = (page - 1) * limit;
    const [invoices, totalAgg] = await Promise.all([
      Invoice.find(filter).sort({ invoiceDate: -1, createdAt: -1 }).skip(skip).limit(limit).lean(),
      Invoice.aggregate([
        { $match: filter },
        {
          $group: {
            _id: null,
            totalCount: { $sum: 1 },
            totalBilled: { $sum: '$totalAmount' },
            totalTax: { $sum: '$totalTaxAmount' },
            totalReceived: { $sum: '$receivedAmount' },
            totalBalance: { $sum: '$balanceAmount' },
          },
        },
      ]),
    ]);

    const agg = totalAgg[0] || {
      totalCount: 0,
      totalBilled: 0,
      totalTax: 0,
      totalReceived: 0,
      totalBalance: 0,
    };
    const total = agg.totalCount || 0;

    return successResponse(res, {
      invoices,
      summary: {
        totalCount: total,
        totalBilled: Math.round((agg.totalBilled || 0) * 100) / 100,
        totalTax: Math.round((agg.totalTax || 0) * 100) / 100,
        totalReceived: Math.round((agg.totalReceived || 0) * 100) / 100,
        totalBalance: Math.round((agg.totalBalance || 0) * 100) / 100,
      },
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/invoices/my (Authenticated student's bills)
 */
const getMyInvoices = async (req, res, next) => {
  try {
    const candidateIds = await resolveStudentCandidateIds(req.user?.userId);
    if (candidateIds.length === 0) {
      return successResponse(res, { invoices: [] });
    }

    const invoices = await Invoice.find({
      studentId: { $in: candidateIds },
      sentToStudent: { $ne: false },
    })
      .sort({ invoiceDate: -1, createdAt: -1 })
      .lean();

    return successResponse(res, { invoices });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/invoices/:id (Admin/Manager or owning Student)
 */
const getInvoiceById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const query = mongoose.Types.ObjectId.isValid(id)
      ? { _id: id }
      : { invoiceNumber: String(id || '').trim().toUpperCase() };

    const invoice = await Invoice.findOne(query).lean();
    if (!invoice) {
      return errorResponse(res, 'Invoice / Bill not found.', statusCodes.NOT_FOUND);
    }

    const role = String(req.user?.role || '').toUpperCase();
    const isAdmin =
      role === ROLES.ADMIN ||
      role === ROLES.MANAGER ||
      req.user?.isDevAdmin ||
      req.user?.isApiAdmin;

    if (!isAdmin) {
      const candidateIds = await resolveStudentCandidateIds(req.user?.userId);
      const invStudentId = (invoice.studentId?._id || invoice.studentId || '').toString();
      if (!candidateIds.some((cid) => cid.toString() === invStudentId)) {
        return errorResponse(res, 'Access denied to this invoice.', statusCodes.FORBIDDEN);
      }
    }

    return successResponse(res, { invoice });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/invoices/:id/send (Admin resend bill notification to student)
 */
const sendInvoiceToStudent = async (req, res, next) => {
  try {
    const invoice = await Invoice.findById(req.params.id);
    if (!invoice) {
      return errorResponse(res, 'Invoice not found.', statusCodes.NOT_FOUND);
    }

    invoice.sentToStudent = true;
    invoice.sentToStudentAt = new Date();
    await invoice.save();

    const student =
      (await Student.findById(invoice.studentId).lean().catch(() => null)) ||
      (await User.findById(invoice.studentId).lean().catch(() => null));

    if (student) {
      await deliverInvoiceNotificationToStudent(invoice, student);
    }

    return successResponse(
      res,
      { invoice },
      `Tax Invoice ${invoice.invoiceNumber} sent to ${student?.name || 'student'}.`
    );
  } catch (err) {
    next(err);
  }
};

module.exports = {
  createInvoiceForCreditAdjustment,
  getBillingSettings,
  updateBillingSettings,
  listInvoices,
  getMyInvoices,
  getInvoiceById,
  sendInvoiceToStudent,
};
