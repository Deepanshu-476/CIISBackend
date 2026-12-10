const express = require("express");
const {
  createMeeting,
  updateMeeting,
  getUserMeetings,
  markAsViewed,
  getViewStatus,
  getAllMeetings,   
  deleteMeeting,
  getMeetingByCode,
  createInstantMeeting,
  getMeetingSessions,
  getSessionChat,
  updateSessionNotes,
} = require("../controllers/meetingController");

const { protect } = require("../../middleware/authMiddleware");

const router = express.Router();

// These routes were mounted without authentication, so anyone could list, edit or delete any
// company's meetings. All handlers now require login and are scoped to the caller's company.
router.use(protect);


router.post("/create", createMeeting);

// CIIS Meet (meetings inside the portal)
router.get("/join/:code", getMeetingByCode);
router.post("/instant", createInstantMeeting);
router.get("/sessions/:sessionId/chat", getSessionChat);
router.put("/sessions/:sessionId/notes", updateSessionNotes);
router.get("/:meetingId/sessions", getMeetingSessions);


router.put("/:meetingId", updateMeeting);

router.delete("/:meetingId", deleteMeeting);


router.get("/user/:userId", getUserMeetings);


router.post("/mark-viewed", markAsViewed);


router.get("/view-status/:meetingId", getViewStatus);


router.get("/", getAllMeetings);  
module.exports = router;
