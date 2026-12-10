const mongoose = require("mongoose");

const senderProfileSchema = new mongoose.Schema(
  {
    profileId: {
      type: String,
      required: true,
    },
    // "google": connected with "Continue with Google"; sends through Gmail with
    // OAuth2 using encryptedRefreshToken instead of an app password.
    authType: {
      type: String,
      enum: ["password", "google"],
      default: "password",
    },
    encryptedRefreshToken: {
      type: String,
      default: "",
      select: false,
    },
    label: {
      type: String,
      trim: true,
      default: "",
      maxlength: 120,
    },
    senderName: {
      type: String,
      trim: true,
      default: "CIIS NETWORK",
      maxlength: 120,
    },
    emailUser: {
      type: String,
      trim: true,
      lowercase: true,
      default: "",
    },
    encryptedEmailPass: {
      type: String,
      default: "",
      select: false,
    },
    emailService: {
      type: String,
      trim: true,
      default: "Gmail",
    },
    emailHost: {
      type: String,
      trim: true,
      default: "",
    },
    emailPort: {
      type: Number,
      default: 465,
      min: 1,
      max: 65535,
    },
    emailSecure: {
      type: Boolean,
      default: true,
    },
    replyTo: {
      type: String,
      trim: true,
      lowercase: true,
      default: "",
    },
    // Recipients this account may send per day before sending moves to the next account.
    // 0 uses the provider default (see DEFAULT_DAILY_LIMITS in services/emailSettingsService.js).
    dailyLimit: {
      type: Number,
      default: 0,
      min: 0,
      max: 100000,
    },
  },
  { _id: false, timestamps: true }
);

const emailSettingsSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      default: "global",
      unique: true,
      immutable: true,
    },
    enabled: {
      type: Boolean,
      default: true,
    },
    senderName: {
      type: String,
      trim: true,
      default: "CIIS NETWORK",
      maxlength: 120,
    },
    emailUser: {
      type: String,
      trim: true,
      lowercase: true,
      default: "",
    },
    encryptedEmailPass: {
      type: String,
      default: "",
      select: false,
    },
    emailService: {
      type: String,
      trim: true,
      default: "Gmail",
    },
    emailHost: {
      type: String,
      trim: true,
      default: "",
    },
    emailPort: {
      type: Number,
      default: 465,
      min: 1,
      max: 65535,
    },
    emailSecure: {
      type: Boolean,
      default: true,
    },
    replyTo: {
      type: String,
      trim: true,
      lowercase: true,
      default: "",
    },
    activeSenderProfileId: {
      type: String,
      trim: true,
      default: "default",
    },
    senderProfiles: {
      type: [senderProfileSchema],
      default: [],
    },
    moduleSettings: {
      type: Map,
      of: Boolean,
      default: {},
    },
    loginSettings: {
      companyLoginOtpEnabled: {
        type: Boolean,
        default: true,
      },
      superAdminLoginOtpEnabled: {
        type: Boolean,
        default: true,
      },
    },
    lastTestedAt: {
      type: Date,
      default: null,
    },
    lastTestStatus: {
      type: String,
      enum: ["success", "failed", "not_tested"],
      default: "not_tested",
    },
    lastTestMessage: {
      type: String,
      default: "",
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("EmailSettings", emailSettingsSchema);
