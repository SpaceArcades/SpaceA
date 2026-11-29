import { neon } from "@neondatabase/serverless";
import { timingSafeEqual } from "node:crypto";

function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return aa.length > 0 && aa.length === bb.length && timingSafeEqual(aa, bb);
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  const origin = req.headers.origin || "";
  const allowedOrigins = new Set([
    "https://spacearcades.github.io",
    "https://space-gules-three.vercel.app"
  ]);
  if (allowedOrigins.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  const oldUrl = process.env.OLD_DATABASE_URL;
  const newUrl = process.env.DATABASE_URL;
  const ownerCode = process.env.SPACEARCADES_OWNER_CODE;
  if (!oldUrl || !newUrl) {
    return res.status(503).json({ error: "Migration is not configured. Add OLD_DATABASE_URL and DATABASE_URL in Vercel Environment Variables, then redeploy." });
  }
  if (!ownerCode || !safeEqual(req.body && req.body.code, ownerCode)) {
    return res.status(403).json({ error: "Owner authorization required." });
  }
  if (oldUrl === newUrl) {
    return res.status(400).json({ error: "Old and new database connections are identical. Nothing was changed." });
  }

  try {
    const oldDb = neon(oldUrl);
    const newDb = neon(newUrl);

    // Read the source row only. The old database is never modified.
    const source = await oldDb`SELECT state FROM shared_state WHERE id = 1 LIMIT 1`;
    if (!source.length || !source[0].state) {
      return res.status(404).json({ error: "No saved shared games were found in the old database." });
    }

    const state = source[0].state;
    const customGames = Array.isArray(state.customGames) ? state.customGames : [];
    const deletedGameIds = Array.isArray(state.deletedGameIds) ? state.deletedGameIds : [];
    const safeState = {
      customGames,
      deletedGameIds,
      deletedGameTimes: state.deletedGameTimes && typeof state.deletedGameTimes === "object" ? state.deletedGameTimes : {},
      removedCustomGames: state.removedCustomGames && typeof state.removedCustomGames === "object" ? state.removedCustomGames : {},
      thumbnails: state.thumbnails && typeof state.thumbnails === "object" ? state.thumbnails : {},
      gameLinks: state.gameLinks && typeof state.gameLinks === "object" ? state.gameLinks : {},
      gameTitles: state.gameTitles && typeof state.gameTitles === "object" ? state.gameTitles : {}
    };

    await newDb`CREATE TABLE IF NOT EXISTS shared_state (
      id INTEGER PRIMARY KEY,
      state JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`;

    // Never overwrite anything already present in the destination database.
    const inserted = await newDb`INSERT INTO shared_state (id, state, updated_at)
      VALUES (1, ${JSON.stringify(safeState)}::jsonb, NOW())
      ON CONFLICT (id) DO NOTHING
      RETURNING id`;

    if (!inserted.length) {
      return res.status(409).json({
        error: "The new database already contains shared data. Nothing was overwritten.",
        destinationAlreadyInitialized: true
      });
    }

    return res.status(200).json({
      ok: true,
      copied: true,
      customGames: customGames.length,
      deletedGameIds: deletedGameIds.length,
      thumbnails: Object.keys(safeState.thumbnails).length,
      message: "Old shared games and settings copied. The old database was left untouched."
    });
  } catch (error) {
    console.error("SpaceArcades migration error:", error);
    return res.status(500).json({ error: "Migration failed. The old database was not changed." });
  }
}
