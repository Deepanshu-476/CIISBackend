// "Continue with Google" for email sender accounts: the account owner signs in
// with Google and allows sending mail, and Gmail is then used over SMTP with
// OAuth2 (no app password). Uses the company's Google OAuth client:
// EMAIL_GOOGLE_CLIENT_ID / EMAIL_GOOGLE_CLIENT_SECRET, or else the shared
// GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET (also used by Marketing Ads).
const adsConfig = require("./marketingAdsConfigService");

// Gmail SMTP accepts OAuth2 only with the full mail scope.
const SCOPES = ["https://mail.google.com/", "openid", "email", "profile"];
const CALLBACK_PATH = "/api/email-settings/google/callback";

const getClient = () => ({
  id: process.env.EMAIL_GOOGLE_CLIENT_ID || adsConfig.getGoogleClientId() || "",
  secret: process.env.EMAIL_GOOGLE_CLIENT_SECRET || adsConfig.getGoogleClientSecret() || "",
});

const isConfigured = () => {
  const { id, secret } = getClient();
  return Boolean(id && secret);
};

// The redirect URI must be listed under "Authorized redirect URIs" of the
// OAuth client. EMAIL_GOOGLE_REDIRECT_URI fixes it when the backend sits
// behind a host name the request does not show.
const getRedirectUri = (req) => process.env.EMAIL_GOOGLE_REDIRECT_URI
  || `${req.protocol}://${req.get("host")}${CALLBACK_PATH}`;

const buildAuthUrl = ({ state, redirectUri, loginHint }) => {
  const { id } = getClient();
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: id,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPES.join(" "),
    // A refresh token is only returned with offline access and a fresh consent.
    access_type: "offline",
    prompt: "consent select_account",
    include_granted_scopes: "true",
    state,
    ...(loginHint ? { login_hint: loginHint } : {}),
  }).toString();
  return url.toString();
};

const decodeJwtPayload = (token) => {
  try {
    return JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8"));
  } catch {
    return {};
  }
};

// Returns { refreshToken, email, name }. The id_token comes straight from
// Google's token endpoint over TLS, so its claims can be read without
// re-verifying the signature (OpenID Connect Core 3.1.3.7).
const exchangeCode = async ({ code, redirectUri }) => {
  const { id, secret } = getClient();
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: id,
      client_secret: secret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }),
    signal: AbortSignal.timeout(10000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.error) {
    throw new Error(body.error_description || body.error || "Google did not accept the sign-in");
  }
  const scopes = String(body.scope || "").split(" ");
  if (!scopes.includes("https://mail.google.com/")) {
    throw new Error("Permission to send email was not allowed. Connect again and tick the Gmail permission.");
  }
  if (!body.refresh_token) {
    throw new Error("Google did not give offline access. Remove the app from your Google account's third-party access and connect again.");
  }
  const claims = decodeJwtPayload(body.id_token);
  if (!claims.email || claims.email_verified === false) {
    throw new Error("Google did not share a verified email address for this account.");
  }
  return {
    refreshToken: body.refresh_token,
    email: String(claims.email).trim().toLowerCase(),
    name: String(claims.name || "").trim(),
  };
};

module.exports = { CALLBACK_PATH, getClient, isConfigured, getRedirectUri, buildAuthUrl, exchangeCode };
