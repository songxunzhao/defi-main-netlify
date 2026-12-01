const express = require('express');
const controller = require('../controllers/settingsController');
const { requireAdmin } = require('../middleware/auth');

const router = express.Router();

router.get('/', controller.getSettings);
router.post('/allowed-ips', controller.setAllowedIps);
router.post('/allow-current-ip', controller.allowCurrentIp);
router.post('/end-session', requireAdmin, controller.endIpSession);

module.exports = router;
