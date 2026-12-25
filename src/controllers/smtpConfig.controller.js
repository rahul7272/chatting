const mongoose = require('mongoose');
const SmtpConfig = require('../models/SmtpConfig');
const env = require('../config/env');
const { encryptSecret, decryptSecret } = require('../utils/secretCrypto');
const { writeAuditLog } = require('../utils/auditLogger');
const { successResponse, errorResponse } = require('../utils/response');
const statusCodes = require('../constants/statusCodes');
const {
  invalidateTransporterCache,
  sendTestEmail,
} = require('../services/email.service');

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function buildEnvFallbackMeta() {
  const hasEnvSmtp = Boolean(
    env.smtp?.host && env.smtp?.username && env.smtp?.password
  );
  return {
    configured: hasEnvSmtp,
    host: env.smtp?.host || '',
    port: Number(env.smtp?.port) || 587,
    secure: Boolean(env.smtp?.secure),
    username: env.smtp?.username || '',
    fromName: env.smtp?.fromName || 'Sapta Swar Academy',
    fromEmail: env.smtp?.fromEmail || env.smtp?.username || '',
    replyTo: env.smtp?.replyTo || '',
  };
}

function buildStatusSummary(dbDoc) {
  const envMeta = buildEnvFallbackMeta();
  const safeDb = SmtpConfig.toSafeAdminJson(dbDoc);
  const dbUsable = Boolean(
    dbDoc &&
      safeDb.enabled &&
      safeDb.host &&
      safeDb.port > 0 &&
      safeDb.username &&
      safeDb.hasPassword
  );

  let source = 'unconfigured';
  if (dbDoc && dbDoc.enabled === false) {
    source = 'disabled';
  } else if (dbUsable) {
    source = 'database';
  } else if (envMeta.configured) {
    source = 'environment';
  }

  return {
    configured: source === 'database' || source === 'environment',
    source,
    config: safeDb,
    envFallback: envMeta,
  };
}

/**
 * GET /api/v1/admin/smtp-config
 */
const getAdminSmtpConfig = async (req, res, next) => {
  try {
    let doc = null;
    if (mongoose.connection.readyState === 1) {
      doc = await SmtpConfig.getSingleton();
    }
    return successResponse(
      res,
      buildStatusSummary(doc),
      'SMTP configuration retrieved successfully'
    );
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/v1/admin/smtp-config
 */
const updateAdminSmtpConfig = async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return errorResponse(
        res,
        'MongoDB is currently disconnected. Cannot persist SMTP settings.',
        statusCodes.SERVICE_UNAVAILABLE
      );
    }

    const existing = await SmtpConfig.getSingleton();
    const {
      enabled = true,
      host = '',
      port = 587,
      secure,
      username = '',
      password = '',
      fromName = 'Sapta Swar Academy',
      fromEmail = '',
      replyTo = '',
      otpSubjectPrefix = 'Sapta Swar Academy',
    } = req.body || {};

    const cleanHost = String(host).trim();
    const cleanPort = Number(port);
    const cleanUser = String(username).trim();
    const cleanFromEmail = String(fromEmail || cleanUser).trim().toLowerCase();
    const cleanReplyTo = String(replyTo || '').trim().toLowerCase();
    const cleanPassword = String(password || '');
    const isEnabled = Boolean(enabled);

    if (isEnabled) {
      if (!cleanHost) {
        return errorResponse(res, 'SMTP host is required when SMTP is enabled.', statusCodes.BAD_REQUEST);
      }
      if (!Number.isInteger(cleanPort) || cleanPort < 1 || cleanPort > 65535) {
        return errorResponse(res, 'SMTP port must be a valid number between 1 and 65535.', statusCodes.BAD_REQUEST);
      }
      if (!cleanUser) {
        return errorResponse(res, 'SMTP username is required.', statusCodes.BAD_REQUEST);
      }
      if (!cleanFromEmail || !EMAIL_REGEX.test(cleanFromEmail)) {
        return errorResponse(res, 'Please enter a valid From Email address.', statusCodes.BAD_REQUEST);
      }
      const hasExistingPassword = Boolean(
        existing?.passwordEncrypted && existing?.passwordIv && existing?.passwordTag
      );
      if (!cleanPassword && !hasExistingPassword) {
        return errorResponse(
          res,
          'SMTP password / App Password is required for initial setup.',
          statusCodes.BAD_REQUEST
        );
      }
    }

    if (cleanReplyTo && !EMAIL_REGEX.test(cleanReplyTo)) {
      return errorResponse(res, 'Reply-To must be a valid email address.', statusCodes.BAD_REQUEST);
    }

    let passwordFields = {
      passwordEncrypted: existing?.passwordEncrypted || '',
      passwordIv: existing?.passwordIv || '',
      passwordTag: existing?.passwordTag || '',
    };

    if (cleanPassword) {
      const sealed = encryptSecret(cleanPassword);
      passwordFields = {
        passwordEncrypted: sealed.encrypted,
        passwordIv: sealed.iv,
        passwordTag: sealed.tag,
      };
    }

    const resolvedSecure =
      typeof secure === 'boolean' ? secure : cleanPort === 465;

    const updated = await SmtpConfig.findOneAndUpdate(
      { configKey: 'default' },
      {
        $set: {
          enabled: isEnabled,
          host: cleanHost,
          port: Number.isFinite(cleanPort) && cleanPort > 0 ? cleanPort : 587,
          secure: resolvedSecure,
          username: cleanUser,
          ...passwordFields,
          fromName: String(fromName || 'Sapta Swar Academy').trim(),
          fromEmail: cleanFromEmail,
          replyTo: cleanReplyTo,
          otpSubjectPrefix: String(otpSubjectPrefix || fromName || 'Sapta Swar Academy').trim(),
          updatedBy: String(req.user?.userId || req.user?._id || ''),
          updatedByName: String(req.user?.name || 'Admin Console').trim(),
        },
      },
      { new: true, upsert: true }
    ).lean();

    invalidateTransporterCache();

    await writeAuditLog({
      req,
      action: 'SMTP_CONFIG_UPDATED',
      entity: 'SmtpConfig',
      entityId: updated._id,
      oldValue: existing
        ? {
            enabled: existing.enabled,
            host: existing.host,
            port: existing.port,
            username: existing.username,
            fromEmail: existing.fromEmail,
          }
        : null,
      newValue: {
        enabled: updated.enabled,
        host: updated.host,
        port: updated.port,
        username: updated.username,
        fromEmail: updated.fromEmail,
        passwordUpdated: Boolean(cleanPassword),
      },
    });

    return successResponse(
      res,
      buildStatusSummary(updated),
      'SMTP configuration saved successfully'
    );
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/v1/admin/smtp-config
 */
const resetAdminSmtpConfig = async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return errorResponse(
        res,
        'MongoDB is currently disconnected.',
        statusCodes.SERVICE_UNAVAILABLE
      );
    }

    const existing = await SmtpConfig.findOneAndDelete({ configKey: 'default' }).lean();
    invalidateTransporterCache();

    if (existing) {
      await writeAuditLog({
        req,
        action: 'SMTP_CONFIG_RESET',
        entity: 'SmtpConfig',
        entityId: existing._id,
        oldValue: {
          host: existing.host,
          port: existing.port,
          username: existing.username,
          fromEmail: existing.fromEmail,
        },
        newValue: null,
      });
    }

    return successResponse(
      res,
      buildStatusSummary(null),
      'Database SMTP settings cleared'
    );
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/admin/smtp-config/test
 */
const sendTestSmtpEmail = async (req, res, next) => {
  try {
    const body = req.body || {};
    const toEmail = String(body.toEmail || '').trim().toLowerCase();
    if (!toEmail || !EMAIL_REGEX.test(toEmail)) {
      return errorResponse(
        res,
        'Please provide a valid recipient email address for the test email.',
        statusCodes.BAD_REQUEST
      );
    }

    const existing =
      mongoose.connection.readyState === 1 ? await SmtpConfig.getSingleton() : null;

    let overrideConfig = null;
    if (body.host || body.username || body.password || body.port) {
      const storedPass = existing
        ? decryptSecret({
            encrypted: existing.passwordEncrypted,
            iv: existing.passwordIv,
            tag: existing.passwordTag,
          })
        : env.smtp?.password || '';

      const effectivePass = String(body.password || '') || storedPass;
      const effectivePort = Number(body.port || existing?.port || 587);
      const effectiveHost = String(body.host ?? existing?.host ?? '').trim();
      const effectiveUser = String(body.username ?? existing?.username ?? '').trim();

      if (!effectiveHost || !effectiveUser || !effectivePass) {
        return errorResponse(
          res,
          'SMTP host, username, and password are required to send a test email.',
          statusCodes.BAD_REQUEST
        );
      }

      overrideConfig = {
        source: 'test_form',
        enabled: true,
        host: effectiveHost,
        port: effectivePort,
        secure:
          typeof body.secure === 'boolean' ? body.secure : effectivePort === 465,
        username: effectiveUser,
        password: effectivePass,
        fromName: String(
          body.fromName || existing?.fromName || 'Sapta Swar Academy'
        ).trim(),
        fromEmail: String(
          body.fromEmail || existing?.fromEmail || effectiveUser
        ).trim(),
        replyTo: String(body.replyTo ?? existing?.replyTo ?? '').trim(),
        otpSubjectPrefix: String(
          body.otpSubjectPrefix || existing?.otpSubjectPrefix || 'Sapta Swar Academy'
        ).trim(),
      };
    }

    try {
      const info = await sendTestEmail({
        toEmail,
        testByName: req.user?.name || 'Admin Console',
        overrideConfig,
      });

      let latestDoc = existing;
      if (mongoose.connection.readyState === 1 && existing) {
        latestDoc = await SmtpConfig.findOneAndUpdate(
          { configKey: 'default' },
          {
            $set: {
              lastTestedAt: new Date(),
              lastTestRecipient: toEmail,
              lastTestStatus: 'SUCCESS',
              lastTestError: '',
            },
          },
          { new: true }
        ).lean();
      }

      await writeAuditLog({
        req,
        action: 'SMTP_TEST_EMAIL',
        entity: 'SmtpConfig',
        entityId: existing?._id || 'SMTP_DEFAULT',
        newValue: { toEmail, status: 'SUCCESS', messageId: info.messageId || '' },
      });

      return successResponse(
        res,
        {
          delivered: true,
          messageId: info.messageId,
          toEmail,
          ...buildStatusSummary(latestDoc),
        },
        `Test email sent successfully to ${toEmail}`
      );
    } catch (sendErr) {
      if (mongoose.connection.readyState === 1 && existing) {
        await SmtpConfig.findOneAndUpdate(
          { configKey: 'default' },
          {
            $set: {
              lastTestedAt: new Date(),
              lastTestRecipient: toEmail,
              lastTestStatus: 'FAILED',
              lastTestError: String(sendErr.message || 'SMTP test failed').slice(0, 500),
            },
          }
        );
      }

      await writeAuditLog({
        req,
        action: 'SMTP_TEST_EMAIL',
        entity: 'SmtpConfig',
        entityId: existing?._id || 'SMTP_DEFAULT',
        newValue: {
          toEmail,
          status: 'FAILED',
          error: String(sendErr.message || '').slice(0, 300),
        },
      });

      return errorResponse(
        res,
        sendErr.message || 'Failed to deliver test email.',
        sendErr.statusCode || statusCodes.BAD_REQUEST
      );
    }
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getAdminSmtpConfig,
  updateAdminSmtpConfig,
  resetAdminSmtpConfig,
  sendTestSmtpEmail,
};
