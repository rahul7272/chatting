const express = require('express');
const router = express.Router();
const authController = require('../controllers/auth.controller');
const userController = require('../controllers/user.controller');
const { authenticate } = require('../middleware/auth.middleware');
const { authLimiter } = require('../middleware/rate_limit.middleware');

router.post('/request-otp', authLimiter, authController.requestOtp);
router.post('/verify-otp', authLimiter, authController.verifyOtp);
router.post('/register-teacher/request-otp', authLimiter, authController.requestTeacherRegistrationOtp);
router.post('/register-teacher', authLimiter, authController.registerTeacher);
router.post('/google', authLimiter, authController.googleAuth);
router.post('/refresh', authController.refreshToken);
router.post('/logout', authenticate, authController.logout);
router.post('/delete-account', authenticate, userController.deleteMyAccount);
router.get('/me', authenticate, authController.getMe);

module.exports = router;
