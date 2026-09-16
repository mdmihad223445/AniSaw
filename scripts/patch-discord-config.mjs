// Dev/test helper: patch the persisted Discord config in data.db directly
// (used for end-to-end wiring tests without a real bot token).
// Usage: node scripts/patch-discord-config.mjs '{"botToken":"...","channelId":"..."}'
import { createClient } from "@libsql/client";

const patch = process.argv[2] ? JSON.parse(process.argv[2]) : {};
const url = `file:${process.env.DB_PATH || new URL("../data.db", import.meta.url).pathname}`;
const client = createClient({ url });

const r = await client.execute("SELECT value FROM appmeta WHERE key = 'discord'");
if (!r.rows[0]) throw new Error("No discord config row — boot the server once first.");
const cfg = JSON.parse(r.rows[0].value);
Object.assign(cfg, patch);
await client.execute({
  sql: "UPDATE appmeta SET value = ? WHERE key = 'discord'",
  args: [JSON.stringify(cfg)],
});
console.log("[patch] discord config updated:", JSON.stringify({ ...cfg, botToken: cfg.botToken ? "<redacted>" : "" }));
process.exit(0);
