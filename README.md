# EduCore // HUD
### This is a commit.
Classroom screen sharing on Cloudflare Workers: a teacher broadcasts their screen,
students join with a 6-character code, and the teacher gets a live device roster with
per-device controls.

Built on Workers, D1, Durable Objects, Workers Assets and the Cloudflare Realtime SFU.

## Layout

```
migrations/0001_init.sql   D1 schema
src/auth.ts                PBKDF2 passwords + HMAC session cookies
src/sfu.ts                 Realtime SFU client + TURN credential minting
src/classroom.ts           Durable Object: broadcast, polls, hands, roster
src/index.ts               Router, D1 queries, asset fallback
public/                    Teacher console, student viewer, design system
scripts/hash-password.mjs  Creates a teacher password hash
```

## Setup

1. **Install**

   ```bash
   npm install
   ```

2. **Create the database and apply the schema**

   ```bash
   npx wrangler d1 create screencast      # copy the database_id into wrangler.jsonc
   npm run migrate
   ```

3. **Add a teacher**

   ```bash
   node scripts/hash-password.mjs "your password"
   ```

   Run the printed `INSERT` against the remote database:

   ```bash
   npx wrangler d1 execute screencast --remote --command "INSERT INTO teachers ..."
   ```

4. **Set the secrets**

   ```bash
   npx wrangler secret put SESSION_SECRET
   npx wrangler secret put SFU_APP_SECRET
   npx wrangler secret put TURN_KEY_ID
   npx wrangler secret put TURN_KEY_API_TOKEN
   ```

   `SFU_APP_ID` lives in `wrangler.jsonc` under `vars`.

5. **Deploy**

   ```bash
   npm run deploy
   ```

## TURN is not optional on school networks

WebRTC needs UDP. Most school filters block it, which shows up as the broadcast
starting and then dying ~15 seconds later, with students seeing a black screen.

Create a TURN key at **Dashboard → Realtime → TURN Server** and set
`TURN_KEY_ID` / `TURN_KEY_API_TOKEN`. `GET /api/turn-credentials?code=XXXXXX`
mints short-lived ICE servers for the browser; without it the app falls back to
STUN only and will fail behind a strict firewall.

If you cannot use Cloudflare TURN, any TURN provider works — replace the
`iceServers` array in `public/common.js`.

## URLs

| URL | Purpose |
| --- | --- |
| `/teacher.html` | Teacher console |
| `/` | Student join screen |
| `/join=ABC123` | Auto-join a classroom |
| `/join/ABC123` | Same, slash form (safer to paste) |

## Teacher controls

- Start / stop screen sharing, with a live preview
- Force full screen on every student device
- Disable audio for everyone, or per device
- **Manage device** reveals per-device actions: rename, lower hand, change classroom, disconnect
- Polls with optional result sharing, and a global raise-hands toggle
