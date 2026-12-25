const express = require('express');
const router = express.Router();
const userController = require('../controllers/user.controller');
const { authenticate } = require('../middleware/auth.middleware');
const { authorize } = require('../middleware/role.middleware');
const { ROLES } = require('../constants/roles');

router.get('/', authenticate, authorize([ROLES.ADMIN, ROLES.MANAGER]), userController.listUsers);
router.post('/', authenticate, authorize([ROLES.ADMIN, ROLES.MANAGER]), userController.createUser);

// Authenticated user self profile & chat-label endpoints
router.get('/profile/me', authenticate, userController.getMyProfile);
router.patch('/profile/me', authenticate, userController.updateProfile);
router.delete('/profile/me', authenticate, userController.deleteMyAccount);
router.get('/profile/me/chat-labels', authenticate, userController.getMyChatLabels);
router.put('/profile/me/chat-labels', authenticate, userController.updateMyChatLabels);

// Student Management Categorized Endpoints (before /:id)
router.get(
  '/student-management/counts',
  authenticate,
  authorize([ROLES.ADMIN, ROLES.MANAGER]),
  userController.getStudentManagementCounts
);
router.post(
  '/student-management/mark-completed',
  authenticate,
  authorize([ROLES.ADMIN, ROLES.MANAGER]),
  userController.markStudentCourseCompleted
);
router.post(
  '/student-management/admit/:id',
  authenticate,
  authorize([ROLES.ADMIN, ROLES.MANAGER]),
  userController.admitExistingStudent
);
router.post(
  '/student-management/bulk-import',
  authenticate,
  authorize([ROLES.ADMIN, ROLES.MANAGER]),
  userController.bulkImportStudents
);
router.get(
  '/student-management/:category',
  authenticate,
  authorize([ROLES.ADMIN, ROLES.MANAGER]),
  userController.getStudentManagementList
);

router.get('/:id', authenticate, userController.getUserById);
router.patch('/:id', authenticate, authorize([ROLES.ADMIN, ROLES.MANAGER]), userController.updateUser);
router.put('/:id', authenticate, authorize([ROLES.ADMIN, ROLES.MANAGER]), userController.updateUser);
router.delete('/:id', authenticate, authorize([ROLES.ADMIN]), userController.deleteUser);


module.exports = router;
