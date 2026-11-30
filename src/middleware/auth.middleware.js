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

const AUTH_CACHE_TTL_MS = 15 * 1000;
const AUTH_CACHE_MAX_SIZE = 2000;
const authAccountCache = new Map();

const clearAuthCache = (userId) => {
  if (!userId) {
    authAccountCache.clear();
    return;
  }
  const prefix = `${userId}:`;
  for (const key of authAccountCache.keys()) {
    if (key.startsWith(prefix)) {
      authAccountCache.delete(key);
    }
  }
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
    const cacheKey = `${decoded.userId}:${(decoded.role || '').toUpperCase()}`;
    const now = Date.now();
    const cached = authAccountCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.result;
    }

    const accountInfo = await findAccountById(decoded.userId, {
      includeDevAdmin: false,
      roleHint: decoded.role,
      lean: true,
    });
    if (!accountInfo || !accountInfo.account) {
      return { errorStatus: statusCodes.UNAUTHORIZED, errorMessage: 'Account no longer exists. Please log in again.' };
    }

    const activeCheck = isAccountActive(accountInfo.account);
    if (!activeCheck.active) {
      authAccountCache.delete(cacheKey);
      return { errorStatus: statusCodes.FORBIDDEN, errorMessage: activeCheck.reason };
    }

    const result = {
      user: {
        ...decoded,
        userId: accountInfo.account._id.toString(),
        role: (accountInfo.account.role || accountInfo.type || decoded.role || '').toUpperCase(),
        name: accountInfo.account.name || decoded.name || '',
        avatarUrl: accountInfo.account.avatarUrl || accountInfo.account.avatar || '',
        email: accountInfo.account.email || '',
      },
    };
    if (authAccountCache.size >= AUTH_CACHE_MAX_SIZE) {
      authAccountCache.delete(authAccountCache.keys().next().value);
    }
    authAccountCache.set(cacheKey, { result, expiresAt: now + AUTH_CACHE_TTL_MS });
    return result;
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

module.exports = { authenticate, optionalAuthenticate, clearAuthCache };
