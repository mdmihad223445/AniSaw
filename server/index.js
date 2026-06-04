import http from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { Client, GatewayIntentBits } from "discord.js";
import nodemailer from "nodemailer";
import { MongoClient } from "mongodb";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..", "dist");
const databaseFile = path.resolve(__dirname, "..", "database.db");
const port = Number(process.env.PORT || 8080);

let discordStatus = "Offline";
let discordClient = null;
const otpStore = new Map();
let mongoClient = null;
const founderAccounts = [
  { email: "mdmihad929016@gmail.com", password: "prOgAmEer@&$_2", username: "Founder Mihad" },
  { email: "shadowpeakkk929016@gmail.com", password: "Shadowisthebiggestgayofalltime", username: "Founder ShadowPeak" }
];

function makeId(prefix) {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}-${Date.now().toString(36)}`;
}

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function createDefaultAppData() {
  const users = founderAccounts.map((founder, index) => ({
    id: index === 0 ? "founder" : makeId("user"),
    customId: founder.username.toLowerCase().replaceAll(" ", "-"),
    email: founder.email,
    username: founder.username,
    role: "founder",
    passwordHash: sha256(founder.password),
    emailVerified: true,
    twoFactorEnabled: false,
    avatarUrl: "",
    bannerSize: "wide",
    watching: [],
    toWatch: [],
    watched: [],
    favorites: [],
    watchHistory: []
  }));
  return {
    _savedAt: Date.now(),
    animes: [],
    users,
    collections: [],
    news: [],
    database: {
      mode: "LocalStorage",
      mongoHost: "cluster0.fopxnwe.mongodb.net",
      mongoUsername: "shadabkan76_db_user",
      mongoPassword: "",
      databaseName: "anisaw",
      collectionPrefix: "anisaw"
    },
    apiKeys: [],
    adLogs: [],
    auditLogs: [],
    unlocks: []
  };
}

function countEpisodes(data) {
  return (data?.animes || []).reduce((total, anime) =>
    total + (anime.seasons || []).reduce((seasonTotal, season) =>
      seasonTotal + (season.parts || []).reduce((partTotal, part) => partTotal + (part.episodes || []).length, 0), 0), 0);
}

function dataScore(data) {
  if (!data) return -1;
  const founderEmails = new Set(founderAccounts.map((account) => account.email));
  const nonFounderUsers = (data.users || []).filter((user) => !founderEmails.has(String(user.email || "").toLowerCase())).length;
  const settings = data.settings || {};
  const discord = data.discord || {};
  const email = data.email || {};
  const ads = data.ads || {};
  const database = data.database || {};
  const ai = data.ai || {};
  const customSettings =
    settings.siteName ||
    settings.faviconUrl ||
    settings.appIconUrl ||
    settings.heroBannerUrl ||
    settings.heroBanners?.length ||
    settings.footerLinks?.some?.((link) => link.enabled || link.url) ||
    settings.termsText;
  return (data.animes || []).length * 1000
    + countEpisodes(data) * 100
    + (data.collections || []).length * 150
    + (data.news || []).length * 80
    + nonFounderUsers * 60
    + (data.apiKeys || []).length * 60
    + ((data.auditLogs || []).length ? 40 : 0)
    + (customSettings ? 500 : 0)
    + (discord.enabled || discord.botToken || discord.channelId ? 500 : 0)
    + (email.enabled || email.smtpHost || email.smtpUser ? 400 : 0)
    + (ads.enabled || ads.providerScript || ads.rewardedUnitId ? 300 : 0)
    + (database.mode === "MongoDB" || database.mongoHost || database.mongoUsername || database.mongoPassword || database.mongoUri ? 300 : 0)
    + (ai.openRouterKey ? 300 : 0);
}

function protectedMerge(existing, incoming) {
  if (!existing) return incoming;
  const merged = { ...incoming };
  for (const key of ["animes", "collections", "news", "users", "apiKeys", "adLogs", "auditLogs", "unlocks"]) {
    if ((!Array.isArray(merged[key]) || merged[key].length === 0) && Array.isArray(existing[key]) && existing[key].length > 0) {
      merged[key] = existing[key];
    }
  }
  for (const key of ["settings", "discord", "email", "ads", "database", "ai", "adAnalytics"]) {
    if ((!merged[key] || Object.keys(merged[key]).length === 0) && existing[key]) merged[key] = existing[key];
  }
  if (existing.database || incoming.database) {
    merged.database = {
      ...(existing.database || {}),
      ...(incoming.database || {}),
      mongoHost: incoming.database?.mongoHost || existing.database?.mongoHost || "cluster0.fopxnwe.mongodb.net",
      mongoUsername: incoming.database?.mongoUsername || existing.database?.mongoUsername || "shadabkan76_db_user",
      mongoPassword: incoming.database?.mongoPassword || existing.database?.mongoPassword || "",
      databaseName: incoming.database?.databaseName || existing.database?.databaseName || "anisaw",
      collectionPrefix: incoming.database?.collectionPrefix || existing.database?.collectionPrefix || "anisaw"
    };
  }
  merged._savedAt = Math.max(incoming?._savedAt || 0, existing?._savedAt || 0, Date.now());
  return merged;
}

async function getMongoCollection(config) {
  const legacyUri = config?.mongoUri || "";
  const host = config?.mongoHost || (legacyUri.includes("@") ? legacyUri.split("@")[1].split("/")[0].split("?")[0] : "cluster0.fopxnwe.mongodb.net");
  const username = encodeURIComponent(config?.mongoUsername || (legacyUri.includes("mongodb+srv://") ? legacyUri.replace("mongodb+srv://", "").split(":")[0] : "shadabkan76_db_user"));
  const password = encodeURIComponent(config?.mongoPassword || (legacyUri.includes("@") ? decodeURIComponent(legacyUri.replace("mongodb+srv://", "").split(":")[1].split("@")[0]) : ""));
  const mongoUri = `mongodb+srv://${username}:${password}@${host}/?appName=Cluster0`;
  if (!mongoClient) mongoClient = new MongoClient(mongoUri);
  else if (mongoClient.s?.url !== mongoUri) mongoClient = new MongoClient(mongoUri);
  await mongoClient.connect();
  const db = mongoClient.db(config.databaseName || "anisaw");
  return db.collection(`${config.collectionPrefix || "anisaw"}_appdata`);
}

async function readDatabaseFile() {
  if (!existsSync(databaseFile)) {
    const data = createDefaultAppData();
    await writeAppData(data);
    return data;
  }
  const body = (await readFile(databaseFile, "utf8")).replace(/^\uFEFF/, "");
  return JSON.parse(body);
}

async function readAppData() {
  const fileData = await readDatabaseFile();
  if (fileData?.database?.mode === "MongoDB" && (fileData.database.mongoHost || fileData.database.mongoUsername || fileData.database.mongoPassword || fileData.database.mongoUri)) {
    try {
      const collection = await getMongoCollection(fileData.database);
      const record = await collection.findOne({ _id: "main" });
      if (record?.data) return record.data;
    } catch (error) {
      console.log("Mongo read failed, using database.db:", error?.message || error);
    }
  }
  return fileData;
}

async function writeAppData(data) {
  let existing = null;
  if (existsSync(databaseFile)) {
    try {
      existing = JSON.parse((await readFile(databaseFile, "utf8")).replace(/^\uFEFF/, ""));
    } catch {}
  }
  const incoming = { ...data, _savedAt: data?._savedAt || Date.now() };
  const stamped = existing && dataScore(existing) > dataScore(incoming)
    ? protectedMerge(existing, incoming)
    : incoming;
  await mkdir(path.dirname(databaseFile), { recursive: true });
  await writeFile(databaseFile, JSON.stringify(stamped, null, 2), "utf8");
  if (stamped?.database?.mode === "MongoDB" && (stamped.database.mongoHost || stamped.database.mongoUsername || stamped.database.mongoPassword || stamped.database.mongoUri)) {
    const collection = await getMongoCollection(stamped.database);
    await collection.updateOne({ _id: "main" }, { $set: { data: stamped, updatedAt: new Date() } }, { upsert: true });
  }
}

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

    // ✅ FIXED: NO .catch() (setPresence is NOT a promise)
    try {
      client.user?.setPresence({
        status,
        activities: []
      });
    } catch (err) {
      console.log("Presence error:", err);
    }

    // ✅ FIXED: wrap async calls safely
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

const server = http.createServer(async (req, res) => {
    if (req.url === "/api/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.url === "/api/data" && req.method === "GET") {
      try {
        const data = await readAppData();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      } catch {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "No database file yet." }));
      }
      return;
    }

    if (req.url === "/api/data" && req.method === "POST") {
      try {
        const body = await readJson(req);
        await writeAppData(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch (error) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: error?.message || "Database save failed" }));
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
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not found");
    }
  });

server.on("error", (error) => {
  if (error?.code === "EADDRINUSE") {
    console.log(`Port ${port} is already in use. Another AniSaw server is already running, so this start command is stopping safely.`);
    process.exit(0);
  }
  throw error;
});

server.listen(port, () => {
  console.log(`Anisaw Node server running at http://127.0.0.1:${port}`);
});


