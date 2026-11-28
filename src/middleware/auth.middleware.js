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

const authenticate = async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    // 1. Optional machine/admin API key if explicitly configured in environment
    const headerApiKey = req.headers['x-admin-key'];
    if (env.auth.adminApiKey && headerApiKey && timingSafeStringEqual(headerApiKey, env.auth.adminApiKey)) {
      req.user = { userId: 'dev_admin_id', role: ROLES.ADMIN, name: 'Academy Admin', isApiAdmin: true };
      return next();
    }

    // 2. Local development Web Admin Panel bridge ONLY (strictly forbidden in production & remote calls)
    if (
      env.auth.allowDevAdminBypass &&
      req.headers['x-admin-dev'] === 'true' &&
      (isLoopbackRequest(req) || process.env.ALLOW_DEV_ADMIN_BYPASS === 'true')
    ) {
      req.user = { userId: 'dev_admin_id', role: ROLES.ADMIN, name: 'Academy Admin', isDevAdmin: true };
      return next();
    }

    return errorResponse(res, 'Authentication required. Bearer token missing.', statusCodes.UNAUTHORIZED);
  }

  const token = authHeader.split(' ')[1]?.trim();
  if (!token) {
    return errorResponse(res, 'Authentication required. Bearer token missing.', statusCodes.UNAUTHORIZED);
  }

  let decoded;
  try {
    decoded = jwtHelper.verifyAccessToken(token);
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return errorResponse(res, 'Token expired. Please refresh your session.', statusCodes.UNAUTHORIZED);
    }
    return errorResponse(res, 'Invalid authentication token.', statusCodes.UNAUTHORIZED);
  }

  if (!decoded || !decoded.userId) {
    return errorResponse(res, 'Invalid authentication token payload.', statusCodes.UNAUTHORIZED);
  }

  // Enforce real-time account existence & active status when MongoDB is connected
  if (mongoose.connection.readyState === 1 && decoded.userId !== 'dev_admin_id') {
    try {
      const accountInfo = await findAccountById(decoded.userId, { includeDevAdmin: false });
      if (!accountInfo || !accountInfo.account) {
        return errorResponse(res, 'Account no longer exists. Please log in again.', statusCodes.UNAUTHORIZED);
      }

      const activeCheck = isAccountActive(accountInfo.account);
      if (!activeCheck.active) {
        return errorResponse(res, activeCheck.reason, statusCodes.FORBIDDEN);
      }

      req.user = {
        ...decoded,
        userId: accountInfo.account._id.toString(),
        role: (accountInfo.account.role || accountInfo.type || decoded.role || '').toUpperCase(),
        name: accountInfo.account.name || decoded.name || '',
        avatarUrl: accountInfo.account.avatarUrl || accountInfo.account.avatar || '',
        email: accountInfo.account.email || '',
      };
      return next();
    } catch (lookupErr) {
      return next(lookupErr);
    }
  }

  if (decoded.userId === 'dev_admin_id' && env.isProduction) {
    return errorResponse(res, 'Invalid authentication token.', statusCodes.UNAUTHORIZED);
  }

  req.user = decoded;
  return next();
};

module.exports = { authenticate };
