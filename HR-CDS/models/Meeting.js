const mongoose = require("mongoose");

const meetingSchema = new mongoose.Schema({
  title: { type: String, required: true },
  description: String,
  date: { type: Date, required: true },
  time: { type: String, required: true },
  recurring: { type: String, enum: ["No", "Daily", "Weekly"], default: "No" },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  attendees: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
  companyCode: { type: String, required: true }, 
  link: { type: String, default: "" },

  // CIIS Meet: the meeting runs inside the portal (same video engine as chat calls) and has its
  // own link /ciisUser/meet/<meetingCode>. "external" keeps the old pasted Google Meet/Zoom link.
  mode: { type: String, enum: ["external", "ciis"], default: "external" },
  meetingCode: { type: String, default: undefined },
  duration: { type: Number, default: 30, min: 5, max: 480 }, // minutes
  isInstant: { type: Boolean, default: false },
  status: { type: String, enum: ["scheduled", "cancelled"], default: "scheduled" },
  settings: {
    // People from the company who were not invited wait until the host lets them in.
    waitingRoom: { type: Boolean, default: true },
    // Minutes someone has to stay before their meeting task counts as done.
    minAttendMinutes: { type: Number, default: 5, min: 0, max: 240 },
  },
});

meetingSchema.index({ companyCode: 1, date: 1 });
meetingSchema.index({ companyCode: 1, date: -1 });
meetingSchema.index({ attendees: 1, date: 1 });
meetingSchema.index({ attendees: 1, companyCode: 1, date: 1 });
meetingSchema.index({ attendees: 1, companyCode: 1, date: -1 });
meetingSchema.index({ meetingCode: 1 }, { unique: true, sparse: true });

module.exports = mongoose.model("Meeting", meetingSchema);
