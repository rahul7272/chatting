const express = require('express');
const router = express.Router();
const ratingController = require('../controllers/rating.controller');
const { authenticate } = require('../middleware/auth.middleware');
const { authorize } = require('../middleware/role.middleware');
const { ROLES } = require('../constants/roles');

// Student submits / updates a 1-5 star rating after live class ends
router.post('/', authenticate, authorize([ROLES.STUDENT]), ratingController.submitRating);

// Student retrieves recently ended classes awaiting rating
router.get('/pending', authenticate, authorize([ROLES.STUDENT]), ratingController.getPendingRatings);

// Student retrieves own previously submitted ratings
router.get('/my-submitted', authenticate, authorize([ROLES.STUDENT]), ratingController.getMySubmittedRatings);

// Teacher retrieves full ratings, breakdown, and student feedback comments
router.get('/teacher/me', authenticate, authorize([ROLES.TEACHER, ROLES.ADMIN, ROLES.MANAGER]), ratingController.getMyTeacherRatings);

// Admin / Teacher / Student lookup by teacherId
router.get('/teacher/:teacherId', authenticate, ratingController.getTeacherRatingsById);

module.exports = router;
