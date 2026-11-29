const crypto = require('crypto');
const mongoose = require('mongoose');
const env = require('../config/env');
const jwtHelper = require('../utils/jwtHelper');
const { findAccountById, isAccountActive } = require('../utils/userLocator');
const { errorResponse } = require('../utils/response');
const statusCodes = require('../constants/statusCodes');
const { ROLES } = require('../constants/roles');

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

const isLoopbackRequest = (req) => {
  const candidates = [req.ip, req.socket?.remoteAddress, req.connection?.remoteAddress]
    .filter(Boolean)
    .map((addr) => String(addr).trim());
  return candidates.some((addr) => LOOPBACK_ADDRESSES.has(addr));
};

const timingSafeStringEqual = (a, b) => {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

const resolveRequestAuth = async (req) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    const headerApiKey = req.headers['x-admin-key'];
    if (env.auth.adminApiKey && headerApiKey && timingSafeStringEqual(headerApiKey, env.auth.adminApiKey)) {
      return { user: { userId: 'dev_admin_id', role: ROLES.ADMIN, name: 'Academy Admin', isApiAdmin: true } };
    }

    if (
      env.auth.allowDevAdminBypass &&
      req.headers['x-admin-dev'] === 'true' &&
      (isLoopbackRequest(req) || process.env.ALLOW_DEV_ADMIN_BYPASS === 'true')
    ) {
      return { user: { userId: 'dev_admin_id', role: ROLES.ADMIN, name: 'Academy Admin', isDevAdmin: true } };
    }

    return { errorStatus: statusCodes.UNAUTHORIZED, errorMessage: 'Authentication required. Bearer token missing.' };
  }

  const token = authHeader.split(' ')[1]?.trim();
  if (!token) {
    return { errorStatus: statusCodes.UNAUTHORIZED, errorMessage: 'Authentication required. Bearer token missing.' };
  }

  let decoded;
  try {
    decoded = jwtHelper.verifyAccessToken(token);
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return { errorStatus: statusCodes.UNAUTHORIZED, errorMessage: 'Token expired. Please refresh your session.' };
    }
    return { errorStatus: statusCodes.UNAUTHORIZED, errorMessage: 'Invalid authentication token.' };
  }

  if (!decoded || !decoded.userId) {
    return { errorStatus: statusCodes.UNAUTHORIZED, errorMessage: 'Invalid authentication token payload.' };
  }

  if (mongoose.connection.readyState === 1 && decoded.userId !== 'dev_admin_id') {
    const accountInfo = await findAccountById(decoded.userId, { includeDevAdmin: false });
    if (!accountInfo || !accountInfo.account) {
      return { errorStatus: statusCodes.UNAUTHORIZED, errorMessage: 'Account no longer exists. Please log in again.' };
    }

    const activeCheck = isAccountActive(accountInfo.account);
    if (!activeCheck.active) {
      return { errorStatus: statusCodes.FORBIDDEN, errorMessage: activeCheck.reason };
    }

    return {
      user: {
        ...decoded,
        userId: accountInfo.account._id.toString(),
        role: (accountInfo.account.role || accountInfo.type || decoded.role || '').toUpperCase(),
        name: accountInfo.account.name || decoded.name || '',
        avatarUrl: accountInfo.account.avatarUrl || accountInfo.account.avatar || '',
        email: accountInfo.account.email || '',
      },
    };
  }

  if (decoded.userId === 'dev_admin_id' && env.isProduction) {
    return { errorStatus: statusCodes.UNAUTHORIZED, errorMessage: 'Invalid authentication token.' };
  }

  return { user: decoded };
};

const authenticate = async (req, res, next) => {
  try {
    const resolved = await resolveRequestAuth(req);
    if (resolved.errorStatus) {
      return errorResponse(res, resolved.errorMessage, resolved.errorStatus);
    }
    req.user = resolved.user;
    return next();
  } catch (err) {
    return next(err);
  }
};

/**
 * Populates req.user when valid credentials are present, without blocking anonymous callers.
 */
const optionalAuthenticate = async (req, res, next) => {
  try {
    const resolved = await resolveRequestAuth(req);
    if (resolved.user) {
      req.user = resolved.user;
    }
  } catch (_) {}
  return next();
};

module.exports = { authenticate, optionalAuthenticate };
