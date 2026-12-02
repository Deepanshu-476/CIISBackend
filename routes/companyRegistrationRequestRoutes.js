const express = require('express');
const router = express.Router();
const {
  createOrUpdateRegistrationRequest,
  getRegistrationRequests,
  updateRegistrationRequest
} = require('../controllers/companyRegistrationRequestController');
const { protect, requirePlatformOwner } = require('../middleware/authMiddleware');

router.post('/', createOrUpdateRegistrationRequest);

// Every company owner has jobRole super_admin, so restrictTo('super_admin') let any owner read
// other companies' requests. Only the platform owner may see and answer them.
router.use(protect, requirePlatformOwner);
router.get('/', getRegistrationRequests);
router.patch('/:id', updateRegistrationRequest);

module.exports = router;
