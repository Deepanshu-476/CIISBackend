const mongoose = require("mongoose");

// One occurrence of a meeting (a recurring meeting has one per day it happens): its task, who
// joined and for how long, and the chat written during it.
const joinSchema = new mongoose.Schema(
  {
    joinedAt: { type: Date, required: true },
    leftAt: { type: Date, default: null },
  },
  { _id: false }
);

const attendanceSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    name: { type: String, default: "" },
    invited: { type: Boolean, default: false },
    joins: [joinSchema],
    totalSeconds: { type: Number, default: 0 },
    firstJoinedAt: { type: Date, default: null },
    lastLeftAt: { type: Date, default: null },
    taskCompletedAt: { type: Date, default: null },
  },
  { _id: false }
);

const chatSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    name: { type: String, default: "" },
    text: { type: String, required: true, maxlength: 2000 },
    at: { type: Date, default: Date.now },
    // Breakout room the message was sent in ("" = main room).
    group: { type: String, default: "" },
  },
  { _id: true }
);

const pollSchema = new mongoose.Schema(
  {
    pollId: { type: String, required: true },
    question: { type: String, required: true, maxlength: 300 },
    options: [{
      text: { type: String, required: true, maxlength: 150 },
      voters: [{ user: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, name: String }],
    }],
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    createdAt: { type: Date, default: Date.now },
    closedAt: { type: Date, default: null },
  },
  { _id: false }
);

const meetingSessionSchema = new mongoose.Schema(
  {
    meeting: { type: mongoose.Schema.Types.ObjectId, ref: "Meeting", required: true },
    companyCode: { type: String, required: true },
    occurrenceKey: { type: String, required: true }, // YYYY-MM-DD of this occurrence
    scheduledStart: { type: Date, required: true },
    scheduledEnd: { type: Date, required: true },
    task: { type: mongoose.Schema.Types.ObjectId, ref: "Task", default: null },
    startedAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    endedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    attendance: [attendanceSchema],
    chat: [chatSchema],
    polls: [pollSchema],
    // Q&A asked during the meeting (question, asker, votes, answered).
    qa: [{ type: mongoose.Schema.Types.Mixed }],
    notes: { type: String, default: "", maxlength: 20000 },
  },
  { timestamps: true }
);

meetingSessionSchema.index({ meeting: 1, occurrenceKey: 1 }, { unique: true });
meetingSessionSchema.index({ companyCode: 1, scheduledStart: -1 });

module.exports = mongoose.model("MeetingSession", meetingSessionSchema);
