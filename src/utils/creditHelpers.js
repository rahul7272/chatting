/**
 * Shared Non-Negative Credit Utilities
 * Guarantees student class credit balances never fall below 0 across attendance,
 * manual adjustments, admissions, imports, and legacy DB reads.
 */

const clampNonNegativeCredits = (value, fallback = 0) => {
  if (value === undefined || value === null || value === '') {
    const fb = Number(fallback);
    return Number.isFinite(fb) ? Math.max(0, fb) : 0;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    const fb = Number(fallback);
    return Number.isFinite(fb) ? Math.max(0, fb) : 0;
  }
  return Math.max(0, num);
};

/**
 * Parses and validates a non-negative credit input (`>= 0`).
 */
const parseNonNegativeCreditsInput = (raw, defaultValue = 0) => {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { provided: false, valid: true, value: clampNonNegativeCredits(defaultValue, 0) };
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { provided: true, valid: false, value: null };
  }
  return { provided: true, valid: true, value: Math.round(parsed) };
};

/**
 * Computes a class-attendance credit deduction with a strict floor of 0.
 * If the student already has 0 credits, no deduction is taken (`shouldDeduct: false`)
 * so attendance.creditDeducted stays false and later corrections never grant phantom refunds.
 */
const computeAttendanceDeduction = (currentBalanceRaw, deductionAmount = 1) => {
  const rawNum = Number(currentBalanceRaw ?? 0);
  const safeCurrent = clampNonNegativeCredits(rawNum, 0);
  const amount = Math.max(1, Number(deductionAmount) || 1);

  if (safeCurrent <= 0) {
    return {
      shouldDeduct: false,
      actualDelta: 0,
      newBalance: 0,
      healLegacyNegative: Number.isFinite(rawNum) && rawNum < 0,
    };
  }

  const deducted = Math.min(safeCurrent, amount);
  const newBalance = Math.max(0, safeCurrent - deducted);

  return {
    shouldDeduct: true,
    actualDelta: -deducted,
    newBalance,
    healLegacyNegative: false,
  };
};

/**
 * Computes a credit refund (e.g., exempt status correction or cleared attendance),
 * clamped cleanly above 0 even if starting from a legacy negative balance.
 */
const computeAttendanceRefund = (currentBalanceRaw, refundAmount = 1) => {
  const safeCurrent = clampNonNegativeCredits(currentBalanceRaw, 0);
  const refund = Math.max(0, Number(refundAmount) || 0);
  const newBalance = Math.max(0, safeCurrent + refund);
  return {
    actualDelta: newBalance - safeCurrent,
    newBalance,
  };
};

/**
 * Validates and computes a manual admin credit adjustment (+/- delta).
 * Rejects deductions that would drop balance below 0.
 */
const computeManualCreditAdjustment = (currentBalanceRaw, deltaRaw) => {
  const delta = Number(deltaRaw);
  if (!Number.isFinite(delta) || delta === 0) {
    return {
      allowed: false,
      currentBalance: clampNonNegativeCredits(currentBalanceRaw, 0),
      requestedDelta: deltaRaw,
      error: 'Please enter a valid non-zero credit adjustment amount.',
    };
  }

  const safeCurrent = clampNonNegativeCredits(currentBalanceRaw, 0);
  const nextBalance = safeCurrent + delta;

  if (delta < 0 && nextBalance < 0) {
    return {
      allowed: false,
      currentBalance: safeCurrent,
      requestedDelta: delta,
      error:
        safeCurrent === 0
          ? 'Student credit balance is already 0 and cannot go negative.'
          : `Cannot deduct ${Math.abs(delta)} credit(s) because student only has ${safeCurrent} available. Credit balance cannot go below 0.`,
    };
  }

  return {
    allowed: true,
    currentBalance: safeCurrent,
    delta,
    newBalance: Math.max(0, nextBalance),
  };
};

/**
 * Idempotent database sanitizer: heals any historical negative balances (`< 0` -> `0`)
 * across students, legacy student users, credit ledger rows, and renewal tasks.
 */
const sanitizeNegativeCreditsInDatabase = async (db) => {
  if (!db) return { studentsFixed: 0, usersFixed: 0, creditsFixed: 0, renewalsFixed: 0 };

  const [studentsRes, usersRes, creditsRes, renewalsRes] = await Promise.all([
    db.collection('students').updateMany(
      { enrolledCreditBalance: { $lt: 0 } },
      { $set: { enrolledCreditBalance: 0 } }
    ),
    db.collection('users').updateMany(
      { enrolledCreditBalance: { $lt: 0 } },
      { $set: { enrolledCreditBalance: 0 } }
    ),
    db.collection('credits').updateMany(
      { resultingBalance: { $lt: 0 } },
      { $set: { resultingBalance: 0 } }
    ),
    db.collection('renewaltasks').updateMany(
      { currentBalance: { $lt: 0 } },
      { $set: { currentBalance: 0 } }
    ),
  ]);

  return {
    studentsFixed: studentsRes?.modifiedCount || 0,
    usersFixed: usersRes?.modifiedCount || 0,
    creditsFixed: creditsRes?.modifiedCount || 0,
    renewalsFixed: renewalsRes?.modifiedCount || 0,
  };
};

module.exports = {
  clampNonNegativeCredits,
  parseNonNegativeCreditsInput,
  computeAttendanceDeduction,
  computeAttendanceRefund,
  computeManualCreditAdjustment,
  sanitizeNegativeCreditsInDatabase,
};
