import http from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, GatewayIntentBits } from "discord.js";
import nodemailer from "nodemailer";
import { createClient } from "@libsql/client";
import { verify as otpVerify } from "otplib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..", "dist");
const port = Number(process.env.PORT || 8080);

// Turso connection config is stored in a small local file (turso-config.json).
// Only the URL + token + quota live here. All actual app data lives in Turso.
// FIX: Support TURSO_CONFIG_PATH env var so the config file can be stored on a
// persistent volume (e.g. in Docker). Falls back to the project root as before.
const tursoConfigFile = process.env.TURSO_CONFIG_PATH
  ? path.resolve(process.env.TURSO_CONFIG_PATH)
  : path.resolve(__dirname, "..", "turso-config.json");

let discordStatus = "Offline";
let discordClient = null;
const otpStore = new Map();

// ---------- Turso client management ----------

let tursoClient = null;
let currentTursoUrl = "";
let currentTursoToken = "";

const DEFAULT_QUOTA_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB default (Turso Free plan total storage)

async function readTursoConfig() {
  // Precedence: env vars (from .env or hosting dashboard) > local config file > defaults.
  // Env vars always win so that putting credentials in .env is sufficient and permanent.
  const envUrl   = (process.env.TURSO_URL   || "").trim();
  const envToken = (process.env.TURSO_TOKEN || "").trim();
  const envQuota = Number(process.env.TURSO_QUOTA_BYTES || 0);

  let fileUrl = "", fileToken = "", fileQuota = 0;
  if (existsSync(tursoConfigFile)) {
    try {
      const parsed = JSON.parse(await readFile(tursoConfigFile, "utf8"));
      fileUrl   = parsed.tursoUrl   || "";
      fileToken = parsed.tursoToken || "";
      fileQuota = Number(parsed.totalQuotaBytes || 0);
    } catch { /* corrupt file — ignore */ }
  }

  return {
    tursoUrl:        envUrl   || fileUrl   || "",
    tursoToken:      envToken || fileToken || "",
    totalQuotaBytes: envQuota || fileQuota || DEFAULT_QUOTA_BYTES
  };
}

async function writeTursoConfig(cfg) {
  await mkdir(path.dirname(tursoConfigFile), { recursive: true });
  await writeFile(tursoConfigFile, JSON.stringify(cfg, null, 2), "utf8");
}

async function getTursoClient() {
  const cfg = await readTursoConfig();
  if (!cfg.tursoUrl) return null;
  const tokenKey = cfg.tursoToken || "";
  if (tursoClient && currentTursoUrl === cfg.tursoUrl && currentTursoToken === tokenKey) {
    return tursoClient;
  }
  if (tursoClient) {
    try { await tursoClient.close(); } catch {}
  }
  tursoClient = createClient({
    url: cfg.tursoUrl,
    authToken: cfg.tursoToken || undefined
  });
  currentTursoUrl = cfg.tursoUrl;
  currentTursoToken = tokenKey;
  await initTursoSchema(tursoClient);
  return tursoClient;
}

async function initTursoSchema(client) {
  await client.execute(`
    CREATE TABLE IF NOT EXISTS appdata (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      data TEXT NOT NULL,
      bytes INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `);
}

async function pingTurso() {
  try {
    const client = await getTursoClient();
    if (!client) return { connected: false, error: "No Turso URL configured." };
    const start = Date.now();
    await client.execute("SELECT 1");
    return { connected: true, latencyMs: Date.now() - start };
  } catch (err) {
    return { connected: false, error: err?.message || "Turso connection failed." };
  }
}

async function readStoredData() {
  const client = await getTursoClient();
  if (!client) throw new Error("No Turso URL configured.");
  const result = await client.execute("SELECT data FROM appdata WHERE id = 1");
  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  const text = typeof row.data === "string" ? row.data : String(row.data || "");
  return JSON.parse(text);
}

async function writeStoredData(data) {
  const client = await getTursoClient();
  if (!client) throw new Error("No Turso URL configured.");
  const text = JSON.stringify(data);
  const bytes = Buffer.byteLength(text, "utf8");
  const now = new Date().toISOString();
  await client.execute({
    sql: `INSERT INTO appdata (id, data, bytes, updated_at) VALUES (1, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET data = excluded.data, bytes = excluded.bytes, updated_at = excluded.updated_at`,
    args: [text, bytes, now]
  });
  return bytes;
}

async function getDbStats() {
  const cfg = await readTursoConfig();
  const ping = await pingTurso();
  if (!ping.connected) {
    return {
      connected: false,
      error: ping.error,
      usedBytes: 0,
      totalBytes: cfg.totalQuotaBytes,
      availableBytes: cfg.totalQuotaBytes,
      animeBytes: 0,
      userBytes: 0,
      siteBytes: 0,
      animeCount: 0,
      userCount: 0,
      episodeCount: 0,
      sourceCount: 0,
      collectionCount: 0,
      newsCount: 0,
      updatedAt: null
    };
  }
  try {
    const client = await getTursoClient();
    const result = await client.execute("SELECT data, bytes, updated_at FROM appdata WHERE id = 1");
    if (result.rows.length === 0) {
      return {
        connected: true,
        latencyMs: ping.latencyMs,
        usedBytes: 0,
        totalBytes: cfg.totalQuotaBytes,
        availableBytes: cfg.totalQuotaBytes,
        animeBytes: 0,
        userBytes: 0,
        siteBytes: 0,
        animeCount: 0,
        userCount: 0,
        episodeCount: 0,
        sourceCount: 0,
        collectionCount: 0,
        newsCount: 0,
        updatedAt: null
      };
    }
    const row = result.rows[0];
    const text = typeof row.data === "string" ? row.data : String(row.data || "");
    const data = JSON.parse(text);
    const animeBytes = Buffer.byteLength(JSON.stringify({ animes: data.animes ?? [], collections: data.collections ?? [] }), "utf8");
    const userBytes = Buffer.byteLength(JSON.stringify({ users: data.users ?? [], unlocks: data.unlocks ?? [] }), "utf8");
    const siteBytes = Buffer.byteLength(JSON.stringify({
      settings: data.settings ?? {},
      ai: data.ai ?? {},
      ads: data.ads ?? {},
      database: data.database ?? {},
      discord: data.discord ?? {},
      email: data.email ?? {},
      apiKeys: data.apiKeys ?? [],
      adAnalytics: data.adAnalytics ?? {},
      adLogs: data.adLogs ?? [],
      auditLogs: data.auditLogs ?? [],
      news: data.news ?? []
    }), "utf8");
    const usedBytes = Number(row.bytes) || Buffer.byteLength(text, "utf8");
    const episodeCount = (data.animes ?? []).flatMap((a) => a.seasons ?? []).flatMap((s) => s.parts ?? []).flatMap((p) => p.episodes ?? []).length;
    const sourceCount = (data.animes ?? []).flatMap((a) => a.seasons ?? []).flatMap((s) => s.parts ?? []).flatMap((p) => p.episodes ?? []).flatMap((e) => e.sources ?? []).length;
    return {
      connected: true,
      latencyMs: ping.latencyMs,
      usedBytes,
      totalBytes: cfg.totalQuotaBytes,
      availableBytes: Math.max(0, cfg.totalQuotaBytes - usedBytes),
      animeBytes,
      userBytes,
      siteBytes,
      animeCount: (data.animes ?? []).length,
      userCount: (data.users ?? []).length,
      episodeCount,
      sourceCount,
      collectionCount: (data.collections ?? []).length,
      newsCount: (data.news ?? []).length,
      updatedAt: row.updated_at || null
    };
  } catch (err) {
    return {
      connected: false,
      error: err?.message || "Failed to read stats.",
      usedBytes: 0,
      totalBytes: cfg.totalQuotaBytes,
      availableBytes: cfg.totalQuotaBytes,
      animeBytes: 0,
      userBytes: 0,
      siteBytes: 0,
      animeCount: 0,
      userCount: 0,
      episodeCount: 0,
      sourceCount: 0,
      collectionCount: 0,
      newsCount: 0,
      updatedAt: null
    };
  }
}

// ---------- Helpers ----------

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg"
};

function discordMessage(config, sample = {}) {
  const shouldMention =
    sample.type === "anime"
      ? config.mentionRoleOnAnime
      : config.mentionRoleOnEpisode;

  const role =
    shouldMention && config.roleId ? `<@&${config.roleId}>` : "";

  return String(config.messageTemplate || "{animename} episode {episode} just released")
    .replaceAll("{role}", role)
    .replaceAll("{animename}", sample.animeName || "Test Anime")
    .replaceAll("{episodename}", sample.episodeName || "Test Episode")
    .replaceAll("{episode}", String(sample.episodeNumber || 1))
    .replaceAll("{episodenumber}", String(sample.episodeNumber || 1))
    .replaceAll("{season}", String(sample.season || 1))
    .replaceAll("{url}", sample.url || "https://example.com/watch/test");
}

function discordEmbed(config, sample = {}) {
  const title =
    sample.type === "anime"
      ? `New anime: ${sample.animeName || "Test Anime"}`
      : `${sample.animeName || "Test Anime"} episode ${sample.episodeNumber || 1}`;

  return {
    title,
    description: sample.episodeName || config.bio || "New release is now available.",
    color:
      Number.parseInt(
        String(config.embedColor || "#4ade80").replace("#", ""),
        16
      ) || 4902528,
    url: sample.url || undefined,
    image:
      config.includePoster && sample.poster
        ? { url: sample.poster }
        : undefined,
    footer: config.bio ? { text: config.bio } : undefined
  };
}

async function closeDiscordClient() {
  if (discordClient) {
    await discordClient.destroy();
    discordClient = null;
  }
  discordStatus = "Offline";
}

async function startDiscordClient(config) {
  await closeDiscordClient();

  discordStatus = "Connecting to Discord...";

  const client = new Client({
    intents: [GatewayIntentBits.Guilds]
  });

  discordClient = client;

  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          "Discord login timed out. Check token, intents, and network."
        )
      );
    }, 15000);

    client.once("ready", () => {
      clearTimeout(timer);
      resolve();
    });

    client.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  client.once("ready", async () => {
    discordStatus =
      `Online as ${client.user?.tag || client.user?.username || "Discord bot"}`;

    const status = ["online", "idle", "dnd", "invisible"].includes(
      config.botStatus
    )
      ? config.botStatus
      : "online";

    try {
      client.user?.setPresence({
        status,
        activities: []
      });
    } catch (err) {
      console.log("Presence error:", err);
    }
  });

  await client.login(config.botToken);
  await ready;

  return client;
}

async function sendDiscordMessage(config, sample = {}) {
  if (!discordClient?.isReady()) {
    await startDiscordClient(config);
  }

  if (!discordClient?.isReady()) {
    throw new Error("Discord bot is not online.");
  }

  const channel = await discordClient.channels.fetch(config.channelId);

  if (!channel || !channel.isTextBased()) {
    throw new Error("Channel ID must point to a text channel.");
  }

  const content = discordMessage(config, sample);

  await channel.send({
    content,
    allowedMentions: { parse: ["roles"] },
    embeds: config.includePoster ? [discordEmbed(config, sample)] : []
  });
}

async function sendOtpEmail(config, email, purpose = "verification") {
  if (!config?.enabled || !config?.smtpHost || !config?.smtpUser || !config?.smtpPassword) {
    throw new Error("Email SMTP is not configured.");
  }
  const code = String(Math.floor(100000 + Math.random() * 900000));
  otpStore.set(email.toLowerCase(), { code, expiresAt: Date.now() + 5 * 60 * 1000, purpose });
  const transporter = nodemailer.createTransport({
    host: config.smtpHost,
    port: Number(config.smtpPort || 587),
    secure: Number(config.smtpPort) === 465,
    auth: { user: config.smtpUser, pass: config.smtpPassword }
  });
  await transporter.sendMail({
    from: config.fromEmail || config.smtpUser,
    to: email,
    subject: `AniSaw ${purpose} OTP`,
    text: `Your AniSaw OTP is ${code}. It expires in 5 minutes.`,
    html: `<div style="font-family:Arial,sans-serif;background:#050505;color:#fff;padding:24px"><h2>AniSaw verification</h2><p>Your OTP is:</p><div style="font-size:28px;font-weight:800;letter-spacing:6px">${code}</div><p>This code expires in 5 minutes.</p></div>`
  });
}

// ---------- HTTP server ----------

const server = http.createServer(async (req, res) => {
  // Always CORS-friendly for same-origin API calls
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.url === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // ---------- Turso DB status (green/red dot) ----------
  if (req.url === "/api/db/status" && req.method === "GET") {
    const ping = await pingTurso();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(ping));
    return;
  }

  // ---------- Turso DB stats (used / available / total / per-section) ----------
  if (req.url === "/api/db/stats" && req.method === "GET") {
    const stats = await getDbStats();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(stats));
    return;
  }

  // ---------- Turso DB config (GET returns URL + quota, NOT the token) ----------
  if (req.url === "/api/db/config" && req.method === "GET") {
    const cfg = await readTursoConfig();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      tursoUrl: cfg.tursoUrl,
      tursoTokenMasked: cfg.tursoToken ? `${cfg.tursoToken.slice(0, 6)}...${cfg.tursoToken.slice(-4)}` : "",
      hasToken: Boolean(cfg.tursoToken),
      totalQuotaBytes: cfg.totalQuotaBytes
    }));
    return;
  }

  // ---------- Turso DB config (POST updates URL/token/quota, then tests) ----------
  if (req.url === "/api/db/config" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const cfg = await readTursoConfig();
      const next = {
        tursoUrl: typeof body.tursoUrl === "string" ? body.tursoUrl.trim() : cfg.tursoUrl,
        tursoToken: typeof body.tursoToken === "string" && body.tursoToken ? body.tursoToken.trim() : cfg.tursoToken,
        totalQuotaBytes: Number(body.totalQuotaBytes) > 0 ? Number(body.totalQuotaBytes) : cfg.totalQuotaBytes
      };
      await writeTursoConfig(next);
      // Force reconnect with new config
      if (tursoClient) {
        try { await tursoClient.close(); } catch {}
        tursoClient = null;
        currentTursoUrl = "";
        currentTursoToken = "";
      }
      const ping = await pingTurso();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: ping.connected,
        connected: ping.connected,
        error: ping.error || null,
        latencyMs: ping.latencyMs || null
      }));
    } catch (err) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err?.message || "Failed to update Turso config." }));
    }
    return;
  }

  // ---------- Read all app data from Turso ----------
  if (req.url === "/api/data" && req.method === "GET") {
    try {
      const data = await readStoredData();
      if (!data) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "No data yet. Save something to initialize the Turso database." }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    } catch (err) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err?.message || "Failed to read from Turso." }));
    }
    return;
  }

  // ---------- Write all app data to Turso ----------
  if (req.url === "/api/data" && req.method === "POST") {
    try {
      const body = await readJson(req);
      // FIX: If the payload includes Turso credentials (set via admin UI), persist them
      // to turso-config.json so they survive host restarts. Without this, credentials
      // only live in the Turso data row and can't be read back on a cold start.
      if (body?.database?.tursoUrl || body?.database?.tursoToken) {
        try {
          const cfg = await readTursoConfig();
          const nextCfg = {
            tursoUrl: body.database.tursoUrl || cfg.tursoUrl,
            tursoToken: body.database.tursoToken || cfg.tursoToken,
            totalQuotaBytes: Number(body.database.totalQuotaBytes) > 0 ? Number(body.database.totalQuotaBytes) : cfg.totalQuotaBytes
          };
          const changed = nextCfg.tursoUrl !== cfg.tursoUrl || nextCfg.tursoToken !== cfg.tursoToken || nextCfg.totalQuotaBytes !== cfg.totalQuotaBytes;
          if (changed) {
            await writeTursoConfig(nextCfg);
            if (nextCfg.tursoUrl !== currentTursoUrl || nextCfg.tursoToken !== currentTursoToken) {
              if (tursoClient) { try { await tursoClient.close(); } catch {} tursoClient = null; currentTursoUrl = ""; currentTursoToken = ""; }
            }
          }
        } catch (cfgErr) { console.warn("Could not persist Turso config to disk:", cfgErr?.message); }
      }
      const bytes = await writeStoredData(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, bytes }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Turso save failed" }));
    }
    return;
  }

  if (req.url === "/api/anilist" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const upstream = await fetch("https://graphql.anilist.co", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "accept": "application/json",
          "user-agent": "AniSaw/1.0"
        },
        body: JSON.stringify({ query: body.query, variables: body.variables || {} })
      });
      const text = await upstream.text();
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") || "application/json" });
      res.end(text);
    } catch (error) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "AniList proxy failed" }));
    }
    return;
  }

  if (req.url === "/api/jikan" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const rawPath = String(body.path || "/anime");
      const safePath = /^\/anime(\/\d+)?(\/full|\/characters|\/staff)?$/.test(rawPath) ? rawPath : "/anime";
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(body.params || {})) {
        if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
      }
      const query = params.toString();
      const upstream = await fetch(`https://api.jikan.moe/v4${safePath}${query ? `?${query}` : ""}`, {
        headers: {
          "accept": "application/json",
          "user-agent": "AniSaw/1.0"
        }
      });
      const text = await upstream.text();
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") || "application/json" });
      res.end(text);
    } catch (error) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "MAL/Jikan proxy failed" }));
    }
    return;
  }

  if (req.url === "/api/email/send-otp" && req.method === "POST") {
    try {
      const body = await readJson(req);
      if (!body.email) throw new Error("Email is required.");
      await sendOtpEmail(body.config, body.email, body.purpose || "verification");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "OTP send failed" }));
    }
    return;
  }

  if (req.url === "/api/email/verify-otp" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const record = otpStore.get(String(body.email || "").toLowerCase());
      if (!record || record.expiresAt < Date.now()) throw new Error("OTP expired. Send a new code.");
      if (String(body.code || "") !== record.code) throw new Error("Wrong OTP.");
      otpStore.delete(String(body.email || "").toLowerCase());
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "OTP verify failed" }));
    }
    return;
  }

  // 2FA TOTP code verification — server-side check against the user's stored secret.
  // Body: { secret, token }  -> { ok: boolean }
  if (req.url === "/api/2fa/verify" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const secret = String(body.secret || "").replace(/\s+/g, "");
      const token = String(body.token || "").replace(/\D/g, "");
      if (!secret) throw new Error("2FA secret is missing.");
      if (!/^\d{6}$/.test(token)) throw new Error("Enter a valid 6 digit code.");
      // TOTP allows a small window (±30s) for clock drift.
      const result = await otpVerify({ secret, token, epochTolerance: 30 });
      if (!result || !result.valid) throw new Error("Wrong authenticator code.");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "2FA verify failed" }));
    }
    return;
  }

  if (req.url === "/api/discord/test" && req.method === "POST") {
    try {
      const config = await readJson(req);

      if (!config.botToken || !config.channelId) {
        throw new Error("Bot token and channel ID are required.");
      }

      await sendDiscordMessage(config);

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, status: discordStatus }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          error: error?.message || "Discord test failed"
        })
      );
    }
    return;
  }

  if (req.url === "/api/discord/announce" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const config = body.config || {};
      const sample = body.sample || {};

      if (!config.enabled) {
        throw new Error("Discord bot is disabled.");
      }

      if (!config.botToken || !config.channelId) {
        throw new Error("Bot token and channel ID are required.");
      }

      await sendDiscordMessage(config, sample);

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, status: discordStatus }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          error: error?.message || "Discord announcement failed"
        })
      );
    }
    return;
  }

  if (req.url === "/api/discord/status" && req.method === "POST") {
    if (discordClient?.isReady()) {
      discordStatus =
        `Online as ${discordClient.user?.tag || discordClient.user?.username || "Discord bot"}`;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, status: discordStatus }));
    return;
  }

  if (req.url === "/api/discord/stop" && req.method === "POST") {
    await closeDiscordClient();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, status: discordStatus }));
    return;
  }

  if (req.url === "/api/discord/restart" && req.method === "POST") {
    try {
      const config = await readJson(req);
      if (!config.enabled) throw new Error("Bot is disabled.");
      if (!config.botToken) throw new Error("Bot token is required.");
      await startDiscordClient(config);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, status: discordStatus }));
    } catch (error) {
      discordStatus = error?.message || "Discord restart failed";
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: discordStatus }));
    }
    return;
  }

  if (req.url === "/api/discord/start" && req.method === "POST") {
    try {
      const config = await readJson(req);

      if (!config.enabled) {
        throw new Error("Bot is disabled.");
      }

      if (!config.botToken) {
        throw new Error("Bot token is required.");
      }

      await startDiscordClient(config);

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, status: discordStatus }));
    } catch (error) {
      discordStatus = error?.message || "Discord start failed";

      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: discordStatus }));
    }
    return;
  }

  const requested = decodeURIComponent((req.url || "/").split("?")[0]);

  // Check dist/ exists - if not, the app hasn't been built yet
  if (!existsSync(root)) {
    res.writeHead(503, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body style="font:16px sans-serif;padding:40px;background:#0a0a0a;color:#f0f0f0">
      <h2 style="color:#e65b50">AniSaw: frontend not built</h2>
      <p>The <code>dist/</code> folder is missing. Run <code>npm run build</code> first, then restart the server.</p>
    </body></html>`);
    return;
  }

  let file = path.join(
    root,
    requested === "/" ? "index.html" : requested
  );

  if (!existsSync(file)) {
    file = path.join(root, "index.html");
  }

  try {
    const body = await readFile(file);

    res.writeHead(200, {
      "content-type":
        mime[path.extname(file)] || "application/octet-stream"
    });

    res.end(body);
  } catch {
    // index.html itself is missing — dist/ is corrupt or empty
    res.writeHead(503, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body style="font:16px sans-serif;padding:40px;background:#0a0a0a;color:#f0f0f0">
      <h2 style="color:#e65b50">AniSaw: build output missing</h2>
      <p>Run <code>npm run build</code> then restart the server.</p>
    </body></html>`);
  }
});

server.on("error", (error) => {
  if (error?.code === "EADDRINUSE") {
    console.log(`Port ${port} is already in use. Another AniSaw server is already running, so this start command is stopping safely.`);
    process.exit(0);
  }
  throw error;
});

// On startup: env vars (loaded from .env via --env-file) are the primary credential
// source. Write them into turso-config.json so the admin UI GET /api/db/config can
// read and display them. If no credentials anywhere, server starts fine and the admin
// can enter them via the Database panel.
async function bootstrap() {
  const envUrl = (process.env.TURSO_URL || "").trim();
  const envToken = (process.env.TURSO_TOKEN || "").trim();

  if (envUrl) {
    // Env vars present (from .env or hosting dashboard) — write/refresh config file.
    try {
      const existing = existsSync(tursoConfigFile) ? JSON.parse(await readFile(tursoConfigFile, "utf8")) : {};
      await writeTursoConfig({
        tursoUrl: envUrl,
        tursoToken: envToken || existing.tursoToken || "",
        totalQuotaBytes: Number(process.env.TURSO_QUOTA_BYTES || existing.totalQuotaBytes || 5 * 1024 * 1024 * 1024)
      });
    } catch (err) {
      // Non-fatal — credentials still work via env vars directly
      console.warn("[AniSaw] Could not write turso-config.json:", err && err.message);
    }
    console.log(`[AniSaw] Turso: ${envUrl}`);
  } else if (existsSync(tursoConfigFile)) {
    // No env vars, but config file exists (user set creds via admin UI previously)
    const cfg = JSON.parse(await readFile(tursoConfigFile, "utf8").catch(() => "{}"));
    console.log(`[AniSaw] Turso: ${cfg.tursoUrl || "(url not set)"}`);
  } else {
    // No credentials anywhere yet — that's fine, admin will enter them via the UI
    console.log("[AniSaw] Turso: not configured yet. Open the admin panel > Database to connect.");
  }
}

server.listen(port, () => {
  console.log(`[AniSaw] Server running at http://127.0.0.1:${port}`);
  bootstrap().catch((err) => console.warn("[AniSaw] Bootstrap error:", err && err.message));
});
