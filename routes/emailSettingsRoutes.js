const express = require("express");
const router = express.Router();
const {
  getPublicEmailSettings,
  updateEmailSettings,
  updateEmailModuleEnabled,
  updateGlobalEmailEnabled,
  assertEmailAccepted,
  createEmailTransporter,
  isEmailModuleEnabled,
  markEmailTestResult,
  saveGoogleSenderProfile,
} = require("../services/emailSettingsService");
const { protect } = require("../middleware/authMiddleware");
const jwt = require("jsonwebtoken");
const googleEmailOAuth = require("../services/googleEmailOAuth");

const OWNER_SUPERADMIN_EMAIL = "ashutoshrai130@gmail.com";

const requireOwnerSuperAdmin = (req, res, next) => {
  const email = String(req.user?.email || "").trim().toLowerCase();
  const jobRole = String(req.user?.jobRole || "").trim().toLowerCase();
  const companyRole = String(req.user?.companyRole || "").trim().toLowerCase();

  if (
    email === OWNER_SUPERADMIN_EMAIL ||
    jobRole === "super_admin" ||
    jobRole === "superadmin" ||
    companyRole === "superadmin"
  ) {
    return next();
  }

  return res.status(403).json({
    success: false,
    message: "Only SuperAdmin can manage email settings",
  });
};

// ---- Continue with Google ----
// The browser comes back from Google without our auth header, so the callback
// is public. It only acts on a state signed by /google/start for a SuperAdmin,
// valid for 10 minutes, and only returns to a CIIS page.
const GOOGLE_STATE_PURPOSE = "email-sender-google";
const RETURN_HOSTS = /(^|\.)ciisnetwork\.(com|in)$/i;
const safeReturnTo = (value) => {
  try {
    const url = new URL(String(value || ""));
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol === "https:" ? RETURN_HOSTS.test(url.hostname) || local : url.protocol === "http:" && local) {
      return url.toString();
    }
  } catch {}
  return "";
};

const finishGooglePage = (res, returnTo, params) => {
  if (returnTo) {
    const url = new URL(returnTo);
    Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, value));
    return res.redirect(url.toString());
  }
  // Opened from the app: no page to return to, so say so and let them close it.
  const ok = params.googleSender === "connected";
  const text = ok
    ? `${params.googleEmail} is connected as a sender. You can close this window and go back to the app.`
    : `Google sign-in failed: ${params.googleError}. Close this window and try again.`;
  const escapeHtml = value => String(value).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
  return res.status(ok ? 200 : 400).type("html").send(
    `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>CIIS NETWORK</title><body style="font-family:Arial,sans-serif;padding:32px;color:#1f2937"><h2>${ok ? "Sender connected" : "Not connected"}</h2><p>${escapeHtml(text)}</p></body>`
  );
};

router.get("/google/callback", async (req, res) => {
  let state;
  try {
    state = jwt.verify(String(req.query.state || ""), process.env.JWT_SECRET);
    if (state.purpose !== GOOGLE_STATE_PURPOSE) throw new Error("wrong state");
  } catch {
    return finishGooglePage(res, "", { googleSender: "error", googleError: "This sign-in link has expired. Start again from Email Settings." });
  }
  const returnTo = safeReturnTo(state.returnTo);
  if (req.query.error) {
    const message = req.query.error === "access_denied" ? "Access was not allowed" : String(req.query.error);
    return finishGooglePage(res, returnTo, { googleSender: "error", googleError: message });
  }
  try {
    const account = await googleEmailOAuth.exchangeCode({
      code: String(req.query.code || ""),
      redirectUri: googleEmailOAuth.getRedirectUri(req),
    });
    await saveGoogleSenderProfile({ emailUser: account.email, senderName: account.name, refreshToken: account.refreshToken }, state.userId);
    return finishGooglePage(res, returnTo, { googleSender: "connected", googleEmail: account.email });
  } catch (error) {
    console.error("Google sender connect error:", error.message);
    return finishGooglePage(res, returnTo, { googleSender: "error", googleError: error.message || "Google sign-in failed" });
  }
});

router.use(protect, requireOwnerSuperAdmin);

router.get("/google/start", (req, res) => {
  if (!googleEmailOAuth.isConfigured()) {
    return res.status(400).json({
      success: false,
      message: "Google sign-in is not set up on the server. Add EMAIL_GOOGLE_CLIENT_ID and EMAIL_GOOGLE_CLIENT_SECRET (or GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET) to the backend environment.",
    });
  }
  const state = jwt.sign(
    { purpose: GOOGLE_STATE_PURPOSE, userId: String(req.user._id), returnTo: safeReturnTo(req.query.returnTo) },
    process.env.JWT_SECRET,
    { expiresIn: "10m" }
  );
  const url = googleEmailOAuth.buildAuthUrl({
    state,
    redirectUri: googleEmailOAuth.getRedirectUri(req),
    loginHint: String(req.query.loginHint || "").trim().toLowerCase(),
  });
  res.json({ success: true, url, redirectUri: googleEmailOAuth.getRedirectUri(req) });
});

router.get("/", async (req, res) => {
  try {
    const settings = await getPublicEmailSettings();
    res.json({ success: true, settings });
  } catch (error) {
    console.error("Get email settings error:", error);
    res.status(500).json({ success: false, message: "Failed to load email settings" });
  }
});

router.put("/", async (req, res) => {
  try {
    if (req.body?.globalOnly === true) {
      const settings = await updateGlobalEmailEnabled(req.body?.enabled, req.user?._id);
      return res.json({
        success: true,
        message: settings.enabled ? "Global email switch enabled" : "Global email switch disabled",
        settings,
      });
    }

    const settings = await updateEmailSettings(req.body, req.user?._id);
    res.json({ success: true, message: "Email settings saved successfully", settings });
  } catch (error) {
    console.error("Update email settings error:", error);
    res.status(400).json({ success: false, message: error.message || "Failed to save email settings" });
  }
});

router.patch("/global-switch", async (req, res) => {
  try {
    const settings = await updateGlobalEmailEnabled(req.body?.enabled, req.user?._id);
    res.json({
      success: true,
      message: settings.enabled ? "Global email switch enabled" : "Global email switch disabled",
      settings,
    });
  } catch (error) {
    console.error("Update global email switch error:", error);
    res.status(400).json({ success: false, message: error.message || "Failed to update global email switch" });
  }
});

router.patch("/module-settings/:moduleKey", async (req, res) => {
  try {
    const settings = await updateEmailModuleEnabled(req.params.moduleKey, req.body?.enabled, req.user?._id);
    const moduleInfo = settings.emailModules?.find(item => item.key === req.params.moduleKey);
    res.json({
      success: true,
      message: moduleInfo?.enabled ? "Email module enabled" : "Email module disabled",
      settings,
    });
  } catch (error) {
    console.error("Update email module setting error:", error);
    res.status(400).json({ success: false, message: error.message || "Failed to update email module" });
  }
});

router.post("/global-switch", async (req, res) => {
  try {
    const settings = await updateGlobalEmailEnabled(req.body?.enabled, req.user?._id);
    res.json({
      success: true,
      message: settings.enabled ? "Global email switch enabled" : "Global email switch disabled",
      settings,
    });
  } catch (error) {
    console.error("Update global email switch error:", error);
    res.status(400).json({ success: false, message: error.message || "Failed to update global email switch" });
  }
});

router.post("/test", async (req, res) => {
  const testEmail = String(req.body?.testEmail || "").trim().toLowerCase();

  try {
    const testEmailEnabled = await isEmailModuleEnabled("test_email");
    if (!testEmailEnabled) {
      return res.status(400).json({
        success: false,
        message: "Test Email module is disabled",
      });
    }

    const { config, transporter } = await createEmailTransporter();
    await transporter.verify();
    const info = await transporter.sendMail({
      from: `"${config.senderName}" <${config.emailUser}>`,
      to: testEmail || config.emailUser,
      subject: "CIIS NETWORK - Email Settings Test",
      html: `
        <div style="font-family: Arial, sans-serif; color: #1f2937; padding: 20px;">
          <h2>Email Settings Test Successful</h2>
          <p>Your CIIS NETWORK email configuration is working correctly.</p>
          <p>Timestamp: ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}</p>
        </div>
      `,
      replyTo: config.replyTo || config.emailUser,
      headers: {
        "X-Email-Type": "test-email",
      },
    });
    const delivery = assertEmailAccepted(info, testEmail || config.emailUser, "Test email");

    const settings = await markEmailTestResult({
      success: true,
      message: `Test email accepted for ${delivery.accepted.join(", ") || testEmail || config.emailUser}`,
    });

    res.json({
      success: true,
      message: "Test email accepted by SMTP server",
      messageId: info.messageId,
      accepted: delivery.accepted,
      rejected: delivery.rejected,
      pending: delivery.pending,
      settings,
    });
  } catch (error) {
    const rawMessage = error.message || "";
    const friendlyMessage = /invalid_grant/i.test(rawMessage)
      ? "Google access for this sender has expired or was removed. Click Continue with Google to connect it again."
      : rawMessage.includes("535") || rawMessage.includes("BadCredentials")
      ? "Gmail rejected the SMTP login. Please check the Sender Email and the 16-character Gmail App Password. Your normal Gmail password will not work."
      : rawMessage;
    const settings = await markEmailTestResult({
      success: false,
      message: friendlyMessage,
    });
    res.status(400).json({
      success: false,
      message: friendlyMessage || "Test email failed",
      settings,
    });
  }
});

module.exports = router;
