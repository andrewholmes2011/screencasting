# EduCore Classroom Broadcast (v2)

Teacher shares a screen at `/teacher`; students open `/`, type a 6-character code, and watch. Built on Cloudflare Workers + Durable Objects + D1 + the Realtime SFU.

## Run locally
```bash
npm install
cp dev.vars.example .dev.vars        # fill in SESSION_SECRET and SFU_APP_SECRET
npm run db:migrate:local
npm run hash-password -- "a-long-password"
npx wrangler d1 execute screencast --local --command \
  "INSERT INTO teachers (username, password_hash) VALUES ('teacher1', 'PASTE_HASH');"
npm run dev                          # http://localhost:8787  and  /teacher
```
Screen sharing needs a real Realtime SFU app (`SFU_APP_ID` in `wrangler.jsonc`, `SFU_APP_SECRET` as a secret).

## Deploy
```bash
npm run db:migrate:remote
npx wrangler secret put SESSION_SECRET
npx wrangler secret put SFU_APP_SECRET
npm run deploy
```

## Pages
- `/` student: enter code (or open `/join=CODE`), live view, polls, raise hand.
- `/teacher` dashboard tabs: Broadcast, Interact, Devices, Classrooms, Teachers. (`/teachadd` redirects to the Teachers tab.)

## What changed in v2
- Fixed: every teacher query selected a non-existent `is_admin` column, so login and all teacher APIs failed.
- Fixed: `package.json` DB name (`classroom-broadcast`) now matches `wrangler.jsonc` (`screencast`).
- Fixed: students and teachers opened two WebSockets each (student sockets had no browser ID, so roster/audio/move controls missed them). Now one socket each.
- Fixed: viewer count was off by one on connect and double-counted; now unique browsers.
- Fixed: after a teacher reload, a stale broadcast could not be ended; the End button now works.
- Fixed: `Secure` cookie broke login on plain-http local dev in some browsers.
- Fixed: classroom code collisions now retry; WS endpoints reject non-upgrade requests.
- Removed dead `join-from-urls.js`; teacher management merged into the dashboard.
- Reload in the same student tab rejoins the last code (sessionStorage).
- Student pop-out (Chrome/Edge): floating Raise hand / poll-answer buttons. Teacher pop-out: Pause screenshare, Mute all, Enable/Disable hands, End broadcast.
- Pause screenshare shows a "paused" overlay on every student screen and pauses their video until resumed.
- New UI: dark grid, mono labels, red accent, list rows with status pills.

## Still to verify / known limits
Not run against a live Cloudflare account. Stream quality (teacher Broadcast tab) defaults to "Sharp text" (1080p at 15 fps, best for reading); use "Smooth motion" for video and "Weak PC or Wi-Fi" only when needed. Check `src/sfu.ts` paths against the current Realtime SFU docs. Password-only auth (consider Cloudflare Access), no login rate limit, and `/api/sfu/answer` does not tie a session to a viewer.
