const express = require('express');
const router = express.Router();
const invoiceController = require('../controllers/invoice.controller');
const { authenticate } = require('../middleware/auth.middleware');
const { authorize } = require('../middleware/role.middleware');
const { ROLES } = require('../constants/roles');

router.get('/settings', authenticate, authorize([ROLES.ADMIN, ROLES.MANAGER]), invoiceController.getBillingSettings);
router.put('/settings', authenticate, authorize([ROLES.ADMIN, ROLES.MANAGER]), invoiceController.updateBillingSettings);
router.get('/my', authenticate, invoiceController.getMyInvoices);
router.get('/', authenticate, authorize([ROLES.ADMIN, ROLES.MANAGER]), invoiceController.listInvoices);
router.get('/:id', authenticate, invoiceController.getInvoiceById);
router.post('/:id/send', authenticate, authorize([ROLES.ADMIN, ROLES.MANAGER]), invoiceController.sendInvoiceToStudent);

module.exports = router;
