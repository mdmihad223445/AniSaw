import { useEffect, useMemo, useState } from "react";
import { generateSecret as otpGenerateSecret, verify as otpVerify } from "otplib";
import { QRCodeSVG } from "qrcode.react";
import type { AppData, User, UserDevice } from "../types";
import {
  gravatar, sha256, listUserDevices, getClientIp, getDeviceFingerprint,
  revokeOtherDevices,
} from "../storage";
import {
  ImageCropModal, Gate, canBypassAds, validUsername, fallbackImage,
  type Page,
} from "../shared";

export function Settings({ user, emailConfig, isAdmin, updateUser, go, logout, setMessage, users }: { user: User | null; emailConfig: AppData["email"]; isAdmin: boolean; updateUser: (p: Partial<User>) => void; go: (p: Page, id?: string) => void; logout: () => void; setMessage: (v: string) => void; users: User[] }) {
  const [tab, setTab] = useState<"account" | "security" | "devices">("account");
  const [username, setUsername] = useState(user?.username ?? "");
  const [fullName, setFullName] = useState(user?.fullName ?? "");
  const [avatarUrl, setAvatarUrl] = useState(user?.avatarUrl ?? "");
  const [bannerUrl, setBannerUrl] = useState(user?.bannerUrl ?? "");
  const [email, setEmail] = useState(user?.email ?? "");
  // v12.5: Sync form fields when the user object changes (e.g. after data
  // loads from the server on refresh). This prevents the form from showing
  // stale/empty values when the server data arrives.
  useEffect(() => {
    if (user) {
      setUsername(user.username ?? "");
      setFullName(user.fullName ?? "");
      setAvatarUrl(user.avatarUrl ?? "");
      setBannerUrl(user.bannerUrl ?? "");
      setEmail(user.email ?? "");
    }
  }, [user?.id, user?.username, user?.fullName, user?.avatarUrl, user?.bannerUrl, user?.email]);
  const [currentPassword, setCurrentPassword] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordStatus, setPasswordStatus] = useState<{ type: "success" | "error" | ""; msg: string }>({ type: "", msg: "" });
  const [emailCode, setEmailCode] = useState("");
  const [twoFactorCode, setTwoFactorCode] = useState("");
  const [disable2FACode, setDisable2FACode] = useState("");
  const [show2FASetup, setShow2FASetup] = useState(false);
  const [showDisable2FA, setShowDisable2FA] = useState(false);
  // Email verification disable / re-enable flow. Email is treated as
  // "Enabled" by default (emailVerified !== false). To turn it OFF the user
  // must enter an OTP sent to their current inbox — same friction as 2FA.
  const [showDisableEmail, setShowDisableEmail] = useState(false);
  const [disableEmailCode, setDisableEmailCode] = useState("");
  const [disablingEmail, setDisablingEmail] = useState(false);
  const [emailOtpSent, setEmailOtpSent] = useState(false);
  const [sendingEmailOtp, setSendingEmailOtp] = useState(false);
  const [disableEmailError, setDisableEmailError] = useState("");
  const [twoFactorSecret, setTwoFactorSecret] = useState(() => {
    const existing = user?.twoFactorSecret || "";
    return /^[A-Z2-7]+=*$/.test(existing) && existing.length >= 16 ? existing : otpGenerateSecret();
  });
  const [verifying2FA, setVerifying2FA] = useState(false);
  const [disabling2FA, setDisabling2FA] = useState(false);
  const otpauthUri = useMemo(() => {
    const issuer = encodeURIComponent("Anisaw");
    const account = encodeURIComponent(user?.email || "user");
    return `otpauth://totp/${issuer}:${account}?secret=${twoFactorSecret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
  }, [twoFactorSecret, user?.email]);
  if (!user) return <Gate />;

  // Premium+ users: 10MB + GIF. Free users: 5MB, no GIF.
  const isPremium = canBypassAds(user.role);
  const maxFileSize = isPremium ? 10 * 1024 * 1024 : 5 * 1024 * 1024;
  const allowedTypes = isPremium ? ["image/png", "image/jpeg", "image/webp", "image/gif"] : ["image/png", "image/jpeg", "image/webp"];

  const [cropSrc, setCropSrc] = useState("");
  const [cropKind, setCropKind] = useState<"avatar" | "banner">("avatar");
  // Compute the crop aspect ratio for the banner based on the user's banner size setting.
  const bannerAspectMap: Record<string, number> = { compact: 320 / 100, wide: 16 / 5, cinema: 21 / 9, full: 16 / 7 };
  const bannerAspect = bannerAspectMap[user?.bannerSize || "wide"] || 16 / 5;
  const chooseFile = (file: File | undefined, kind: "avatar" | "banner") => {
    if (!file) return;
    const isGif = file.type === "image/gif";
    if (!isPremium && isGif) {
      setMessage("You can't use GIF in profile picture/banner. Upgrade to premium for GIF support.");
      return;
    }
    if (file.size > maxFileSize) {
      setMessage(`You can't upload profile/banner more than ${isPremium ? "10MB" : "5MB"}.`);
      return;
    }
    if (!allowedTypes.includes(file.type)) {
      setMessage("Only PNG, JPEG, WebP, or GIF images are allowed.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result);
      // v12.5: Show the crop modal for ALL image types including GIFs.
      // ImageCropModal handles GIFs specially via cropAnimatedGif() which
      // preserves animation. Previously we skipped the crop for GIFs, but
      // that meant the user couldn't crop their GIF avatar/banner.
      setCropSrc(dataUrl);
      setCropKind(kind);
    };
    reader.readAsDataURL(file);
  };

  const saveAccount = async () => {
    const cleanUsername = username.trim();
    if (!validUsername(cleanUsername)) return setMessage("Username can only use lowercase letters, dot, and underscore.");
    if (users.some((u) => u.username.toLowerCase() === cleanUsername.toLowerCase() && u.id !== user.id)) {
      return setMessage("Username is Already taken.");
    }
    updateUser({ username: cleanUsername, fullName, avatarUrl, bannerUrl });
    setMessage("Saved changes successfully.");
  };
  const changePassword = async () => {
    setPasswordStatus({ type: "", msg: "" });
    if (password.length < 8) { setPasswordStatus({ type: "error", msg: "Password needs at least 8 characters." }); return; }
    if (password !== confirmPassword) { setPasswordStatus({ type: "error", msg: "Passwords don't match." }); return; }
    if (await sha256(currentPassword) !== user.passwordHash) { setPasswordStatus({ type: "error", msg: "Wrong password." }); return; }
    updateUser({ passwordHash: await sha256(password) });
    setCurrentPassword(""); setPassword(""); setConfirmPassword("");
    setPasswordStatus({ type: "success", msg: "Password changed successfully." });
  };
  const sendEmailCode = async () => {
    try {
      const response = await fetch("/api/email/send-otp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, purpose: "email verification", config: emailConfig, userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "" }) });
      const json = await response.json();
      if (!response.ok || !json.ok) throw new Error(json.error || "OTP send failed.");
      setMessage("OTP sent to your email.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "OTP send failed.");
    }
  };
  const verifyEmail = async () => {
    try {
      const response = await fetch("/api/email/verify-otp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, code: emailCode }) });
      const json = await response.json();
      if (!response.ok || !json.ok) throw new Error(json.error || "Wrong OTP.");
      updateUser({ email, emailVerified: true });
      setMessage("Saved changes successfully.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Wrong OTP.");
    }
  };
  const enable2FA = async () => {
    if (!/^\d{6}$/.test(twoFactorCode)) { setMessage("Enter a valid 6 digit authenticator code."); return; }
    setVerifying2FA(true);
    try {
      const response = await fetch("/api/2fa/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret: twoFactorSecret, token: twoFactorCode })
      });
      const json = await response.json();
      if (!response.ok || !json.ok) throw new Error(json.error || "Wrong authenticator code.");
      updateUser({ twoFactorEnabled: true, twoFactorSecret });
      setMessage("2FA enabled successfully.");
      setTwoFactorCode("");
      setShow2FASetup(false);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "2FA verify failed.");
    } finally {
      setVerifying2FA(false);
    }
  };
  const disable2FA = async () => {
    if (!/^\d{6}$/.test(disable2FACode)) { setMessage("Enter a valid 6 digit authenticator code to disable 2FA."); return; }
    setDisabling2FA(true);
    try {
      const response = await fetch("/api/2fa/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret: twoFactorSecret, token: disable2FACode })
      });
      const json = await response.json();
      if (!response.ok || !json.ok) throw new Error(json.error || "Wrong authenticator code.");
      updateUser({ twoFactorEnabled: false, twoFactorSecret: "" });
      setTwoFactorSecret(otpGenerateSecret());
      setDisable2FACode("");
      setShowDisable2FA(false);
      setMessage("2FA disabled. You can re-enable it anytime.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "2FA disable failed.");
    } finally {
      setDisabling2FA(false);
    }
  };

  // ── Email verification disable / re-enable flow ───────────────────────
  // Mirrors the 2FA disable flow: send an OTP to the user's current email,
  // ask them to type it back, then flip `emailVerified` on success.
  const cancelDisableEmail = () => {
    setShowDisableEmail(false);
    setDisableEmailCode("");
    setDisablingEmail(false);
    setEmailOtpSent(false);
    setDisableEmailError("");
  };
  const sendDisableEmailOtp = async () => {
    setSendingEmailOtp(true);
    setDisableEmailError("");
    try {
      const response = await fetch("/api/email/send-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: user.email,
          purpose: "disable email verification",
          config: emailConfig,
          userAgent: typeof navigator !== "undefined" ? navigator.userAgent : ""
        })
      });
      const json = await response.json();
      if (!response.ok || !json.ok) throw new Error(json.error || "Could not send OTP email.");
      setEmailOtpSent(true);
      setMessage(`Verification code sent to ${user.email}.`);
    } catch (error) {
      setDisableEmailError(error instanceof Error ? error.message : "Could not send OTP email.");
    } finally {
      setSendingEmailOtp(false);
    }
  };
  const confirmDisableEmail = async () => {
    if (!/^\d{6}$/.test(disableEmailCode)) { setDisableEmailError("Enter the 6 digit code."); return; }
    setDisablingEmail(true);
    setDisableEmailError("");
    try {
      const response = await fetch("/api/email/verify-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: user.email, code: disableEmailCode })
      });
      const json = await response.json();
      if (!response.ok || !json.ok) throw new Error(json.error || "Wrong OTP.");
      updateUser({ emailVerified: false });
      setMessage("Email verification disabled. Use \"Change email\" above to verify a new address.");
      cancelDisableEmail();
    } catch (error) {
      setDisableEmailError(error instanceof Error ? error.message : "Wrong OTP.");
    } finally {
      setDisablingEmail(false);
    }
  };
  // Re-enable email verification after the user disabled it. Sends an OTP
  // to the current inbox and asks the user to confirm via the "Change email"
  // section above (which calls verifyEmail on success).
  const reEnableEmail = async () => {
    try {
      const r = await fetch("/api/email/send-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: user.email, purpose: "enable email verification", config: emailConfig, userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "" })
      });
      const j = await r.json();
      if (!r.ok || !j.ok) throw new Error(j.error || "OTP send failed.");
      setEmailCode("");
      setMessage(`Verification code sent to ${user.email}. Enter it in "Change email" above to verify.`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "OTP send failed.");
    }
  };

  return (
    <div className="settings-layout">
      <aside className="settings-sidebar">
        {/* v22: replaced the old <h1> here — it picked up the serif heading
            font and, on some systems, rendered like a broken highlighted box.
            .settings-title is explicitly styled (body font, plain text) so it
            can never inherit odd defaults. */}
        <div className="settings-title">Settings</div>
        <button className={tab === "account" ? "active" : ""} onClick={() => setTab("account")}>Account info</button>
        <button className={tab === "security" ? "active" : ""} onClick={() => setTab("security")}>Security info</button>
        <button className={tab === "devices" ? "active" : ""} onClick={() => setTab("devices")}>Devices</button>
        {isAdmin && <button onClick={() => go("admin")}>Admin panel</button>
        }
      </aside>
      <section className="settings-content">
        {tab === "account" ? (
          <div className="settings-card">
            <h2>Account info</h2>
            {/* Profile picture */}
            <label className="settings-pfp-upload" title="Click to upload profile picture">
              <img src={avatarUrl || gravatar(user.email)} alt={username} />
              <span className="settings-pfp-overlay">Edit profile</span>
              <input type="file" accept={allowedTypes.join(",")} onChange={(e) => chooseFile(e.target.files?.[0], "avatar")} hidden />
            </label>
            {/* Full-width banner — click to upload/edit, shows exactly how it looks on profile */}
            <label className={`settings-banner-upload-full profile-banner-${user?.bannerSize || "wide"}`} title="Click to upload banner">
              {bannerUrl ? <img src={bannerUrl} alt="Banner preview" /> : <span className="settings-banner-placeholder">No banner</span>}
              <span className="settings-banner-overlay">{bannerUrl ? "Edit banner" : "Add banner"}</span>
              <input type="file" accept={allowedTypes.join(",")} onChange={(e) => chooseFile(e.target.files?.[0], "banner")} hidden />
            </label>
            {cropSrc && <ImageCropModal src={cropSrc} aspect={cropKind === "avatar" ? 1 : bannerAspect} onDone={(url) => { if (cropKind === "avatar") setAvatarUrl(url); else setBannerUrl(url); }} onClose={() => setCropSrc("")} />}
            <label className="field"><span>Full name</span><input value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder="Your display name" /></label>
            <label className="field"><span>Username</span><input value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} /></label>
            <button className="settings-save-btn" onClick={saveAccount}>Save changes</button>
          </div>
        ) : tab === "security" ? (
          <div className="settings-card">
            <h2>Security info</h2>

            {/* ── Change password ─────────────────────────────────── */}
            <h3 className="settings-subheading">Change password</h3>
            <label className="field"><span>Current password</span><input type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} placeholder="Enter your current password" /></label>
            <label className="field"><span>New password</span><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="At least 8 characters" /></label>
            <label className="field"><span>Confirm password</span><input type="password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} placeholder="Re-enter new password" /></label>
            {passwordStatus.msg && (
              <div className={passwordStatus.type === "success" ? "inline-status success" : "inline-status error"}>{passwordStatus.msg}</div>
            )}
            <button className="btn-primary full" onClick={changePassword}>Change password</button>

            {/* ── Change email ────────────────────────────────────── */}
            <h3 className="settings-subheading">Change email</h3>
            <label className="field"><span>New email</span><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" /></label>
            <label className="field"><span>Verification code</span><input value={emailCode} onChange={(e) => setEmailCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="6 digit code" inputMode="numeric" autoComplete="one-time-code" /></label>
            <div className="admin-actions">
              <button className="btn-outline" onClick={sendEmailCode}>Send code</button>
              <button className="btn-primary" onClick={verifyEmail}>Verify &amp; save</button>
            </div>

            {/* ── Verification ────────────────────────────────────── */}
            <h3 className="settings-subheading">Verification</h3>
            <p className="muted" style={{ fontSize: 12, marginBottom: 10 }}>Add an extra layer of security to your account. Disabling any method requires a one-time code.</p>
            <div className="verify-list">
              {/* Email verification row */}
              <div className={`verify-row ${user.emailVerified !== false ? "is-enabled" : "is-disabled"}`}>
                <div className="verify-info">
                  <div className="verify-name">Email verification</div>
                  <div className="verify-desc">{user.email}</div>
                </div>
                {user.emailVerified !== false ? (
                  <>
                    <div className="verify-status enabled">Enabled</div>
                    <div className="verify-actions">
                      {!showDisableEmail
                        ? <button className="btn-outline" onClick={() => { setShowDisableEmail(true); setEmailOtpSent(false); setDisableEmailCode(""); setDisableEmailError(""); }}>Disable</button>
                        : <button className="btn-outline" onClick={cancelDisableEmail}>Cancel</button>}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="verify-status disabled">Disabled</div>
                    <div className="verify-actions">
                      <button className="btn-primary" onClick={reEnableEmail}>Enable</button>
                    </div>
                  </>
                )}
              </div>
              {showDisableEmail && (
                <div className="verify-expand">
                  <p className="muted">We&apos;ll send a 6-digit code to <strong style={{ color: "var(--text)" }}>{user.email}</strong>. Enter it below to confirm disabling email verification.</p>
                  <label className="field"><span>Email code</span>
                    <input autoFocus inputMode="numeric" autoComplete="one-time-code" value={disableEmailCode} onChange={(e) => { setDisableEmailCode(e.target.value.replace(/\D/g, "").slice(0, 6)); setDisableEmailError(""); }} placeholder="6 digit code" />
                  </label>
                  {disableEmailError && <div className="inline-status error">{disableEmailError}</div>}
                  <div className="admin-actions">
                    <button className="btn-outline" disabled={sendingEmailOtp} onClick={sendDisableEmailOtp}>{sendingEmailOtp ? "Sending..." : emailOtpSent ? "Resend code" : "Send code"}</button>
                    <button className="danger" disabled={disablingEmail} onClick={confirmDisableEmail}>{disablingEmail ? "Disabling..." : "Confirm disable"}</button>
                  </div>
                </div>
              )}

              {/* 2FA row */}
              <div className={`verify-row ${user.twoFactorEnabled ? "is-enabled" : "is-disabled"}`}>
                <div className="verify-info">
                  <div className="verify-name">Two-factor authentication (2FA)</div>
                  <div className="verify-desc">Use an authenticator app (Google Authenticator, Authy, 1Password) to generate a 6-digit code at login.</div>
                </div>
                {user.twoFactorEnabled ? (
                  <>
                    <div className="verify-status enabled">Enabled</div>
                    <div className="verify-actions">
                      {!showDisable2FA
                        ? <button className="btn-outline" onClick={() => { setShowDisable2FA(true); setDisable2FACode(""); }}>Disable</button>
                        : <button className="btn-outline" onClick={() => { setShowDisable2FA(false); setDisable2FACode(""); }}>Cancel</button>}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="verify-status disabled">Disabled</div>
                    <div className="verify-actions">
                      {!show2FASetup
                        ? <button className="btn-primary" onClick={() => { setTwoFactorSecret(otpGenerateSecret()); setShow2FASetup(true); setTwoFactorCode(""); }}>Enable</button>
                        : <button className="btn-outline" onClick={() => { setShow2FASetup(false); setTwoFactorCode(""); }}>Cancel</button>}
                    </div>
                  </>
                )}
              </div>
              {show2FASetup && !user.twoFactorEnabled && (
                <div className="verify-expand">
                  <p className="muted">Scan the QR code with Google Authenticator, Authy, 1Password, or any TOTP app. Then enter the 6-digit code from the app to confirm.</p>
                  <div className="twofa-qr"><QRCodeSVG value={otpauthUri} size={180} level="M" includeMargin={true} /></div>
                  <label className="field"><span>Manual key (if you can&apos;t scan)</span><input readOnly value={twoFactorSecret} /><small className="muted">Type this key into your authenticator app.</small></label>
                  <label className="field"><span>Authenticator code</span><input value={twoFactorCode} onChange={(e) => setTwoFactorCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="6 digit code" inputMode="numeric" /></label>
                  <div className="admin-actions">
                    <button className="btn-outline" onClick={() => { setShow2FASetup(false); setTwoFactorCode(""); }}>Cancel</button>
                    <button className="btn-outline" onClick={() => setTwoFactorSecret(otpGenerateSecret())}>Regenerate key</button>
                    <button className="btn-primary" disabled={verifying2FA} onClick={enable2FA}>{verifying2FA ? "Verifying..." : "Confirm &amp; enable"}</button>
                  </div>
                </div>
              )}
              {showDisable2FA && user.twoFactorEnabled && (
                <div className="verify-expand">
                  <p className="muted">Enter a 6-digit code from your authenticator app to confirm disabling 2FA. Your account will be less secure after this.</p>
                  <label className="field"><span>Authenticator code</span><input value={disable2FACode} onChange={(e) => setDisable2FACode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="6 digit code" inputMode="numeric" /></label>
                  <div className="admin-actions">
                    <button className="btn-outline" onClick={() => { setShowDisable2FA(false); setDisable2FACode(""); }}>Cancel</button>
                    <button className="danger" disabled={disabling2FA} onClick={disable2FA}>{disabling2FA ? "Disabling..." : "Confirm disable"}</button>
                  </div>
                </div>
              )}
            </div>
          </div>
        ) : tab === "devices" ? (
          <DevicesPanel user={user} emailConfig={emailConfig} setMessage={setMessage} />
        ) : null}
        {/* v22: LogOut lives HERE — at the bottom of the Settings content on
            every tab (user request). The sidebar copy was removed. */}
        <button className="danger full" style={{ marginTop: 24 }} onClick={logout}>Log Out</button>
      </section>
    </div>
  );
}

// ---------- Devices panel (v18+) ----------
// Focused "Devices" tab. Shows:
//   • Current device  — a single highlighted card with a phone/desktop icon,
//     the device name, last-seen timestamp, and IP. The icon is picked by
//     parsing the device's user-agent (mobile / tablet → phone icon,
//     everything else → desktop icon).
//   • Other devices   — every OTHER device that has ever logged into this
//     account, each rendered as a smaller card with the same icon + name +
//     last-seen + IP.
//   • Logout all unknown devices — destructive action button. Clicking it
//     opens a confirmation dialog ("Are you sure you want to log out?"),
//     then a verification step that asks for a 2FA TOTP code (if 2FA is
//     enabled) OR an email OTP code (otherwise). On successful verification
//     the frontend calls revokeOtherDevices(), which DELETEs every session
//     and device row for this user EXCEPT the current device's.
//
// The old "Devices & sessions" tab exposed IP / fingerprint / MAC editing
// UI. The MAC editor has been removed here — the user explicitly asked for
// the tab to be "only Devices" with the layout above. The IP / fingerprint
// are still shown on each device card for context.
type DeviceKind = "phone" | "desktop";

// Classify a user-agent string as phone or desktop. Tablets (iPad, Android
// tablet) are lumped into "phone" because the user only asked for two
// icons — a phone icon (anything mobile) and a desktop icon (anything
// desktop-class).
function classifyDevice(ua: string): DeviceKind {
  const s = (ua || "").toLowerCase();
  if (!s) return "desktop";
  // iPad reports "iPad"; Android tablets report "Android" without "Mobile";
  // Safari on iPadOS 13+ reports "Macintosh" — handle all of these as
  // mobile-class devices.
  if (/ipad|iphone|ipod|android.*mobile|mobile.*android|windows phone|blackberry|opera mini|iemobile|crios|fxios/.test(s)) return "phone";
  // iPadOS 13+ masquerades as desktop Mac, but it has "Macintosh" + touch.
  if (/macintosh/.test(s) && /touch/.test(s)) return "phone";
  // Android without "Mobile" → tablet → still mobile-class.
  if (/android/.test(s) && !/mobile/.test(s)) return "phone";
  return "desktop";
}

// Inline SVG icons. The project has no icon library, so we embed the two
// glyphs we need. Stroke is `currentColor` so the icons inherit text color
// and adapt to dark/light themes automatically.
function PhoneIcon() {
  return (
    <svg className="device-icon" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="6" y="2" width="12" height="20" rx="2.5" />
      <line x1="10.5" y1="18.5" x2="13.5" y2="18.5" />
    </svg>
  );
}
function DesktopIcon() {
  return (
    <svg className="device-icon" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <line x1="8" y1="21" x2="16" y2="21" />
      <line x1="12" y1="17" x2="12" y2="21" />
    </svg>
  );
}

function DeviceIcon({ kind }: { kind: DeviceKind }) {
  return kind === "phone" ? <PhoneIcon /> : <DesktopIcon />;
}

// Friendly relative-time formatter ("just now", "5m ago", "3h ago", "2d ago",
// falls back to absolute date for anything older than 7 days).
function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "unknown";
  const t = new Date(iso).getTime();
  if (!t || Number.isNaN(t)) return "unknown";
  const diffMs = Date.now() - t;
  const sec = Math.max(0, Math.floor(diffMs / 1000));
  if (sec < 60) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day}d ago`;
  return new Date(iso).toLocaleDateString();
}

export function DevicesPanel({ user, emailConfig, setMessage }: { user: User; emailConfig: AppData["email"]; setMessage: (v: string) => void }) {
  const [devices, setDevices] = useState<UserDevice[]>([]);
  const [loading, setLoading] = useState(true);
  const [currentIp, setCurrentIp] = useState("");
  const currentFp = getDeviceFingerprint();

  // Logout-all-others flow state.
  //   step = "idle"     → button sits there
  //   step = "confirm"  → "Are you sure you want to log out?" dialog shown
  //   step = "verify"   → OTP / 2FA code input shown
  //   step = "working"  → server call in flight
  const [step, setStep] = useState<"idle" | "confirm" | "verify" | "working">("idle");
  const [code, setCode] = useState("");
  const [otpSent, setOtpSent] = useState(false);
  const [sendingOtp, setSendingOtp] = useState(false);
  const [verifyError, setVerifyError] = useState("");

  const refresh = async () => {
    setLoading(true);
    try {
      const [devs, ip] = await Promise.all([listUserDevices(user.id), getClientIp()]);
      setDevices(devs);
      setCurrentIp(ip);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { refresh(); /* eslint-disable-next-line */ }, [user.id]);

  // Split the device list into "current" (matches this browser's fingerprint)
  // and "other" (everything else). We sort each group by lastSeenAt desc so
  // the most recently active device appears first.
  const current = devices.find((d) => d.fingerprint === currentFp) || null;
  const others = devices
    .filter((d) => d.fingerprint !== currentFp)
    .sort((a, b) => {
      const ta = a.lastSeenAt ? new Date(a.lastSeenAt).getTime() : 0;
      const tb = b.lastSeenAt ? new Date(b.lastSeenAt).getTime() : 0;
      return tb - ta;
    });

  const startLogoutOthers = () => {
    setCode("");
    setVerifyError("");
    setOtpSent(false);
    setStep("confirm");
  };
  const cancelLogoutOthers = () => {
    setStep("idle");
    setCode("");
    setVerifyError("");
    setOtpSent(false);
  };

  // If the user has 2FA enabled, we ask for a TOTP code from their
  // authenticator app. Otherwise we send a one-time code to their email
  // and ask them to type it back. The choice is made once, when the user
  // advances from "confirm" → "verify".
  const use2FA = Boolean(user.twoFactorEnabled && user.twoFactorSecret);

  const advanceToVerify = async () => {
    setVerifyError("");
    setCode("");
    setStep("verify");
    // For email OTP, auto-send the code the moment the verify step appears
    // so the user doesn't have to click "Send code" first.
    if (!use2FA) {
      await sendOtpForLogout();
    }
  };

  const sendOtpForLogout = async () => {
    setSendingOtp(true);
    setVerifyError("");
    try {
      const response = await fetch("/api/email/send-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: user.email,
          purpose: "log out other devices",
          config: emailConfig,
          userAgent: typeof navigator !== "undefined" ? navigator.userAgent : ""
        })
      });
      const json = await response.json();
      if (!response.ok || !json.ok) throw new Error(json.error || "Could not send OTP email.");
      setOtpSent(true);
      setMessage(`Verification code sent to ${user.email}.`);
    } catch (error) {
      setVerifyError(error instanceof Error ? error.message : "Could not send OTP email.");
    } finally {
      setSendingOtp(false);
    }
  };

  const confirmVerification = async () => {
    const trimmed = code.trim().replace(/\D/g, "");
    if (!/^\d{6}$/.test(trimmed)) {
      setVerifyError("Enter the 6 digit code.");
      return;
    }
    setStep("working");
    setVerifyError("");
    try {
      // Step 1: verify the code (2FA TOTP or email OTP).
      if (use2FA) {
        const r = await fetch("/api/2fa/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ secret: user.twoFactorSecret, token: trimmed })
        });
        const j = await r.json();
        if (!r.ok || !j.ok) throw new Error(j.error || "Wrong authenticator code.");
      } else {
        const r = await fetch("/api/email/verify-otp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: user.email, code: trimmed })
        });
        const j = await r.json();
        if (!r.ok || !j.ok) throw new Error(j.error || "Wrong OTP.");
      }

      // Step 2: revoke every other session/device server-side.
      const result = await revokeOtherDevices(user.id);
      if (!result.ok) throw new Error(result.error || "Server could not log out other devices.");

      setMessage(result.revoked && result.revoked > 0
        ? `Logged out ${result.revoked} other device${result.revoked === 1 ? "" : "s"}.`
        : "No other devices were logged in.");
      setStep("idle");
      setCode("");
      setOtpSent(false);
      await refresh();
    } catch (error) {
      setVerifyError(error instanceof Error ? error.message : "Verification failed.");
      setStep("verify");
    }
  };

  return (
    <div className="settings-card">
      <h2>Devices</h2>
      <p className="muted" style={{ fontSize: 12, marginBottom: 16 }}>
        Every time you log in, we record the device and its last-seen time.
        If you see a device you don't recognise, log it out below — the
        current device stays signed in.
      </p>

      {/* ─── Current device ─────────────────────────────────────── */}
      <h3 className="settings-subheading">Current device</h3>
      {loading ? (
        <p className="muted">Loading...</p>
      ) : current ? (
        <div className="device-card device-card-current">
          <div className="device-card-icon">
            <DeviceIcon kind={classifyDevice(current.userAgent)} />
          </div>
          <div className="device-card-body">
            <div className="device-card-name">
              {current.deviceName || "Unknown device"}
              <span className="device-card-badge">This device</span>
            </div>
            <div className="device-card-meta">
              <span>Last seen: <strong>{relativeTime(current.lastSeenAt)}</strong></span>
              <span>IP: <strong>{current.ip || currentIp || "unknown"}</strong></span>
            </div>
          </div>
        </div>
      ) : (
        <div className="device-card device-card-current">
          <div className="device-card-icon"><DeviceIcon kind={classifyDevice(navigator.userAgent)} /></div>
          <div className="device-card-body">
            <div className="device-card-name">This device isn't registered yet</div>
            <div className="device-card-meta">
              <span>Log out and back in to register it. Your IP: <strong>{currentIp || "unknown"}</strong></span>
            </div>
          </div>
        </div>
      )}

      {/* ─── Other devices ─────────────────────────────────────── */}
      <h3 className="settings-subheading">Other devices</h3>
      {loading ? (
        <p className="muted">Loading...</p>
      ) : others.length === 0 ? (
        <p className="muted" style={{ fontSize: 12 }}>No other devices have logged into your account.</p>
      ) : (
        <div className="device-list">
          {others.map((d) => (
            <div key={d.id} className="device-card">
              <div className="device-card-icon">
                <DeviceIcon kind={classifyDevice(d.userAgent)} />
              </div>
              <div className="device-card-body">
                <div className="device-card-name">{d.deviceName || "Unknown device"}</div>
                <div className="device-card-meta">
                  <span>Last seen: <strong>{relativeTime(d.lastSeenAt)}</strong></span>
                  <span>IP: <strong>{d.ip || "unknown"}</strong></span>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ─── Logout all unknown devices ────────────────────────── */}
      <div className="device-logout-all">
        <button
          className="danger full"
          disabled={loading || step === "working" || others.length === 0}
          onClick={startLogoutOthers}
          title={others.length === 0 ? "No other devices to log out" : "Log out every other device that has access to your account"}
        >
          {others.length === 0
            ? "No other devices to log out"
            : `Log out all unknown devices${others.length > 0 ? ` (${others.length})` : ""}`}
        </button>
      </div>

      {/* ─── Confirmation + verification modal ─────────────────── */}
      {step !== "idle" && (
        <div className="modal-overlay" onClick={step === "working" ? undefined : cancelLogoutOthers}>
          <div className="modal device-logout-modal" onClick={(e) => e.stopPropagation()}>
            {step === "confirm" && (
              <>
                <h2 style={{ fontSize: 20, marginBottom: 10 }}>Are you sure you want to log out?</h2>
                <p className="muted" style={{ marginBottom: 18, lineHeight: 1.5 }}>
                  This will sign out <strong style={{ color: "var(--text)" }}>{others.length}</strong> other
                  device{others.length === 1 ? "" : "s"} from your account. They will need to sign in again
                  with your password. <strong style={{ color: "var(--text)" }}>This device will stay signed in.</strong>
                </p>
                <div className="admin-actions" style={{ justifyContent: "flex-end" }}>
                  <button className="btn-outline" onClick={cancelLogoutOthers}>Cancel</button>
                  <button className="danger" onClick={advanceToVerify}>Confirm</button>
                </div>
              </>
            )}

            {step === "verify" && (
              <>
                <h2 style={{ fontSize: 20, marginBottom: 10 }}>Verify it's you</h2>
                <p className="muted" style={{ marginBottom: 14, lineHeight: 1.5 }}>
                  {use2FA
                    ? "Enter the 6 digit code from your authenticator app to confirm."
                    : otpSent
                      ? `We sent a 6 digit code to ${user.email}. Enter it below to confirm.`
                      : "We'll send a 6 digit code to your email to confirm."}
                </p>
                <label className="field">
                  <span>{use2FA ? "Authenticator code" : "Email code"}</span>
                  <input
                    autoFocus
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={code}
                    onChange={(e) => { setCode(e.target.value.replace(/\D/g, "").slice(0, 6)); setVerifyError(""); }}
                    placeholder="6 digit code"
                  />
                </label>
                {verifyError && <div className="inline-status error" style={{ marginBottom: 12 }}>{verifyError}</div>}
                <div className="admin-actions" style={{ justifyContent: "space-between" }}>
                  {!use2FA ? (
                    <button className="btn-outline" disabled={sendingOtp} onClick={sendOtpForLogout}>
                      {sendingOtp ? "Sending..." : otpSent ? "Resend code" : "Send code"}
                    </button>
                  ) : <span />}
                  <div style={{ display: "flex", gap: 10 }}>
                    <button className="btn-outline" onClick={cancelLogoutOthers}>Cancel</button>
                    <button className="danger" onClick={confirmVerification}>Confirm log out</button>
                  </div>
                </div>
              </>
            )}

            {step === "working" && (
              <div style={{ textAlign: "center", padding: "24px 0" }}>
                <p className="muted">Logging out other devices...</p>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
