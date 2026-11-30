const DEFAULT_STUDENT_FEE = 800;
const DEFAULT_FREQUENCY_RATE = 8;

/**
 * Extracts raw frequency input supporting both `frequencyRate` and legacy `packageClasses`.
 */
function extractFrequencyInput(payload = {}) {
  if (!payload || typeof payload !== 'object') return undefined;
  if (payload.frequencyRate !== undefined) return payload.frequencyRate;
  if (payload.packageClasses !== undefined) return payload.packageClasses;
  if (payload.classesPerCycle !== undefined) return payload.classesPerCycle;
  return undefined;
}

/**
 * Parses and validates a positive integer class frequency (>= 1).
 * Returns `{ provided: false, valid: true, value: defaultValue }` when omitted.
 */
function parseFrequencyRate(raw, defaultValue = DEFAULT_FREQUENCY_RATE) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { provided: false, valid: true, value: defaultValue };
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return { provided: true, valid: false, value: null };
  }
  return { provided: true, valid: true, value: Math.round(parsed) };
}

/**
 * Parses a non-negative student fee (>= 0).
 * Explicit `0` is preserved; omitted values yield `{ provided: false }`.
 */
function parseStudentFee(raw, defaultValue = DEFAULT_STUDENT_FEE) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { provided: false, valid: true, value: defaultValue };
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { provided: true, valid: false, value: null };
  }
  return { provided: true, valid: true, value: Math.round(parsed * 100) / 100 };
}

/**
 * Computes normalized billing & divisor metrics for a student document.
 * Preserves explicit ₹0 fees while defaulting unset fields cleanly.
 */
function resolveStudentBillingMetrics(student) {
  const feeParsed = parseStudentFee(student?.fee, DEFAULT_STUDENT_FEE);
  const studentFee = feeParsed.valid ? feeParsed.value : DEFAULT_STUDENT_FEE;

  const rawFreq =
    student?.frequencyRate !== undefined && student?.frequencyRate !== null && String(student.frequencyRate).trim() !== ''
      ? student.frequencyRate
      : student?.packageClasses;
  const freqParsed = parseFrequencyRate(rawFreq, DEFAULT_FREQUENCY_RATE);
  const frequencyRate = freqParsed.valid ? freqParsed.value : DEFAULT_FREQUENCY_RATE;

  const effectiveClassFee = Math.round((studentFee / frequencyRate) * 100) / 100;

  return {
    studentFee,
    frequencyRate,
    packageClasses: frequencyRate,
    effectiveClassFee,
  };
}

module.exports = {
  DEFAULT_STUDENT_FEE,
  DEFAULT_FREQUENCY_RATE,
  extractFrequencyInput,
  parseFrequencyRate,
  parseStudentFee,
  resolveStudentBillingMetrics,
};
