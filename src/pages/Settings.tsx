import { useEffect, useMemo, useState } from "react";
import { generateSecret as otpGenerateSecret, verify as otpVerify } from "otplib";
import { QRCodeSVG } from "qrcode.react";
import type { AppData, User, UserDevice } from "../types";
import {
  gravatar, sha256, listUserDevices, getClientIp, updateDeviceMac, getDeviceFingerprint,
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
      const response = await fetch("/api/email/send-otp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, purpose: "email verification", config: emailConfig }) });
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

  return (
    <div className="settings-layout">
      <aside className="settings-sidebar">
        <h1>Settings</h1>
        <button className={tab === "account" ? "active" : ""} onClick={() => setTab("account")}>Account info</button>
        <button className={tab === "security" ? "active" : ""} onClick={() => setTab("security")}>Security info</button>
        <button className={tab === "devices" ? "active" : ""} onClick={() => setTab("devices")}>Devices & sessions</button>
        {isAdmin && <button onClick={() => go("admin")}>Admin panel</button>}
        <button className="danger-link" onClick={logout}>LogOut</button>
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

            {/* Change password section */}
            <h3 className="settings-subheading">Change password</h3>
            <label className="field"><span>Current password</span><input type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} /></label>
            <label className="field"><span>New password</span><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} /></label>
            <label className="field"><span>Confirm password</span><input type="password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} /></label>
            {passwordStatus.msg && (
              <div className={passwordStatus.type === "success" ? "inline-status success" : "inline-status error"}>{passwordStatus.msg}</div>
            )}
            <button className="btn-primary full" onClick={changePassword}>Change password</button>

            {/* Change email section */}
            <h3 className="settings-subheading">Change email</h3>
            <label className="field"><span>Email</span><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
            <div className="settings-static-row"><span>Email verification</span><strong>{user.emailVerified ? "Verified" : "Not verified"}</strong></div>
            <div className="settings-inline-actions">
              <button className="btn-outline" onClick={sendEmailCode}>Send code</button>
              <input value={emailCode} onChange={(e) => setEmailCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="Email code" />
              <button className="btn-primary" onClick={verifyEmail}>Verify email</button>
            </div>

            {/* 2FA section */}
            <h3 className="settings-subheading">Two-factor authentication (2FA)</h3>
            {user.twoFactorEnabled ? (
              <div className="twofa-enabled-box">
                <div className="settings-static-row"><span>2FA status</span><strong style={{ color: "var(--accent)" }}>Enabled</strong></div>
                <p className="muted">Your account is protected with TOTP 2FA. You will be asked for a 6-digit code at login.</p>
                {!showDisable2FA ? (
                  <button className="danger" onClick={() => setShowDisable2FA(true)}>Disable 2FA</button>
                ) : (
                  <div className="twofa-disable-box">
                    <p className="muted">Enter a 6-digit code from your authenticator app to confirm disabling 2FA.</p>
                    <label className="field"><span>Authenticator code</span><input value={disable2FACode} onChange={(e) => setDisable2FACode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="6 digit code" /></label>
                    <div className="admin-actions">
                      <button className="btn-outline" onClick={() => { setShowDisable2FA(false); setDisable2FACode(""); }}>Cancel</button>
                      <button className="danger" disabled={disabling2FA} onClick={disable2FA}>{disabling2FA ? "Disabling..." : "Confirm disable"}</button>
                    </div>
                  </div>
                )}
              </div>
            ) : !show2FASetup ? (
              <button className="btn-primary" onClick={() => { setTwoFactorSecret(otpGenerateSecret()); setShow2FASetup(true); }}>Enable 2FA</button>
            ) : (
              <div className="twofa-setup-box">
                <p className="muted">Scan the QR code with Google Authenticator, Authy, 1Password, or any TOTP app. Then enter the 6-digit code from the app to confirm.</p>
                <div className="twofa-qr"><QRCodeSVG value={otpauthUri} size={180} level="M" includeMargin={true} /></div>
                <label className="field"><span>Manual key (if you can't scan)</span><input readOnly value={twoFactorSecret} /><small className="muted">Type this key into your authenticator app.</small></label>
                <label className="field"><span>Authenticator code</span><input value={twoFactorCode} onChange={(e) => setTwoFactorCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="6 digit code" /></label>
                <div className="admin-actions">
                  <button className="btn-outline" onClick={() => { setShow2FASetup(false); setTwoFactorCode(""); }}>Cancel</button>
                  <button className="btn-outline" onClick={() => setTwoFactorSecret(otpGenerateSecret())}>Regenerate key</button>
                  <button className="btn-primary" disabled={verifying2FA} onClick={enable2FA}>{verifying2FA ? "Verifying..." : "Confirm & enable"}</button>
                </div>
              </div>
            )}

            <button className="danger full" style={{ marginTop: 24 }} onClick={logout}>LogOut</button>
          </div>
        ) : tab === "devices" ? (
          <DevicesPanel user={user} setMessage={setMessage} />
        ) : null}
      </section>
    </div>
  );
}

// ---------- Devices & sessions panel (v12+) ----------
// Shows every device that has ever logged into this account, with its IP,
// MAC, browser/OS, and last-seen timestamp. Also lets the user type in
// their MAC address manually (browsers cannot read MAC addresses).
export function DevicesPanel({ user, setMessage }: { user: User; setMessage: (v: string) => void }) {
  const [devices, setDevices] = useState<UserDevice[]>([]);
  const [loading, setLoading] = useState(true);
  const [currentIp, setCurrentIp] = useState("");
  const [macInput, setMacInput] = useState("");
  const [savingMac, setSavingMac] = useState(false);
  const currentFp = getDeviceFingerprint();

  const refresh = async () => {
    setLoading(true);
    try {
      const [devs, ip] = await Promise.all([listUserDevices(user.id), getClientIp()]);
      setDevices(devs);
      setCurrentIp(ip);
      // Pre-fill the MAC input with whatever's saved on the current device.
      const current = devs.find((d) => d.fingerprint === currentFp);
      if (current && current.mac && current.mac !== "hidden-by-browser") {
        setMacInput(current.mac);
      }
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { refresh(); /* eslint-disable-next-line */ }, [user.id]);

  const saveMac = async () => {
    const mac = macInput.trim();
    if (!mac) { setMessage("Enter a MAC address first."); return; }
    if (!/^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/.test(mac)) {
      setMessage("MAC address format: XX:XX:XX:XX:XX:XX or XX-XX-XX-XX-XX-XX");
      return;
    }
    setSavingMac(true);
    const ok = await updateDeviceMac(user.id, mac);
    setSavingMac(false);
    if (ok) {
      setMessage("MAC address saved.");
      refresh();
    } else {
      setMessage("Could not save MAC address. Is the server connected to data.db?");
    }
  };

  return (
    <div className="settings-card">
      <h2>Devices & sessions</h2>
      <p className="muted" style={{ fontSize: 12, marginBottom: 16 }}>
        Every time you log in, we record the device, IP, and (if you type it
        below) the MAC address. This list is stored in data.db and survives
        rehosts — if you rehost the site with the same database, all your
        logged-in devices stay logged in.
      </p>

      <div className="settings-static-row" style={{ marginBottom: 8 }}>
        <span>Your current IP (as seen by the server)</span>
        <strong>{currentIp || "unknown"}</strong>
      </div>
      <div className="settings-static-row" style={{ marginBottom: 16 }}>
        <span>This browser's fingerprint</span>
        <strong style={{ fontFamily: "monospace", fontSize: 12 }}>{currentFp}</strong>
      </div>

      <h3 className="settings-subheading">Set this device's MAC address</h3>
      <p className="muted" style={{ fontSize: 11, marginBottom: 8 }}>
        Browsers cannot read MAC addresses automatically. If you want your
        MAC recorded, find it (e.g. <code>ipconfig /all</code> on Windows,
        <code>ifconfig</code> on macOS/Linux) and type it here. It will be
        saved against this device row only.
      </p>
      <div className="settings-inline-actions">
        <input
          value={macInput}
          onChange={(e) => setMacInput(e.target.value)}
          placeholder="00:1A:2B:3C:4D:5E"
          style={{ fontFamily: "monospace" }}
        />
        <button className="btn-primary" disabled={savingMac} onClick={saveMac}>
          {savingMac ? "Saving..." : "Save MAC"}
        </button>
      </div>

      <h3 className="settings-subheading" style={{ marginTop: 24 }}>All devices that have logged in</h3>
      {loading ? (
        <p className="muted">Loading...</p>
      ) : devices.length === 0 ? (
        <p className="muted">No devices recorded yet. Log out and log back in to register this device.</p>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {devices.map((d) => (
            <div key={d.id} className="admin-panel" style={{ padding: 12, background: d.fingerprint === currentFp ? "rgba(74,222,128,0.08)" : undefined }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                <strong>{d.deviceName || "Unknown device"}</strong>
                {d.fingerprint === currentFp && <span style={{ fontSize: 11, color: "var(--accent)", fontWeight: 700 }}>THIS DEVICE</span>}
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 8, fontSize: 12 }}>
                <div><span className="muted">IP: </span><strong style={{ fontFamily: "monospace" }}>{d.ip || "unknown"}</strong></div>
                <div><span className="muted">MAC: </span><strong style={{ fontFamily: "monospace" }}>{d.mac || "hidden-by-browser"}</strong></div>
                <div><span className="muted">Last seen: </span><strong>{d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString() : "unknown"}</strong></div>
                <div><span className="muted">First login: </span><strong>{d.createdAt ? new Date(d.createdAt).toLocaleString() : "unknown"}</strong></div>
              </div>
              <div style={{ marginTop: 8, fontSize: 11 }} className="muted">
                Fingerprint: <code style={{ fontFamily: "monospace" }}>{d.fingerprint || "-"}</code>
              </div>
              {d.userAgent && (
                <div style={{ marginTop: 4, fontSize: 11, wordBreak: "break-all" }} className="muted">
                  User agent: <code style={{ fontFamily: "monospace" }}>{d.userAgent}</code>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
