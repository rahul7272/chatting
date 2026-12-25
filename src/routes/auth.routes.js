const express = require('express');
const router = express.Router();
const authController = require('../controllers/auth.controller');
const userController = require('../controllers/user.controller');
const { authenticate } = require('../middleware/auth.middleware');
const { authLimiter } = require('../middleware/rate_limit.middleware');

router.post('/request-otp', authLimiter, authController.requestOtp);
router.post('/verify-otp', authLimiter, authController.verifyOtp);
router.post('/register/request-email-otp', authLimiter, authController.requestStudentRegisterEmailOtp);
router.post('/register', authLimiter, authController.registerStudent);
router.post('/email-otp/request', authLimiter, authController.requestEmailLoginOtp);
router.post('/email-otp/verify', authLimiter, authController.verifyEmailLoginOtp);
router.post('/login-password', authLimiter, authController.loginWithPassword);
router.post('/forgot-password/request-otp', authLimiter, authController.requestForgotPasswordOtp);
router.post('/forgot-password/reset', authLimiter, authController.resetPasswordWithOtp);
router.post('/register-teacher/request-otp', authLimiter, authController.requestTeacherRegistrationOtp);
router.post('/register-teacher', authLimiter, authController.registerTeacher);
router.post('/google', authLimiter, authController.googleAuth);
router.post('/refresh', authController.refreshToken);
router.post('/logout', authenticate, authController.logout);
router.post('/delete-account', authenticate, userController.deleteMyAccount);
router.get('/me', authenticate, authController.getMe);

module.exports = router;
