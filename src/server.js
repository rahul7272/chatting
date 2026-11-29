const http = require('http');
const app = require('./app');
const env = require('./config/env');
const connectDB = require('./config/db');
const { initFirebase } = require('./config/firebase');
const { initSocket } = require('./config/socket');
const { setupSockets } = require('./sockets/socketHandler');

const server = http.createServer(app);

// Initialize Socket.IO
const io = initSocket(server);
setupSockets(io);

// Start server after attempting DB connection
const startServer = async () => {
  initFirebase();
  await connectDB();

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
  setInterval(() => {
    chatService.dispatchDueScheduledMessages().catch((err) => {
      // Background catch
    });
  }, 15 * 1000); // Check every 15 seconds for timely delivery
};

startServer();

module.exports = { server, app };
