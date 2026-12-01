# SpaceArcades Cloudflare API

This Worker replaces the Vercel `/api/state` and `/api/stats` endpoints. It uses Cloudflare D1 and preserves the existing request/response shapes expected by the website.

## Important: do not switch the live website yet

The current Neon database has not been verified or exported. Do not initialize a blank D1 database and point the live site at it: that could make the arcade appear empty. First recover/export the current `shared_state` row, then import it into D1.

## Setup

1. Create a D1 database named `spacearcades` in the Cloudflare dashboard.
2. Run `cloudflare/schema.sql` in the D1 SQL console.
3. Copy the D1 database ID into `wrangler.toml`, replacing the placeholder.
4. Create a Worker named `spacearcades-api` from this repository and deploy `cloudflare/worker.js` (or deploy with Wrangler).
5. Add these as Worker secrets: `SPACEARCADES_OWNER_CODE`, `SPACEARCADES_ADMIN_CODE`, and `SPACEARCADES_COOWNER_CODE`. Use the same current role codes, but rotate any code that has been exposed.
6. Test `GET /api/state` and a test save before changing the website endpoint.

## Endpoints

- `GET /api/state` reads the shared game-management state.
- `POST /api/state` accepts the existing authenticated save payload.
- `POST /api/stats` maintains total views and online visitor heartbeats.

The website endpoint in `index.html` must only be changed to the deployed Worker URL after the database has been backed up and imported. Keep the existing Vercel endpoint available until cutover is verified.
