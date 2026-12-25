const express = require('express');
const router = express.Router();
const publicController = require('../controllers/public.controller');
const { authLimiter } = require('../middleware/rate_limit.middleware');

router.get('/privacy-policy', publicController.getPrivacyPolicyPage);
router.get('/terms', publicController.getTermsPage);
router.get('/support', publicController.getSupportPage);
router.get('/delete-account', publicController.getDeleteAccountPage);
router.get('/delete-account.js', publicController.getDeleteAccountScript);

router.post('/delete-account/request-otp', authLimiter, publicController.requestWebDeleteOtp);
router.post('/delete-account/confirm', authLimiter, publicController.confirmWebDeleteAccount);

module.exports = router;
