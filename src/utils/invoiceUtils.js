const BillingSettings = require('../models/BillingSettings');
const Invoice = require('../models/Invoice');

const INDIAN_GST_STATES = [
  { code: '01', name: 'Jammu and Kashmir' },
  { code: '02', name: 'Himachal Pradesh' },
  { code: '03', name: 'Punjab' },
  { code: '04', name: 'Chandigarh' },
  { code: '05', name: 'Uttarakhand' },
  { code: '06', name: 'Haryana' },
  { code: '07', name: 'Delhi' },
  { code: '08', name: 'Rajasthan' },
  { code: '09', name: 'Uttar Pradesh' },
  { code: '10', name: 'Bihar' },
  { code: '11', name: 'Sikkim' },
  { code: '12', name: 'Arunachal Pradesh' },
  { code: '13', name: 'Nagaland' },
  { code: '14', name: 'Manipur' },
  { code: '15', name: 'Mizoram' },
  { code: '16', name: 'Tripura' },
  { code: '17', name: 'Meghalaya' },
  { code: '18', name: 'Assam' },
  { code: '19', name: 'West Bengal' },
  { code: '20', name: 'Jharkhand' },
  { code: '21', name: 'Odisha' },
  { code: '22', name: 'Chhattisgarh' },
  { code: '23', name: 'Madhya Pradesh' },
  { code: '24', name: 'Gujarat' },
  { code: '26', name: 'Dadra and Nagar Haveli and Daman and Diu' },
  { code: '27', name: 'Maharashtra' },
  { code: '29', name: 'Karnataka' },
  { code: '30', name: 'Goa' },
  { code: '31', name: 'Lakshadweep' },
  { code: '32', name: 'Kerala' },
  { code: '33', name: 'Tamil Nadu' },
  { code: '34', name: 'Puducherry' },
  { code: '35', name: 'Andaman and Nicobar Islands' },
  { code: '36', name: 'Telangana' },
  { code: '37', name: 'Andhra Pradesh' },
  { code: '38', name: 'Ladakh' },
];

const STATE_ALIASES = {
  up: '09',
  mp: '23',
  dl: '07',
  mh: '27',
  hr: '06',
  rj: '08',
  pb: '03',
  gj: '24',
  ka: '29',
  tn: '33',
  wb: '19',
  ts: '36',
  ap: '37',
  uk: '05',
  uttaranchal: '05',
  orissa: '21',
  pondicherry: '34',
  'new delhi': '07',
};

const round2 = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;

function resolveStateSelection(rawInput = '') {
  const raw = String(rawInput || '').trim();
  if (!raw) {
    return { code: '', name: '', placeOfSupply: '' };
  }

  // Exact '23-Madhya Pradesh' format
  const codePrefixMatch = raw.match(/^(\d{2})\s*[-–]\s*(.+)$/);
  if (codePrefixMatch) {
    const c = codePrefixMatch[1];
    const foundByCode = INDIAN_GST_STATES.find((s) => s.code === c);
    if (foundByCode) {
      return {
        code: foundByCode.code,
        name: foundByCode.name,
        placeOfSupply: `${foundByCode.code}-${foundByCode.name}`,
      };
    }
    const cleanName = codePrefixMatch[2].trim();
    return { code: c, name: cleanName, placeOfSupply: `${c}-${cleanName}` };
  }

  // Match by code only ('09')
  if (/^\d{2}$/.test(raw)) {
    const found = INDIAN_GST_STATES.find((s) => s.code === raw);
    if (found) {
      return {
        code: found.code,
        name: found.name,
        placeOfSupply: `${found.code}-${found.name}`,
      };
    }
  }

  const lower = raw.toLowerCase();
  const aliasCode = STATE_ALIASES[lower];
  if (aliasCode) {
    const found = INDIAN_GST_STATES.find((s) => s.code === aliasCode);
    if (found) {
      return {
        code: found.code,
        name: found.name,
        placeOfSupply: `${found.code}-${found.name}`,
      };
    }
  }

  const exactName = INDIAN_GST_STATES.find((s) => s.name.toLowerCase() === lower);
  if (exactName) {
    return {
      code: exactName.code,
      name: exactName.name,
      placeOfSupply: `${exactName.code}-${exactName.name}`,
    };
  }

  const partial = INDIAN_GST_STATES.find(
    (s) => lower.includes(s.name.toLowerCase()) || s.name.toLowerCase().includes(lower)
  );
  if (partial) {
    return {
      code: partial.code,
      name: partial.name,
      placeOfSupply: `${partial.code}-${partial.name}`,
    };
  }

  return { code: '', name: raw, placeOfSupply: raw };
}

const ONES = [
  '',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
  'Ten',
  'Eleven',
  'Twelve',
  'Thirteen',
  'Fourteen',
  'Fifteen',
  'Sixteen',
  'Seventeen',
  'Eighteen',
  'Nineteen',
];

const TENS = [
  '',
  '',
  'Twenty',
  'Thirty',
  'Forty',
  'Fifty',
  'Sixty',
  'Seventy',
  'Eighty',
  'Ninety',
];

function twoDigitsToWords(n) {
  const num = Number(n);
  if (num <= 0) return '';
  if (num < 20) return ONES[num];
  const tenPart = TENS[Math.floor(num / 10)];
  const onePart = ONES[num % 10];
  return onePart ? `${tenPart} ${onePart}` : tenPart;
}

function integerToIndianWords(n) {
  let num = Math.floor(Math.max(0, Number(n) || 0));
  if (num === 0) return 'Zero';

  const parts = [];
  const crore = Math.floor(num / 10000000);
  num %= 10000000;
  const lakh = Math.floor(num / 100000);
  num %= 100000;
  const thousand = Math.floor(num / 1000);
  num %= 1000;
  const hundred = Math.floor(num / 100);
  const rest = num % 100;

  if (crore > 0) parts.push(`${integerToIndianWords(crore)} Crore`);
  if (lakh > 0) parts.push(`${twoDigitsToWords(lakh)} Lakh`);
  if (thousand > 0) parts.push(`${twoDigitsToWords(thousand)} Thousand`);
  if (hundred > 0) parts.push(`${ONES[hundred]} Hundred`);
  if (rest > 0) {
    if (parts.length > 0) parts.push(`and ${twoDigitsToWords(rest)}`);
    else parts.push(twoDigitsToWords(rest));
  }

  return parts.join(' ');
}

function numberToIndianWords(amount) {
  const val = round2(Math.max(0, Number(amount) || 0));
  const rupees = Math.floor(val);
  const paisa = Math.round((val - rupees) * 100);

  const rupeeWords = `${integerToIndianWords(rupees)} ${rupees === 1 ? 'Rupee' : 'Rupees'}`;
  if (paisa > 0) {
    return `${rupeeWords} and ${integerToIndianWords(paisa)} Paisa only`;
  }
  return `${rupeeWords} only`;
}

function calculateInvoiceFinancials({
  unitPrice = 0,
  quantity = 1,
  gstEnabled = true,
  gstRate = 18,
  priceIncludesGst = false,
  sellerStateCode = '23',
  supplyStateCode = '',
  receivedAmount,
}) {
  const qty = Math.max(0, Number(quantity) || 1);
  const enteredUnit = Math.max(0, Number(unitPrice) || 0);
  const rate = gstEnabled ? Math.max(0, Number(gstRate) || 0) : 0;

  let lineUnitPriceExclTax = enteredUnit;
  let taxableAmount = 0;
  let gstAmount = 0;
  let totalAmount = 0;

  if (gstEnabled && rate > 0 && priceIncludesGst) {
    const grossLine = round2(enteredUnit * qty);
    taxableAmount = round2(grossLine / (1 + rate / 100));
    gstAmount = round2(grossLine - taxableAmount);
    totalAmount = grossLine;
    lineUnitPriceExclTax = qty > 0 ? round2(taxableAmount / qty) : taxableAmount;
  } else {
    taxableAmount = round2(enteredUnit * qty);
    gstAmount = gstEnabled && rate > 0 ? round2((taxableAmount * rate) / 100) : 0;
    totalAmount = round2(taxableAmount + gstAmount);
  }

  let taxMode = 'NONE';
  let igstRate = 0;
  let igstAmount = 0;
  let cgstRate = 0;
  let cgstAmount = 0;
  let sgstRate = 0;
  let sgstAmount = 0;

  if (gstEnabled && rate > 0) {
    const sCode = String(sellerStateCode || '23').trim();
    const bCode = String(supplyStateCode || '').trim();
    if (bCode && sCode && bCode === sCode) {
      taxMode = 'CGST_SGST';
      cgstRate = round2(rate / 2);
      sgstRate = round2(rate / 2);
      cgstAmount = round2(gstAmount / 2);
      sgstAmount = round2(gstAmount - cgstAmount);
    } else {
      taxMode = 'IGST';
      igstRate = round2(rate);
      igstAmount = gstAmount;
    }
  }

  const received =
    receivedAmount !== undefined && receivedAmount !== null && String(receivedAmount).trim() !== ''
      ? Math.min(totalAmount, Math.max(0, round2(receivedAmount)))
      : totalAmount;
  const balance = round2(Math.max(0, totalAmount - received));

  let paymentStatus = 'PAID';
  if (totalAmount > 0 && received <= 0) {
    paymentStatus = 'UNPAID';
  } else if (balance > 0.009) {
    paymentStatus = 'PARTIAL';
  }

  return {
    quantity: qty,
    unitPriceExclTax: lineUnitPriceExclTax,
    gstEnabled: Boolean(gstEnabled && rate > 0),
    gstRate: rate,
    taxMode,
    taxableAmount,
    igstRate,
    igstAmount,
    cgstRate,
    cgstAmount,
    sgstRate,
    sgstAmount,
    totalTaxAmount: gstAmount,
    subTotal: totalAmount,
    totalAmount,
    receivedAmount: received,
    balanceAmount: balance,
    paymentStatus,
    amountInWords: numberToIndianWords(totalAmount),
  };
}

function formatInvoiceDateStrings(dateInput) {
  let d = dateInput ? new Date(dateInput) : new Date();
  if (Number.isNaN(d.getTime())) d = new Date();
  // Format in IST (+05:30) so dates never shift around midnight
  const istMs = d.getTime() + 330 * 60 * 1000;
  const ist = new Date(istMs);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const day = String(ist.getUTCDate()).padStart(2, '0');
  return {
    invoiceDate: d,
    invoiceDateKey: `${y}-${m}-${day}`,
    invoiceDateDisplay: `${day}-${m}-${y}`,
  };
}

async function getOrCreateBillingSettings() {
  let settings = await BillingSettings.findOne({ key: 'default' });
  if (!settings) {
    settings = await BillingSettings.create({ key: 'default' });
  }
  return settings;
}

async function allocateNextInvoiceNumber(customInvoiceNumber = '') {
  const settings = await getOrCreateBillingSettings();
  const custom = String(customInvoiceNumber || '').trim().toUpperCase();
  if (custom) {
    const existing = await Invoice.findOne({ invoiceNumber: custom }).select('_id').lean();
    if (!existing) {
      return { invoiceNumber: custom, settings };
    }
  }

  const prefix = String(settings.invoicePrefix || 'SSA').trim().toUpperCase() || 'SSA';
  for (let i = 0; i < 20; i += 1) {
    const updated = await BillingSettings.findOneAndUpdate(
      { key: 'default' },
      { $inc: { nextSequence: 1 } },
      { new: false, upsert: true }
    );
    const seqNum = updated?.nextSequence || settings.nextSequence || 26343;
    const candidate = `${prefix}${seqNum}`;
    const conflict = await Invoice.findOne({ invoiceNumber: candidate }).select('_id').lean();
    if (!conflict) {
      return { invoiceNumber: candidate, settings };
    }
  }

  return { invoiceNumber: `${prefix}${Date.now().toString().slice(-6)}`, settings };
}

module.exports = {
  INDIAN_GST_STATES,
  round2,
  resolveStateSelection,
  numberToIndianWords,
  calculateInvoiceFinancials,
  formatInvoiceDateStrings,
  getOrCreateBillingSettings,
  allocateNextInvoiceNumber,
};
