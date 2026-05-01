const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { getDb, systemLog } = require('../models/database');
const { requireAuth } = require('../middleware/auth');

// ─── TOTP helpers (no external lib needed) ───────────────────────────────────
function base32Encode(buf) {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let out = '';
  for (let i = 0; i < buf.length; i += 5) {
    const b = [buf[i]||0, buf[i+1]||0, buf[i+2]||0, buf[i+3]||0, buf[i+4]||0];
    out += alpha[(b[0]>>3)&31] + alpha[((b[0]<<2)|(b[1]>>6))&31] +
           alpha[(b[1]>>1)&31] + alpha[((b[1]<<4)|(b[2]>>4))&31] +
           alpha[((b[2]<<1)|(b[3]>>7))&31] + alpha[(b[3]>>2)&31] +
           alpha[((b[3]<<3)|(b[4]>>5))&31] + alpha[b[4]&31];
  }
  return out.replace(/A+$/, '');
}

function base32Decode(s) {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  s = s.toUpperCase().replace(/=+$/, '');
  const buf = Buffer.alloc(Math.floor(s.length * 5 / 8));
  let bits = 0, val = 0, idx = 0;
  for (const c of s) {
    val = (val << 5) | alpha.indexOf(c);
    bits += 5;
    if (bits >= 8) { bits -= 8; buf[idx++] = (val >> bits) & 255; }
  }
  return buf;
}

function generateTOTP(secret) {
  const key = base32Decode(secret);
  const time = Buffer.alloc(8);
  const t = Math.floor(Date.now() / 1000 / 30);
  time.writeBigUInt64BE(BigInt(t));
  const hmac = crypto.createHmac('sha1', key).update(time).digest();
  const offset = hmac[hmac.length-1] & 0xf;
  const code = ((hmac.readUInt32BE(offset) & 0x7fffffff) % 1000000).toString().padStart(6,'0');
  return code;
}

function verifyTOTP(secret, token) {
  const key = base32Decode(secret);
  const t = Math.floor(Date.now() / 1000 / 30);
  for (let d = -1; d <= 1; d++) {
    const time = Buffer.alloc(8);
    time.writeBigUInt64BE(BigInt(t + d));
    const hmac = crypto.createHmac('sha1', key).update(time).digest();
    const offset = hmac[hmac.length-1] & 0xf;
    const code = ((hmac.readUInt32BE(offset) & 0x7fffffff) % 1000000).toString().padStart(6,'0');
    if (code === String(token).replace(/\s/g,'')) return true;
  }
  return false;
}

// ─── EMAIL helper (logs to console if no SMTP configured) ────────────────────
async function sendEmail(to, subject, html) {
  const smtpHost = process.env.SMTP_HOST;
  if (!smtpHost) {
    console.log(`[EMAIL] To: ${to} | Subject: ${subject}`);
    console.log(`[EMAIL] Body: ${html.replace(/<[^>]+>/g,'').substring(0,200)}`);
    return true;
  }
  // If SMTP env vars are set, use nodemailer
  try {
    const nodemailer = require('nodemailer');
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: parseInt(process.env.SMTP_PORT||'587'),
      secure: process.env.SMTP_SECURE==='true',
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    });
    await transporter.sendMail({ from: process.env.SMTP_FROM||process.env.SMTP_USER, to, subject, html });
    return true;
  } catch(e) {
    console.error('[EMAIL ERROR]', e.message);
    return false;
  }
}

// ─── 2FA SETUP ────────────────────────────────────────────────────────────────
router.get('/settings/security', requireAuth, (req, res) => {
  const db = getDb();
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.session.userId);
  res.render('pages/security-settings', {
    title: 'Security Settings', user,
    qrCode: null, tempSecret: null,
    smtpConfigured: !!process.env.SMTP_HOST,
    messages: req.flash()
  });
});

router.post('/settings/security/2fa/setup', requireAuth, (req, res) => {
  const db = getDb();
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.session.userId);
  // Generate new secret
  const secret = base32Encode(crypto.randomBytes(20)).substring(0,32);
  const issuer = 'AniSaw';
  const otpUrl = `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(user.email)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
  // QR code as Google Charts URL
  const qrCode = `https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(otpUrl)}`;
  // Store temp secret in session
  req.session.temp2faSecret = secret;
  res.render('pages/security-settings', { title: 'Security Settings', user, qrCode, tempSecret: secret, smtpConfigured: !!process.env.SMTP_HOST, messages: req.flash() });
});

router.post('/settings/security/2fa/verify', requireAuth, (req, res) => {
  const { otp_code } = req.body;
  const secret = req.session.temp2faSecret;
  if (!secret) { req.flash('error', 'Setup session expired. Try again.'); return res.redirect('/settings/security'); }
  if (!verifyTOTP(secret, otp_code)) { req.flash('error', 'Wrong code. Try again.'); return res.redirect('/settings/security'); }
  const db = getDb();
  db.prepare('UPDATE users SET two_fa_secret=?,two_fa_enabled=1 WHERE id=?').run(secret, req.session.userId);
  delete req.session.temp2faSecret;
  systemLog(db,'info',`2FA enabled for user ${req.session.userId}`);
  req.flash('success', '✅ Two-Factor Authentication enabled!');
  res.redirect('/settings/security');
});

router.post('/settings/security/2fa/disable', requireAuth, (req, res) => {
  const { password } = req.body;
  const db = getDb();
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.session.userId);
  if (!bcrypt.compareSync(password, user.password_hash)) { req.flash('error', 'Wrong password.'); return res.redirect('/settings/security'); }
  db.prepare('UPDATE users SET two_fa_secret=\'\',two_fa_enabled=0 WHERE id=?').run(req.session.userId);
  systemLog(db,'info',`2FA disabled for user ${req.session.userId}`);
  req.flash('success', '2FA has been disabled.');
  res.redirect('/settings/security');
});

// ─── 2FA VERIFY AT LOGIN ──────────────────────────────────────────────────────
router.get('/auth/2fa', (req, res) => {
  if (!req.session.pending2faUserId) return res.redirect('/auth/login');
  res.render('auth/2fa', { title: 'Two-Factor Authentication', messages: req.flash() });
});

router.post('/auth/2fa', (req, res) => {
  const { otp_code } = req.body;
  const userId = req.session.pending2faUserId;
  if (!userId) return res.redirect('/auth/login');
  const db = getDb();
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(userId);
  if (!user) return res.redirect('/auth/login');
  if (!verifyTOTP(user.two_fa_secret, otp_code)) {
    req.flash('error', 'Invalid code. Please try again.');
    return res.redirect('/auth/2fa');
  }
  // Complete login
  req.session.userId = user.id;
  req.session.username = user.username;
  req.session.isAdmin = user.is_admin === 1;
  delete req.session.pending2faUserId;
  systemLog(db,'info',`2FA verified: ${user.username}`);
  res.redirect(req.session.returnTo || '/');
  delete req.session.returnTo;
});

// ─── EMAIL VERIFICATION ───────────────────────────────────────────────────────
router.get('/auth/verify-email', async (req, res) => {
  const { token } = req.query;
  if (!token) return res.redirect('/');
  const db = getDb();
  const user = db.prepare('SELECT * FROM users WHERE email_verify_token=?').get(token);
  if (!user) { req.flash('error', 'Invalid or expired verification link.'); return res.redirect('/auth/login'); }
  const expires = new Date(user.email_verify_expires);
  if (expires < new Date()) { req.flash('error', 'Verification link expired. Request a new one.'); return res.redirect('/settings/security'); }
  db.prepare('UPDATE users SET is_verified=1,email_verify_token=\'\',email_verify_expires=\'\' WHERE id=?').run(user.id);
  systemLog(db,'info',`Email verified: ${user.username}`);
  req.flash('success', '✅ Email verified successfully!');
  res.redirect('/');
});

router.post('/auth/resend-verification', requireAuth, async (req, res) => {
  const db = getDb();
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.session.userId);
  if (user.is_verified) { req.flash('info','Email already verified.'); return res.redirect('/settings/security'); }
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 24*60*60*1000).toISOString();
  db.prepare('UPDATE users SET email_verify_token=?,email_verify_expires=? WHERE id=?').run(token, expires, user.id);
  const host = req.get('host');
  const link = `${req.protocol}://${host}/auth/verify-email?token=${token}`;
  await sendEmail(user.email, 'Verify your AniSaw email',
    `<h2>Verify your email</h2><p>Click below to verify your AniSaw account:</p><a href="${link}" style="background:#3b82f6;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;display:inline-block">Verify Email</a><p>Link expires in 24 hours.</p><p>Or copy: ${link}</p>`);
  req.flash('success', 'Verification email sent! Check your inbox (and spam folder).');
  res.redirect('/settings/security');
});

// ─── LOGIN ALERTS ─────────────────────────────────────────────────────────────
async function sendLoginAlert(user, req) {
  if (!user.login_alert_email) return;
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || 'Unknown';
  const ua = req.headers['user-agent'] || 'Unknown';
  const device = ua.includes('Mobile') ? 'Mobile' : 'Desktop';
  const browser = ua.includes('Chrome') ? 'Chrome' : ua.includes('Firefox') ? 'Firefox' : ua.includes('Safari') ? 'Safari' : 'Browser';
  await sendEmail(user.email, '⚠️ New login to your AniSaw account',
    `<h2>New Login Detected</h2>
     <p>Someone just logged in to your AniSaw account.</p>
     <table style="border-collapse:collapse;width:100%">
       <tr><td style="padding:8px;border-bottom:1px solid #eee"><strong>Time</strong></td><td style="padding:8px;border-bottom:1px solid #eee">${new Date().toLocaleString()}</td></tr>
       <tr><td style="padding:8px;border-bottom:1px solid #eee"><strong>IP</strong></td><td style="padding:8px;border-bottom:1px solid #eee">${ip}</td></tr>
       <tr><td style="padding:8px;border-bottom:1px solid #eee"><strong>Device</strong></td><td style="padding:8px;border-bottom:1px solid #eee">${device} · ${browser}</td></tr>
     </table>
     <p>If this wasn't you, <a href="${req.protocol}://${req.get('host')}/settings/sessions">revoke this session</a> immediately.</p>`);
}

// Save login alert preference
router.post('/settings/security/alerts', requireAuth, (req, res) => {
  const alertOn = req.body.login_alert_email ? 1 : 0;
  getDb().prepare('UPDATE users SET login_alert_email=? WHERE id=?').run(alertOn, req.session.userId);
  req.flash('success', 'Login alert settings saved.');
  res.redirect('/settings/security');
});

module.exports = { router, verifyTOTP, sendEmail, sendLoginAlert };
