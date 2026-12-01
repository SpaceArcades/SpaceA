const EMPTY_STATE = {
  customGames: [],
  deletedGameIds: [],
  deletedGameTimes: {},
  removedCustomGames: {},
  thumbnails: {},
  gameLinks: {},
  gameTitles: {}
};
const RESTORE_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const ALLOWED_ORIGINS = new Set([
  "https://spacearcades.github.io",
  "https://spacea.pages.dev"
]);

function corsHeaders(origin) {
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Cache-Control": "no-store"
  };
  const isProjectPreview = /^https:\/\/[a-z0-9-]+\.spacea\.pages\.dev$/.test(origin || "");
  if (ALLOWED_ORIGINS.has(origin) || isProjectPreview) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers.Vary = "Origin";
  }
  return headers;
}
function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders(origin), "Content-Type": "application/json; charset=utf-8" }
  });
}
function expireRestoreEntries(state) {
  const times = state.deletedGameTimes && typeof state.deletedGameTimes === "object" ? state.deletedGameTimes : {};
  const backups = state.removedCustomGames && typeof state.removedCustomGames === "object" ? state.removedCustomGames : {};
  const ids = Array.isArray(state.deletedGameIds) ? state.deletedGameIds : [];
  const now = Date.now();
  for (const id of ids) {
    const removedAt = Number(times[id] || 0);
    if (!removedAt || now - removedAt >= RESTORE_WINDOW_MS) {
      delete times[id];
      delete backups[id];
    }
  }
  for (const id of Object.keys(times)) if (!ids.includes(id)) delete times[id];
  state.deletedGameTimes = times;
  state.removedCustomGames = backups;
  return state;
}
async function readState(env) {
  const chunks = await env.DB.prepare("SELECT chunk_data FROM shared_state_chunks ORDER BY chunk_index").all();
  if (chunks.results && chunks.results.length) {
    const raw = chunks.results.map(row => row.chunk_data).join("");
    let state;
    try { state = JSON.parse(raw); } catch { throw new Error("Imported shared state is invalid JSON"); }
    return { initialized: true, state: expireRestoreEntries(state) };
  }
  const row = await env.DB.prepare("SELECT state_json FROM shared_state WHERE id = 1").first();
  if (!row) return { initialized: false, state: EMPTY_STATE };
  let state;
  try { state = JSON.parse(row.state_json); } catch { state = EMPTY_STATE; }
  return { initialized: true, state: expireRestoreEntries(state) };
}
function equalSecret(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function authError(role, code, env) {
  const key = { admin: "SPACEARCADES_ADMIN_CODE", coowner: "SPACEARCADES_COOWNER_CODE", owner: "SPACEARCADES_OWNER_CODE" }[role];
  if (!key) return "Unknown access role";
  if (!env[key]) return "Cloudflare is missing " + key + ". Add it as a Worker secret.";
  if (!equalSecret(String(code || ""), env[key])) return "The " + role + " access code does not match.";
  return null;
}
async function handleState(request, env, origin) {
  if (request.method === "GET") {
    try { return json(await readState(env), 200, origin); }
    catch (error) {
      console.error("SpaceArcades D1 read error:", error);
      return json({ error: "Shared database unavailable" }, 500, origin);
    }
  }
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, origin);
  try {
    const body = await request.json();
    const { action, role, code, state } = body || {};
    const error = authError(role, code, env);
    if (error) return json({ error }, 403, origin);

    const current = await readState(env);
    if (action === "remove") {
      const gameId = typeof body.gameId === "string" ? body.gameId : "";
      if (!gameId || gameId.length > 200) return json({ error: "A valid game ID is required." }, 400, origin);
      const games = Array.isArray(current.state.customGames) ? current.state.customGames : [];
      const customGame = games.find(game => game && game.id === gameId);
      if (role === "admin") {
        const creator = String(body.adminCreator || "").trim().toLowerCase();
        if (!customGame || !creator || String(customGame.creator || "").trim().toLowerCase() !== creator) {
          return json({ error: "Admins can remove only games they added." }, 403, origin);
        }
      }
      const next = {
        ...current.state,
        customGames: games.filter(game => !game || game.id !== gameId),
        deletedGameIds: [...new Set([...(current.state.deletedGameIds || []), gameId])],
        deletedGameTimes: { ...(current.state.deletedGameTimes || {}), [gameId]: Date.now() },
        removedCustomGames: { ...(current.state.removedCustomGames || {}) }
      };
      if (customGame) next.removedCustomGames[gameId] = customGame;
      const serialized = JSON.stringify(expireRestoreEntries(next));
      const chunkSize = 80000;
      const chunks = [];
      for (let i = 0; i < serialized.length; i += chunkSize) chunks.push(serialized.slice(i, i + chunkSize));
      const statements = [env.DB.prepare("DELETE FROM shared_state_chunks")];
      for (let i = 0; i < chunks.length; i++) {
        statements.push(env.DB.prepare("INSERT INTO shared_state_chunks (chunk_index, chunk_data) VALUES (?, ?)").bind(i, chunks[i]));
      }
      await env.DB.batch(statements);
      return json({ ok: true, removedId: gameId }, 200, origin);
    }
    if (action !== "save") return json({ error: "Unknown action" }, 400, origin);
    if (!state || !Array.isArray(state.customGames) || !Array.isArray(state.deletedGameIds)) {
      return json({ error: "Invalid game data" }, 400, origin);
    }
    if (role === "admin") {
      const creator = String(body.adminCreator || "").trim().toLowerCase();
      const mine = game => !!creator && String((game && game.creator) || "").trim().toLowerCase() === creator;
      const previous = Array.isArray(current.state.customGames) ? current.state.customGames : [];
      const previousById = new Map(previous.map(game => [game.id, game]));
      const incomingIds = new Set(state.customGames.map(game => game && game.id).filter(id => typeof id === "string"));
      const removed = previous.filter(game => game && typeof game.id === "string" && !incomingIds.has(game.id));
      if (removed.some(game => !mine(game))) return json({ error: "Admins can remove only games they added." }, 403, origin);
      for (const incoming of state.customGames) {
        const old = incoming && previousById.get(incoming.id);
        if (!old) {
          if (!mine(incoming)) return json({ error: "New games must use your admin creator name." }, 403, origin);
          continue;
        }
        const changed = ["title", "url", "image", "creator"].some(field => (incoming[field] || "") !== (old[field] || ""));
        if (changed && !mine(old)) return json({ error: "Admins can edit only games they added." }, 403, origin);
      }
      state.deletedGameIds = [...new Set([...(current.state.deletedGameIds || []), ...removed.map(game => game.id)])];
      state.deletedGameTimes = { ...(current.state.deletedGameTimes || {}) };
      state.removedCustomGames = { ...(current.state.removedCustomGames || {}) };
      for (const game of removed) {
        state.deletedGameTimes[game.id] = Date.now();
        state.removedCustomGames[game.id] = game;
      }
      const oldThumbs = current.state.thumbnails || {};
      const ownedIds = new Set(previous.filter(mine).map(game => game.id));
      const thumbs = { ...oldThumbs };
      for (const [key, value] of Object.entries(state.thumbnails || {})) {
        if (!(key in oldThumbs) || ownedIds.has(key)) thumbs[key] = value;
      }
      state.thumbnails = thumbs;
      state.gameLinks = current.state.gameLinks || {};
      state.gameTitles = current.state.gameTitles || {};
    }

    const clean = expireRestoreEntries({
      customGames: state.customGames.filter(game => game && typeof game.id === "string" && typeof game.title === "string" && typeof game.url === "string"),
      deletedGameIds: [...new Set(state.deletedGameIds.filter(id => typeof id === "string"))],
      deletedGameTimes: state.deletedGameTimes && typeof state.deletedGameTimes === "object" ? state.deletedGameTimes : {},
      removedCustomGames: state.removedCustomGames && typeof state.removedCustomGames === "object" ? state.removedCustomGames : {},
      thumbnails: state.thumbnails && typeof state.thumbnails === "object" ? state.thumbnails : {},
      gameLinks: state.gameLinks && typeof state.gameLinks === "object" ? state.gameLinks : {},
      gameTitles: state.gameTitles && typeof state.gameTitles === "object" ? state.gameTitles : {}
    });
    const serialized = JSON.stringify(clean);
    const chunkSize = 80000;
    const chunks = [];
    for (let i = 0; i < serialized.length; i += chunkSize) chunks.push(serialized.slice(i, i + chunkSize));
    const statements = [env.DB.prepare("DELETE FROM shared_state_chunks")];
    for (let i = 0; i < chunks.length; i++) {
      statements.push(env.DB.prepare("INSERT INTO shared_state_chunks (chunk_index, chunk_data) VALUES (?, ?)").bind(i, chunks[i]));
    }
    await env.DB.batch(statements);
    return json({ ok: true }, 200, origin);
  } catch (error) {
    console.error("SpaceArcades D1 save error:", error);
    return json({ error: "Could not save shared data. Please try again later." }, 500, origin);
  }
}
async function handleStats(request, env, origin) {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, origin);
  try {
    const body = await request.json();
    const visitorId = String(body.visitorId || "");
    if (!/^[a-zA-Z0-9-]{8,100}$/.test(visitorId)) return json({ error: "Invalid visitor ID" }, 400, origin);
    await env.DB.prepare("INSERT INTO site_visitors (visitor_id, last_seen) VALUES (?, CURRENT_TIMESTAMP) ON CONFLICT(visitor_id) DO UPDATE SET last_seen = CURRENT_TIMESTAMP").bind(visitorId).run();
    if (body.countView === true) {
      const viewId = String(body.viewId || "");
      if (!/^[a-zA-Z0-9-]{8,100}$/.test(viewId)) return json({ error: "Invalid view ID" }, 400, origin);
      const inserted = await env.DB.prepare("INSERT INTO site_view_events (view_id) VALUES (?) ON CONFLICT(view_id) DO NOTHING").bind(viewId).run();
      if (inserted.meta.changes > 0) await env.DB.prepare("UPDATE site_stats SET total_views = total_views + 1 WHERE id = 1").run();
    }
    await env.DB.prepare("DELETE FROM site_visitors WHERE last_seen < datetime('now', '-3 minutes')").run();
    const row = await env.DB.prepare("SELECT (SELECT total_views FROM site_stats WHERE id = 1) AS total_views, (SELECT COUNT(*) FROM site_visitors WHERE last_seen >= datetime('now', '-3 minutes')) AS online").first();
    return json({ totalViews: Number(row?.total_views || 314), online: Number(row?.online || 0) }, 200, origin);
  } catch (error) {
    console.error("SpaceArcades D1 stats error:", error);
    return json({ error: "Stats unavailable" }, 500, origin);
  }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
    if (url.pathname === "/api/state") return handleState(request, env, origin);
    if (url.pathname === "/api/stats") return handleStats(request, env, origin);
    return json({ error: "Not found" }, 404, origin);
  }
};