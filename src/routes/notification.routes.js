const express = require('express');
const router = express.Router();
const notificationController = require('../controllers/notification.controller');
const { authenticate, optionalAuthenticate } = require('../middleware/auth.middleware');

// Send announcements and notifications
router.post('/send', authenticate, notificationController.sendNotification);

// Admin listing
router.get('/', authenticate, notificationController.getNotifications);

// Batches & Audience Directory (Students, Teachers, Batches with counts) for composer
router.get('/batches', authenticate, notificationController.getBatchesForNotifications);
router.get('/audience-directory', authenticate, notificationController.getAudienceDirectory);

// Seed realistic dummy notices
router.post('/seed-dummy', authenticate, notificationController.seedDummyNotifications);

// Class alerts automated, ON/OFF controls, upcoming schedule, template editing & test triggers
router.get('/settings', authenticate, notificationController.getNotificationSettings);
router.put('/settings', authenticate, notificationController.updateNotificationSettings);
router.get('/upcoming', authenticate, notificationController.getUpcomingNotifications);
router.get('/check-slot', notificationController.checkAlertSlotStatus);
router.post('/trigger-class-alerts', authenticate, notificationController.triggerClassAlerts);
router.post('/test-alert/:groupId', authenticate, notificationController.triggerTestAlert);
router.put('/batch-alerts/:groupId', authenticate, notificationController.updateBatchAlertTemplates);
router.patch('/batch-alerts/:groupId/toggle', authenticate, notificationController.toggleBatchAlerts);

// User-specific notifications (Students / Teachers)
router.get('/my', authenticate, notificationController.getMyNotifications);
router.post('/:id/read', authenticate, notificationController.markAsRead);
router.post('/device-token', optionalAuthenticate, notificationController.registerDeviceToken);
router.post('/send-single', authenticate, notificationController.sendSinglePush);

// Management
router.delete('/bulk-delete', authenticate, notificationController.bulkDeleteNotifications);
router.delete('/:id', authenticate, notificationController.deleteNotification);

module.exports = router;
