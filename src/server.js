const http = require('http');
const app = require('./app');
const env = require('./config/env');
const connectDB = require('./config/db');
const mongoose = require('mongoose');
const { loadFirebaseConfigFromDb, initFirebase } = require('./config/firebase');
const { initSocket } = require('./config/socket');
const { setupSockets } = require('./sockets/socketHandler');
const { sanitizeNegativeCreditsInDatabase } = require('./utils/creditHelpers');

const server = http.createServer(app);

// Initialize Socket.IO
const io = initSocket(server);
setupSockets(io);

// Auto-load Firebase config from MongoDB whenever database establishes connection
mongoose.connection.on('connected', () => {
  loadFirebaseConfigFromDb({ seedIfEmpty: true }).catch((err) => {
    console.warn('[Firebase DB Sync Warning]:', err.message);
  });
});

// Start server after connecting MongoDB and loading DB-stored Firebase config
const startServer = async () => {
  await connectDB();
  try {
    if (mongoose.connection?.db) {
      const creditCleanup = await sanitizeNegativeCreditsInDatabase(mongoose.connection.db);
      const totalFixed =
        creditCleanup.studentsFixed +
        creditCleanup.usersFixed +
        creditCleanup.creditsFixed +
        creditCleanup.renewalsFixed;
      if (totalFixed > 0) {
        console.log('[Credits Sanitizer] Normalized legacy negative balances to 0:', creditCleanup);
      }
    }
  } catch (creditErr) {
    console.warn('[Credits Sanitizer Warning]:', creditErr.message);
  }
  try {
    await loadFirebaseConfigFromDb({ seedIfEmpty: true });
  } catch (fbErr) {
    console.warn('[Firebase Startup Load Warning]:', fbErr.message);
    initFirebase();
  }

  server.listen(env.port, () => {
    console.log(`====================================================`);
    console.log(`🚀 Academy Server running on http://localhost:${env.port}`);
    console.log(`📡 Socket.IO gateway active on port ${env.port}`);
    console.log(`🌍 Environment: ${env.nodeEnv}`);
    console.log(`====================================================`);
  });

  // Automated Background Dispatcher for T-15m & Class-Start (T-0m) Call Alerts
  const notificationController = require('./controllers/notification.controller');
  let isClassAlertScanRunning = false;
  setInterval(() => {
    if (mongoose.connection.readyState !== 1) return;
    if (isClassAlertScanRunning) return;
    isClassAlertScanRunning = true;
    notificationController
      .triggerClassAlerts(null, null, null)
      .catch(() => {
        // Background catch
      })
      .finally(() => {
        isClassAlertScanRunning = false;
      });
  }, 60 * 1000); // Check every 60 seconds (deduped atomically via AlertDispatchLog)

  // Automated Background Dispatcher for Scheduled Chat Messages
  const chatService = require('./services/chat.service');
  let isScheduledDispatchRunning = false;
  setInterval(() => {
    if (mongoose.connection.readyState !== 1) return;
    if (isScheduledDispatchRunning) return;
    isScheduledDispatchRunning = true;
    chatService
      .dispatchDueScheduledMessages()
      .catch(() => {
        // Background catch
      })
      .finally(() => {
        isScheduledDispatchRunning = false;
      });
  }, 15 * 1000); // Check every 15 seconds for timely delivery
};

startServer();

module.exports = { server, app };
