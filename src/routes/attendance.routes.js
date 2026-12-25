const express = require('express');
const router = express.Router();
const attendanceController = require('../controllers/attendance.controller');
const attendanceAnalyticsController = require('../controllers/attendanceAnalytics.controller');
const teacherAttendanceController = require('../controllers/teacherAttendance.controller');
const attendanceSettingsController = require('../controllers/attendanceSettings.controller');
const { authenticate } = require('../middleware/auth.middleware');
const { authorize } = require('../middleware/role.middleware');
const { idempotency } = require('../middleware/idempotency.middleware');
const { ROLES } = require('../constants/roles');

// =========================================================================
// 1. Attendance Dashboard, Monthly Summary & Configuration Settings
// =========================================================================
router.get(
  '/dashboard',
  authenticate,
  authorize([ROLES.ADMIN, ROLES.MANAGER]),
  attendanceAnalyticsController.getAttendanceDashboard
);

router.get(
  '/groups-overview',
  authenticate,
  authorize([ROLES.ADMIN, ROLES.MANAGER, ROLES.TEACHER]),
  attendanceAnalyticsController.getGroupAttendanceOverview
);

router.get(
  '/monthly-summary',
  authenticate,
  authorize([ROLES.ADMIN, ROLES.MANAGER]),
  attendanceAnalyticsController.getMonthlySummary
);

router.get(
  '/settings',
  authenticate,
  authorize([ROLES.ADMIN, ROLES.MANAGER, ROLES.TEACHER]),
  attendanceSettingsController.getSettings
);

router.put(
  '/settings',
  authenticate,
  authorize([ROLES.ADMIN, ROLES.MANAGER]),
  attendanceSettingsController.updateSettings
);

// =========================================================================
// 2. Student Attendance Module (Roster, Marking, Records, Reports)
// =========================================================================
router.get(
  '/students/roster',
  authenticate,
  authorize([ROLES.TEACHER, ROLES.ADMIN, ROLES.MANAGER]),
  attendanceAnalyticsController.getStudentRoster
);

router.get(
  '/students/records',
  authenticate,
  authorize([ROLES.ADMIN, ROLES.MANAGER]),
  attendanceAnalyticsController.getStudentRecords
);

router.patch(
  '/students/records/:id',
  authenticate,
  authorize([ROLES.TEACHER, ROLES.ADMIN, ROLES.MANAGER]),
  attendanceAnalyticsController.updateSingleStudentRecord
);

router.get(
  '/students/reports',
  authenticate,
  authorize([ROLES.ADMIN, ROLES.MANAGER]),
  attendanceAnalyticsController.getStudentReports
);

// =========================================================================
// 3. Teacher Attendance Module (Strictly Separate Collection & Endpoints)
// =========================================================================
router.get(
  '/teachers/roster',
  authenticate,
  authorize([ROLES.ADMIN, ROLES.MANAGER, ROLES.TEACHER]),
  teacherAttendanceController.getTeacherRoster
);

router.post(
  '/teachers/mark',
  authenticate,
  authorize([ROLES.ADMIN, ROLES.MANAGER]),
  idempotency(),
  teacherAttendanceController.markTeacherAttendance
);

router.get(
  '/teachers/records',
  authenticate,
  authorize([ROLES.ADMIN, ROLES.MANAGER]),
  teacherAttendanceController.getTeacherRecords
);

router.patch(
  '/teachers/records/:id',
  authenticate,
  authorize([ROLES.ADMIN, ROLES.MANAGER]),
  teacherAttendanceController.updateSingleTeacherRecord
);

router.get(
  '/teachers/reports',
  authenticate,
  authorize([ROLES.ADMIN, ROLES.MANAGER]),
  teacherAttendanceController.getTeacherReports
);

// =========================================================================
// 4. Existing Roll-Call, Topic & Mobile App Endpoints (Preserved)
// =========================================================================
router.post(
  '/mark',
  authenticate,
  authorize([ROLES.TEACHER, ROLES.ADMIN, ROLES.MANAGER]),
  idempotency(),
  attendanceController.markAttendance
);

router.patch(
  '/session-topic',
  authenticate,
  authorize([ROLES.TEACHER, ROLES.ADMIN, ROLES.MANAGER]),
  attendanceController.updateSessionTopic
);

router.get('/my-attendance', authenticate, attendanceController.getMyAttendance);

router.get(
  '/admin/overview',
  authenticate,
  authorize([ROLES.ADMIN, ROLES.MANAGER]),
  attendanceController.getAdminOverview
);

router.get('/group/:groupId', authenticate, attendanceController.getGroupAttendance);

router.get(
  '/teacher/history',
  authenticate,
  authorize([ROLES.TEACHER, ROLES.ADMIN, ROLES.MANAGER]),
  attendanceController.getTeacherHistory
);

module.exports = router;
