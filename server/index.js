import http from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, GatewayIntentBits } from "discord.js";
import nodemailer from "nodemailer";
import { MongoClient } from "mongodb";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..", "dist");
const databaseFile = path.resolve(__dirname, "..", "database.db");
const port = Number(process.env.PORT || 8080);

let discordStatus = "Offline";
let discordClient = null;
let mongoClient = null;
let mongoKey = "";
const otpStore = new Map();

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

async function getMongoCollection(config) {
  if (!config?.mongoUri || !config?.databaseName) return null;
  const key = `${config.mongoUri}|${config.databaseName}`;
  if (!mongoClient || mongoKey !== key) {
    if (mongoClient) await mongoClient.close().catch(() => {});
    mongoClient = new MongoClient(config.mongoUri);
    await mongoClient.connect();
    mongoKey = key;
  }
  return mongoClient.db(config.databaseName).collection(`${config.collectionPrefix || "anisaw"}_appdata`);
}

async function readLocalData() {
  const body = await readFile(databaseFile, "utf8");
  return JSON.parse(body);
}

async function readStoredData() {
  const localData = await readLocalData();
  if (localData?.database?.mode === "MongoDB") {
    const collection = await getMongoCollection(localData.database);
    const record = await collection?.findOne({ _id: "appdata" });
    if (record?.data) return record.data;
  }
  return localData;
}

async function writeStoredData(data) {
  await mkdir(path.dirname(databaseFile), { recursive: true });
  await writeFile(databaseFile, JSON.stringify(data, null, 2), "utf8");
  if (data?.database?.mode === "MongoDB") {
    const collection = await getMongoCollection(data.database);
    await collection?.updateOne(
      { _id: "appdata" },
      { $set: { data, updatedAt: new Date() } },
      { upsert: true }
    );
  }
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
        const data = await readStoredData();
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
        await writeStoredData(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, mode: body?.database?.mode || "LocalStorage" }));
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


