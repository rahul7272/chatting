const express = require('express');
const router = express.Router();
const adminController = require('../controllers/admin.controller');
const firebaseConfigController = require('../controllers/firebaseConfig.controller');
const smtpConfigController = require('../controllers/smtpConfig.controller');
const { authenticate } = require('../middleware/auth.middleware');
const { authorize } = require('../middleware/role.middleware');
const { ROLES } = require('../constants/roles');

router.get('/dashboard-stats', authenticate, authorize([ROLES.ADMIN, ROLES.MANAGER]), adminController.getDashboardStats);
router.get('/audit-logs', authenticate, authorize([ROLES.ADMIN]), adminController.getAuditLogs);
router.get('/firebase-config', authenticate, authorize([ROLES.ADMIN, ROLES.MANAGER]), firebaseConfigController.getAdminFirebaseConfig);
router.put('/firebase-config', authenticate, authorize([ROLES.ADMIN, ROLES.MANAGER]), firebaseConfigController.updateAdminFirebaseConfig);

router.get('/smtp-config', authenticate, authorize([ROLES.ADMIN, ROLES.MANAGER]), smtpConfigController.getAdminSmtpConfig);
router.put('/smtp-config', authenticate, authorize([ROLES.ADMIN, ROLES.MANAGER]), smtpConfigController.updateAdminSmtpConfig);
router.delete('/smtp-config', authenticate, authorize([ROLES.ADMIN]), smtpConfigController.resetAdminSmtpConfig);
router.post('/smtp-config/test', authenticate, authorize([ROLES.ADMIN, ROLES.MANAGER]), smtpConfigController.sendTestSmtpEmail);

module.exports = router;
