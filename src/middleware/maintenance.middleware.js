/**
 * VikasBuilds State 23: Maintenance State Middleware
 * Intercepts requests when MAINTENANCE_MODE=true and responds with HTTP 503
 * and structured return window information.
 */
const maintenanceMiddleware = (req, res, next) => {
  // Allow healthcheck, status, and Play Store legal/account-deletion bypass endpoints
  const p = req.path || '';
  if (
    p === '/api/v1/health' ||
    p === '/health' ||
    p === '/privacy-policy' ||
    p === '/terms' ||
    p === '/support' ||
    p === '/delete-account' ||
    p === '/delete-account.js' ||
    p.startsWith('/api/v1/public/')
  ) {
    return next();
  }

  if (process.env.MAINTENANCE_MODE === 'true') {
    return res.status(503).json({
      success: false,
      code: 'MAINTENANCE_MODE',
      message: 'Academy servers are currently undergoing scheduled maintenance.',
      estimatedReturn: process.env.MAINTENANCE_ESTIMATED_RETURN || 'Today at 02:00 AM IST',
      supportContact: 'saptaswarofficial@gmail.com',
      retryable: true,
    });
  }

  next();
};

module.exports = maintenanceMiddleware;
