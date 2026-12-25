require('dotenv').config();

const nodeEnv = (process.env.NODE_ENV || 'development').trim();
const isProduction = nodeEnv === 'production';

const INSECURE_PLACEHOLDER_SECRETS = new Set([
  'fallback_secret_key_123',
  'fallback_refresh_key_123',
  'super_secret_jwt_access_key_change_in_production_123456!',
  'super_secret_jwt_refresh_key_change_in_production_abcdef!',
]);

const resolveJwtSecret = (envValue, devFallback, varName) => {
  const value = (envValue || '').trim();
  const isMissingOrWeak = !value || value.length < 16 || INSECURE_PLACEHOLDER_SECRETS.has(value);

  if (isProduction && isMissingOrWeak) {
    throw new Error(
      `[Security] ${varName} must be configured with a strong secret (min 16 chars, non-placeholder) when NODE_ENV=production.`
    );
  }

  if (!value) {
    return devFallback;
  }

  return value;
};

module.exports = {
  port: process.env.PORT || 5000,
  nodeEnv,
  isProduction,
  mongoUri: process.env.MONGO_URI || 'mongodb://localhost:27017/academy_db',
  jwt: {
    secret: resolveJwtSecret(process.env.JWT_SECRET, 'dev_local_access_secret_key_change_me', 'JWT_SECRET'),
    expiresIn: (process.env.JWT_EXPIRES_IN || '15m').trim(),
    refreshSecret: resolveJwtSecret(
      process.env.JWT_REFRESH_SECRET,
      'dev_local_refresh_secret_key_change_me',
      'JWT_REFRESH_SECRET'
    ),
    refreshExpiresIn: (process.env.JWT_REFRESH_EXPIRES_IN || '30d').trim(),
  },
  auth: {
    // Only allow localhost admin-dev header bypass in non-production environments
    allowDevAdminBypass: !isProduction && process.env.ALLOW_DEV_ADMIN_BYPASS !== 'false',
    adminApiKey: (process.env.ADMIN_API_KEY || '').trim(),
    // Fixed test OTP is disabled unless explicitly enabled outside production
    allowDevTestOtp: !isProduction && process.env.ALLOW_DEV_TEST_OTP === 'true',
    devTestOtp: (process.env.DEV_TEST_OTP || '').trim(),
    allowDevConsoleEmailOtp: !isProduction && process.env.ALLOW_DEV_CONSOLE_EMAIL_OTP === 'true',
    allowStudentSelfSignup: process.env.ALLOW_STUDENT_SELF_SIGNUP !== 'false',
    requireGoogleIdToken: isProduction || process.env.REQUIRE_GOOGLE_ID_TOKEN === 'true',
    smsWebhookUrl: (process.env.SMS_WEBHOOK_URL || '').trim(),
    smsWebhookToken: (process.env.SMS_WEBHOOK_TOKEN || '').trim(),
    otpTtlSeconds: Number(process.env.OTP_TTL_SECONDS) || 300,
    otpResendCooldownSeconds: Number(process.env.OTP_RESEND_COOLDOWN_SECONDS) || 30,
    otpMaxAttempts: Number(process.env.OTP_MAX_ATTEMPTS) || 5,
  },
  smtp: {
    host: (process.env.SMTP_HOST || '').trim(),
    port: Number(process.env.SMTP_PORT) || 587,
    secure: process.env.SMTP_SECURE === 'true',
    username: (process.env.SMTP_USER || process.env.SMTP_USERNAME || '').trim(),
    password: (process.env.SMTP_PASS || process.env.SMTP_PASSWORD || '').trim(),
    fromName: (process.env.SMTP_FROM_NAME || 'Sapta Swar Academy').trim(),
    fromEmail: (process.env.SMTP_FROM_EMAIL || process.env.SMTP_USER || '').trim(),
    replyTo: (process.env.SMTP_REPLY_TO || '').trim(),
    encryptionKey: (process.env.SMTP_ENCRYPTION_KEY || '').trim(),
  },
  cors: {
    clientUrl: process.env.CLIENT_URL || 'http://localhost:5173',
    adminUrl: process.env.ADMIN_URL || 'http://localhost:5173',
  },
};
