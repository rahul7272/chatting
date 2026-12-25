const crypto = require('crypto');
const OtpSession = require('../models/OtpSession');
const EmailOtpSession = require('../models/EmailOtpSession');
const env = require('../config/env');
const { verifyFirebaseIdToken } = require('../config/firebase');
const { normalizeCanonicalPhone, phonesMatch } = require('../utils/userLocator');
const emailService = require('./email.service');
const logger = require('../utils/logger');

const ALLOWED_OTP_ROLES = new Set(['STUDENT', 'TEACHER', 'TEACHER_REGISTER', 'ACCOUNT_DELETE']);
const ALLOWED_EMAIL_PURPOSES = new Set(['EMAIL_REGISTER', 'EMAIL_LOGIN', 'PASSWORD_RESET']);
const ALLOWED_EMAIL_ROLES = new Set(['STUDENT', 'TEACHER']);

const normalizeOtpRole = (role) => {
  const normalized = (role || 'STUDENT').toString().trim().toUpperCase();
  return ALLOWED_OTP_ROLES.has(normalized) ? normalized : 'STUDENT';
};

const normalizeEmailPurpose = (purpose) => {
  const normalized = (purpose || 'EMAIL_LOGIN').toString().trim().toUpperCase();
  return ALLOWED_EMAIL_PURPOSES.has(normalized) ? normalized : 'EMAIL_LOGIN';
};

const normalizeEmailRole = (role) => {
  const normalized = (role || 'STUDENT').toString().trim().toUpperCase();
  return ALLOWED_EMAIL_ROLES.has(normalized) ? normalized : 'STUDENT';
};

const hashOtp = ({ normalizedPhone, role, otp, salt }) => {
  return crypto
    .createHmac('sha256', env.jwt.secret)
    .update(`${normalizedPhone}:${role}:${salt}:${otp}`)
    .digest('hex');
};

const hashEmailOtp = ({ normalizedEmail, purpose, role, otp, salt }) => {
  return crypto
    .createHmac('sha256', env.jwt.secret)
    .update(`email:${normalizedEmail}:${purpose}:${role}:${salt}:${otp}`)
    .digest('hex');
};

const safeHexEqual = (hexA, hexB) => {
  if (!hexA || !hexB || hexA.length !== hexB.length) return false;
  return crypto.timingSafeEqual(Buffer.from(hexA, 'hex'), Buffer.from(hexB, 'hex'));
};

const generateOtpCode = () => {
  return String(crypto.randomInt(100000, 1000000));
};

const dispatchSmsOtp = async ({ phoneNumber, otp, role }) => {
  if (env.auth.smsWebhookUrl) {
    const headers = { 'Content-Type': 'application/json' };
    if (env.auth.smsWebhookToken) {
      headers.Authorization = `Bearer ${env.auth.smsWebhookToken}`;
    }

    const res = await fetch(env.auth.smsWebhookUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        phoneNumber,
        otp,
        role,
        message: `Your Academy login verification code is ${otp}. Valid for ${Math.round(
          env.auth.otpTtlSeconds / 60
        )} minutes.`,
      }),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`SMS gateway responded with HTTP ${res.status}: ${errBody}`);
    }
    return { channel: 'sms_webhook' };
  }

  if (!env.isProduction) {
    // Log strictly on local/dev console when no SMS provider is configured
    logger.info(`[OTP Dev Dispatch] Phone=${phoneNumber} Role=${role} OTP=${otp} TTL=${env.auth.otpTtlSeconds}s`);
    return { channel: 'dev_console' };
  }

  throw new Error(
    'SMS gateway is not configured on the server. Please verify via Firebase Phone Auth or configure SMS_WEBHOOK_URL.'
  );
};

const createAndDispatchOtp = async ({ phoneNumber, role }) => {
  const normalizedPhone = normalizeCanonicalPhone(phoneNumber);
  if (!normalizedPhone || normalizedPhone.length < 10) {
    const err = new Error('Please enter a valid 10-digit mobile number.');
    err.statusCode = 400;
    throw err;
  }

  const targetRole = normalizeOtpRole(role);
  const now = new Date();

  const existing = await OtpSession.findOne({ normalizedPhone, role: targetRole }).lean();
  if (existing && existing.resendAvailableAt && new Date(existing.resendAvailableAt) > now) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((new Date(existing.resendAvailableAt).getTime() - now.getTime()) / 1000)
    );
    const err = new Error(`Please wait ${retryAfterSeconds}s before requesting another OTP.`);
    err.statusCode = 429;
    err.retryAfterSeconds = retryAfterSeconds;
    throw err;
  }

  const otp = generateOtpCode();
  const salt = crypto.randomBytes(16).toString('hex');
  const otpHash = hashOtp({ normalizedPhone, role: targetRole, otp, salt });
  const expiresAt = new Date(now.getTime() + env.auth.otpTtlSeconds * 1000);
  const resendAvailableAt = new Date(now.getTime() + env.auth.otpResendCooldownSeconds * 1000);

  await OtpSession.findOneAndUpdate(
    { normalizedPhone, role: targetRole },
    {
      $set: {
        otpHash,
        salt,
        attempts: 0,
        resendAvailableAt,
        expiresAt,
      },
    },
    { upsert: true, new: true }
  );

  const dispatchResult = await dispatchSmsOtp({
    phoneNumber,
    otp,
    role: targetRole,
  });

  return {
    normalizedPhone,
    expiresInSeconds: env.auth.otpTtlSeconds,
    resendCooldownSeconds: env.auth.otpResendCooldownSeconds,
    channel: dispatchResult.channel,
  };
};

const verifyOtpChallenge = async ({ phoneNumber, role, otp, firebaseIdToken }) => {
  const normalizedPhone = normalizeCanonicalPhone(phoneNumber);
  if (!normalizedPhone || normalizedPhone.length < 10) {
    const err = new Error('Please enter a valid mobile number.');
    err.statusCode = 400;
    throw err;
  }

  const targetRole = normalizeOtpRole(role);

  // Path 1: Firebase Phone Auth token verification (real SMS handled via Firebase SDK)
  if (firebaseIdToken) {
    let decoded;
    try {
      decoded = await verifyFirebaseIdToken(firebaseIdToken);
    } catch (fbErr) {
      const err = new Error('Invalid or expired Firebase phone verification token.');
      err.statusCode = 401;
      throw err;
    }

    if (!decoded || !decoded.phone_number || !phonesMatch(decoded.phone_number, phoneNumber)) {
      const err = new Error('Verified phone number does not match the requested mobile number.');
      err.statusCode = 401;
      throw err;
    }

    await OtpSession.deleteOne({ normalizedPhone, role: targetRole }).catch(() => {});
    return { verified: true, method: 'firebase_phone', verifiedPhone: decoded.phone_number };
  }

  const cleanOtp = (otp || '').toString().trim();
  if (!cleanOtp || !/^\d{6}$/.test(cleanOtp)) {
    const err = new Error('Please enter a valid 6-digit OTP verification code.');
    err.statusCode = 400;
    throw err;
  }

  // Path 2: Strictly opt-in dev test OTP (disabled in production and unless ALLOW_DEV_TEST_OTP=true)
  if (env.auth.allowDevTestOtp && env.auth.devTestOtp && cleanOtp === env.auth.devTestOtp) {
    await OtpSession.deleteOne({ normalizedPhone, role: targetRole }).catch(() => {});
    return { verified: true, method: 'dev_test_otp', verifiedPhone: phoneNumber };
  }

  // Path 3: Server-generated hashed OTP verification with attempt limiting
  const session = await OtpSession.findOne({ normalizedPhone, role: targetRole });
  if (!session) {
    const err = new Error('OTP session not found or expired. Please request a new OTP.');
    err.statusCode = 401;
    throw err;
  }

  if (session.expiresAt <= new Date()) {
    await OtpSession.deleteOne({ _id: session._id }).catch(() => {});
    const err = new Error('OTP has expired. Please request a new code.');
    err.statusCode = 401;
    throw err;
  }

  if (session.attempts >= env.auth.otpMaxAttempts) {
    await OtpSession.deleteOne({ _id: session._id }).catch(() => {});
    const err = new Error('Too many failed OTP attempts. Please request a new OTP.');
    err.statusCode = 429;
    throw err;
  }

  const expectedHash = hashOtp({
    normalizedPhone,
    role: targetRole,
    otp: cleanOtp,
    salt: session.salt,
  });

  if (!safeHexEqual(expectedHash, session.otpHash)) {
    const nextAttempts = session.attempts + 1;
    if (nextAttempts >= env.auth.otpMaxAttempts) {
      await OtpSession.deleteOne({ _id: session._id }).catch(() => {});
      const err = new Error('Too many failed OTP attempts. Please request a new OTP.');
      err.statusCode = 429;
      throw err;
    }
    session.attempts = nextAttempts;
    await session.save();
    const remaining = env.auth.otpMaxAttempts - nextAttempts;
    const err = new Error(`Invalid OTP verification code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`);
    err.statusCode = 401;
    throw err;
  }

  // Single-use: consume OTP immediately after verification
  await OtpSession.deleteOne({ _id: session._id }).catch(() => {});
  return { verified: true, method: 'otp_session', verifiedPhone: phoneNumber };
};

/**
 * Generates and emails a 6-digit OTP for Email Registration, Email Login, or Password Reset.
 */
const issueAndSendEmailOtp = async ({
  email,
  purpose,
  role = 'STUDENT',
  recipientName = 'Learner',
  accountId = null,
}) => {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    const err = new Error('Please enter a valid email address.');
    err.statusCode = 400;
    throw err;
  }

  const targetPurpose = normalizeEmailPurpose(purpose);
  const targetRole = normalizeEmailRole(role);
  const now = new Date();

  const existing = await EmailOtpSession.findOne({
    normalizedEmail,
    purpose: targetPurpose,
    role: targetRole,
  }).lean();

  if (existing && existing.resendAvailableAt && new Date(existing.resendAvailableAt) > now) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((new Date(existing.resendAvailableAt).getTime() - now.getTime()) / 1000)
    );
    const err = new Error(`Please wait ${retryAfterSeconds}s before requesting another email OTP.`);
    err.statusCode = 429;
    err.retryAfterSeconds = retryAfterSeconds;
    throw err;
  }

  const otp = generateOtpCode();
  const salt = crypto.randomBytes(16).toString('hex');
  const otpHash = hashEmailOtp({
    normalizedEmail,
    purpose: targetPurpose,
    role: targetRole,
    otp,
    salt,
  });
  const expiresAt = new Date(now.getTime() + env.auth.otpTtlSeconds * 1000);
  const resendAvailableAt = new Date(now.getTime() + env.auth.otpResendCooldownSeconds * 1000);

  const sessionDoc = await EmailOtpSession.findOneAndUpdate(
    { normalizedEmail, purpose: targetPurpose, role: targetRole },
    {
      $set: {
        accountId: accountId || null,
        otpHash,
        salt,
        attempts: 0,
        resendAvailableAt,
        expiresAt,
      },
    },
    { upsert: true, new: true }
  );

  try {
    const delivery = await emailService.sendOtpEmail({
      toEmail: normalizedEmail,
      recipientName,
      otp,
      purpose: targetPurpose,
      expiresMinutes: Math.max(1, Math.round(env.auth.otpTtlSeconds / 60)),
    });

    return {
      normalizedEmail,
      expiresInSeconds: env.auth.otpTtlSeconds,
      resendCooldownSeconds: env.auth.otpResendCooldownSeconds,
      deliveredVia: delivery.deliveredVia,
    };
  } catch (sendErr) {
    // Roll back freshly upserted OTP session if email delivery failed so user isn't locked by resend cooldown
    if (sessionDoc?._id) {
      await EmailOtpSession.deleteOne({ _id: sessionDoc._id }).catch(() => {});
    }
    throw sendErr;
  }
};

/**
 * Verifies a 6-digit Email OTP session with attempt limits and single-use deletion.
 */
const verifyEmailOtpChallenge = async ({
  email,
  purpose,
  role = 'STUDENT',
  otp,
}) => {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    const err = new Error('Please provide a valid email address.');
    err.statusCode = 400;
    throw err;
  }

  const cleanOtp = String(otp || '').trim();
  if (!cleanOtp || !/^\d{6}$/.test(cleanOtp)) {
    const err = new Error('Please enter a valid 6-digit email verification code.');
    err.statusCode = 400;
    throw err;
  }

  const targetPurpose = normalizeEmailPurpose(purpose);
  const targetRole = normalizeEmailRole(role);

  if (env.auth.allowDevTestOtp && env.auth.devTestOtp && cleanOtp === env.auth.devTestOtp) {
    await EmailOtpSession.deleteOne({
      normalizedEmail,
      purpose: targetPurpose,
      role: targetRole,
    }).catch(() => {});
    return { verified: true, method: 'dev_test_otp', normalizedEmail };
  }

  const session = await EmailOtpSession.findOne({
    normalizedEmail,
    purpose: targetPurpose,
    role: targetRole,
  });

  if (!session) {
    const err = new Error('Verification code not found or expired. Please request a new OTP.');
    err.statusCode = 401;
    throw err;
  }

  if (session.expiresAt <= new Date()) {
    await EmailOtpSession.deleteOne({ _id: session._id }).catch(() => {});
    const err = new Error('Verification code has expired. Please request a new code.');
    err.statusCode = 401;
    throw err;
  }

  if (session.attempts >= env.auth.otpMaxAttempts) {
    await EmailOtpSession.deleteOne({ _id: session._id }).catch(() => {});
    const err = new Error('Too many failed verification attempts. Please request a new OTP.');
    err.statusCode = 429;
    throw err;
  }

  const expectedHash = hashEmailOtp({
    normalizedEmail,
    purpose: targetPurpose,
    role: targetRole,
    otp: cleanOtp,
    salt: session.salt,
  });

  if (!safeHexEqual(expectedHash, session.otpHash)) {
    const nextAttempts = session.attempts + 1;
    if (nextAttempts >= env.auth.otpMaxAttempts) {
      await EmailOtpSession.deleteOne({ _id: session._id }).catch(() => {});
      const err = new Error('Too many failed verification attempts. Please request a new OTP.');
      err.statusCode = 429;
      throw err;
    }
    session.attempts = nextAttempts;
    await session.save();
    const remaining = env.auth.otpMaxAttempts - nextAttempts;
    const err = new Error(`Invalid verification code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`);
    err.statusCode = 401;
    throw err;
  }

  await EmailOtpSession.deleteOne({ _id: session._id }).catch(() => {});
  return { verified: true, method: 'email_otp_session', normalizedEmail };
};

module.exports = {
  createAndDispatchOtp,
  verifyOtpChallenge,
  issueAndSendEmailOtp,
  verifyEmailOtpChallenge,
};
