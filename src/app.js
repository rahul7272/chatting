const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const routes = require('./routes');
const publicRoutes = require('./routes/public.routes');
const errorHandler = require('./middleware/error.middleware');
const { idempotency } = require('./middleware/idempotency.middleware');
const maintenanceMiddleware = require('./middleware/maintenance.middleware');
const { apiLimiter } = require('./middleware/rate_limit.middleware');
const connectDB = require('./config/db');

const app = express();

// Trust reverse proxy (Nginx, Cloudflare, etc.) to accurately determine client IP and prevent ERR_ERL_UNEXPECTED_X_FORWARDED_FOR
app.set('trust proxy', 1);

// Ensure uploads directory and subdirectories exist
const uploadsDir = path.join(__dirname, '../uploads');
const uploadSubdirs = ['documents', 'images', 'audio', 'videos'];
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}
uploadSubdirs.forEach((sub) => {
  const p = path.join(uploadsDir, sub);
  if (!fs.existsSync(p)) {
    fs.mkdirSync(p, { recursive: true });
  }
});

// Security and utility middleware
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Serve static uploads (covers /uploads/audio/..., /uploads/images/..., /uploads/documents/...)
app.use(
  '/uploads',
  express.static(uploadsDir, {
    setHeaders: (res, filePath) => {
      const lower = filePath.toLowerCase();
      if (lower.endsWith('.pdf')) {
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'inline');
      }
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Type');
    },
  })
);

// Fallback resolver: if legacy requests omit the subfolder, search asynchronously across subfolders
app.use('/uploads/:fileName', async (req, res, next) => {
  const fileName = path.basename(String(req.params.fileName || ''));
  if (!fileName || fileName === '.' || fileName === '..') {
    return next();
  }
  for (const dir of uploadSubdirs) {
    const candidate = path.join(uploadsDir, dir, fileName);
    try {
      await fs.promises.access(candidate, fs.constants.R_OK);
      if (candidate.toLowerCase().endsWith('.pdf')) {
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'inline');
      }
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Type');
      return res.sendFile(candidate);
    } catch (_) {
      // Try next subfolder
    }
  }
  next();
});
if (process.env.NODE_ENV !== 'production') {
  app.use(morgan('dev'));
}

// Health check endpoint with DB state
app.get('/health', (req, res) => {
  const states = ['disconnected', 'connected', 'connecting', 'disconnecting'];
  const dbState = states[mongoose.connection.readyState] || 'unknown';
  const isHealthy = mongoose.connection.readyState === 1;

  res.status(isHealthy ? 200 : 503).json({
    status: isHealthy ? 'OK' : 'DEGRADED',
    database: {
      status: dbState,
      readyState: mongoose.connection.readyState,
    },
    uptime: process.uptime(),
    timestamp: new Date(),
    service: 'Academy Learning & Communication Backend',
  });
});

// Scheduled Maintenance mode check (VikasBuilds State 23)
app.use(maintenanceMiddleware);

// Fast-fail middleware: if DB is disconnected, immediately attempt reconnect and notify client
app.use('/api/v1', (req, res, next) => {
  if (
    req.method === 'GET' &&
    (req.path === '/health' ||
      req.path === '/app/version' ||
      req.path.startsWith('/public/'))
  ) {
    return next();
  }
  if (mongoose.connection.readyState === 0) {
    connectDB(); // Ensure reconnection is actively triggered
    return res.status(503).json({
      success: false,
      message: 'Database connection is temporarily unavailable. Reconnecting, please try again in a few seconds.',
      retryAfter: 5,
    });
  }
  next();
});

// Idempotency protection for mutating endpoints (VikasBuilds State 3)
app.use('/api/v1', idempotency());

// API Rate Limiting (VikasBuilds State 29)
app.use('/api/v1', apiLimiter);

// API Routes
app.use('/api/v1', routes);

// Public Legal & Play Store Account Deletion Pages (/privacy-policy, /terms, /support, /delete-account)
app.use('/', publicRoutes);

// Global Error Handler
app.use(errorHandler);

module.exports = app;
