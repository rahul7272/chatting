const rateLimit = require('express-rate-limit');
const jwtHelper = require('../utils/jwtHelper');

/**
 * Derive a per-user bucket key when the request carries a valid signed Bearer JWT,
 * falling back to client IP for unauthenticated/invalid tokens.
 * Prevents legitimate mobile users behind shared school/coaching Wi-Fi NAT from
 * tripping a single shared IP quota.
 */
const resolveRateLimitKey = (req) => {
  const authHeader = req.headers?.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) {
      try {
        const decoded = jwtHelper.verifyAccessToken(token);
        if (decoded && decoded.userId) {
          return `user:${decoded.userId}`;
        }
      } catch (_) {
        // Expired/invalid tokens fall back to IP bucket
      }
    }
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
};

/**
 * VikasBuilds State 29: Too Many Requests (Rate Limiting) Middleware
 * Standardized rate limiting using express-rate-limit, emitting HTTP 429
 * with Retry-After header and structured JSON body.
 */
const createLimiter = (options = {}) => {
  return rateLimit({
    windowMs: options.windowMs || 60 * 1000, // 1 minute default
    max: options.max || 60, // Limit per bucket per window
    standardHeaders: true, // Return rate limit info in `RateLimit-*` headers
    legacyHeaders: true, // Return `X-RateLimit-*` headers
    validate: {
      xForwardedForHeader: false,
      ...(options.validate || {}),
    },
    handler: (req, res) => {
      const retryAfter = Math.ceil((options.windowMs || 60000) / 1000);
      res.setHeader('Retry-After', retryAfter);
      return res.status(429).json({
        success: false,
        code: 'TOO_MANY_REQUESTS',
        message: options.message || 'Too many requests. Please wait before retrying.',
        retryAfter,
      });
    },
    ...options,
  });
};

// 1. Strict rate limiter for Authentication & OTP routes (5 requests per minute per IP)
const authLimiter = createLimiter({
  windowMs: 60 * 1000,
  max: 5,
  message: 'Too many authentication attempts. Please wait 60 seconds before trying again.',
});

// 2. Message sending rate limiter (45 messages per minute per authenticated user)
const messageLimiter = createLimiter({
  windowMs: 60 * 1000,
  max: 45,
  keyGenerator: resolveRateLimitKey,
  message: 'Message sending rate limit exceeded. Please wait a moment before sending more messages.',
});

// 3. General API limiter (300 requests per minute, keyed per authenticated user or fallback IP)
const apiLimiter = createLimiter({
  windowMs: 60 * 1000,
  max: 300,
  keyGenerator: resolveRateLimitKey,
  message: 'API rate limit exceeded. Please slow down your requests.',
});

module.exports = {
  createLimiter,
  authLimiter,
  messageLimiter,
  apiLimiter,
  resolveRateLimitKey,
};
