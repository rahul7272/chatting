const express = require('express');
const router = express.Router();
const { authenticate } = require('../middleware/auth.middleware');
const syncController = require('../controllers/sync.controller');

router.post('/', authenticate, syncController.processSyncBatch);
router.get('/deltas', authenticate, syncController.pullDeltas);

module.exports = router;
