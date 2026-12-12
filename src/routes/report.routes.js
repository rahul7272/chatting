const express = require('express');
const router = express.Router();
const reportController = require('../controllers/report.controller');
const { authenticate } = require('../middleware/auth.middleware');
const { authorize } = require('../middleware/role.middleware');
const { ROLES } = require('../constants/roles');

router.use(authenticate);
router.use(authorize([ROLES.ADMIN, ROLES.MANAGER]));

// Weekly / Monthly / Custom Teacher Performance Reports
router.get('/teachers', reportController.getTeacherReports);

// Session Audit / Incident Logging (Cancelled, Rescheduled, Late Join, Early End, Notes, Other Issues)
router.post('/session-logs', reportController.saveSessionLog);
router.delete('/session-logs/:id', reportController.deleteSessionLog);

module.exports = router;
