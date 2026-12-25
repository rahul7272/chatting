const express = require('express');
const router = express.Router();
const notificationController = require('../controllers/notification.controller');
const { authenticate } = require('../middleware/auth.middleware');
const { authorize } = require('../middleware/role.middleware');
const { ROLES } = require('../constants/roles');

const adminOnly = authorize([ROLES.ADMIN, ROLES.MANAGER]);

// Send announcements and notifications
router.post('/send', authenticate, adminOnly, notificationController.sendNotification);

// Admin listing
router.get('/', authenticate, adminOnly, notificationController.getNotifications);

// Batches & Audience Directory (Students, Teachers, Batches with counts) for composer
router.get('/batches', authenticate, adminOnly, notificationController.getBatchesForNotifications);
router.get('/audience-directory', authenticate, adminOnly, notificationController.getAudienceDirectory);

// Seed realistic dummy notices
router.post('/seed-dummy', authenticate, adminOnly, notificationController.seedDummyNotifications);

// Class alerts automated, ON/OFF controls, upcoming schedule, template editing & test triggers
router.get('/settings', authenticate, notificationController.getNotificationSettings);
router.put('/settings', authenticate, adminOnly, notificationController.updateNotificationSettings);
router.get('/upcoming', authenticate, adminOnly, notificationController.getUpcomingNotifications);
router.get('/check-slot', notificationController.checkAlertSlotStatus);
router.post('/trigger-class-alerts', authenticate, adminOnly, notificationController.triggerClassAlerts);
router.post('/test-alert/:groupId', authenticate, adminOnly, notificationController.triggerTestAlert);
router.put('/batch-alerts/:groupId', authenticate, adminOnly, notificationController.updateBatchAlertTemplates);
router.patch('/batch-alerts/:groupId/toggle', authenticate, adminOnly, notificationController.toggleBatchAlerts);

// User-specific notifications (Students / Teachers)
router.get('/my', authenticate, notificationController.getMyNotifications);
router.post('/:id/read', authenticate, notificationController.markAsRead);
router.post('/device-token', authenticate, notificationController.registerDeviceToken);
router.post('/send-single', authenticate, adminOnly, notificationController.sendSinglePush);

// Management
router.delete('/bulk-delete', authenticate, adminOnly, notificationController.bulkDeleteNotifications);
router.delete('/:id', authenticate, adminOnly, notificationController.deleteNotification);

module.exports = router;
