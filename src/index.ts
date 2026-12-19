import { ClassroomRoom } from "./classroom";
import { signToken, verifyToken, verifyPassword, hashPassword } from "./auth";
import { newSession, addTracks, renegotiate } from "./sfu";
import type { Env } from "./types";

export { ClassroomRoom };

const SESSION_TTL_SECONDS = 8 * 60 * 60;
const CODE_RE = /^[A-Z2-9]{6}$/;
const SESSION_ID_RE = /^[\w-]{8,128}$/;
const TRACK_RE = /^(screen|audio)-[\w-]{4,40}$/;
const BROWSER_ID_RE = /^[\w-]{8,64}$/;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

interface Teacher {
  id: number;
  username: string;
}

function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
}

function fail(message: string, status = 400): Response {
  return json({ error: message }, status);
}

async function readJson<T>(req: Request): Promise<Partial<T> | null> {
  try {
    return (await req.json()) as Partial<T>;
  } catch {
    return null;
  }
}

function randomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

function excludedIps(env: Env): string[] {
  return (env.EXCLUDED_IPS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

function roomStub(env: Env, code: string) {
  return env.CLASSROOM.get(env.CLASSROOM.idFromName(code));
}

/** Cookie attributes. "Secure" is skipped on plain http so local dev works in every browser. */
function cookie(url: URL, value: string, maxAge: number): string {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `cb_session=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure}`;
}

/** Returns the signed-in teacher, or throws a 401 Response (caught in fetch()). */
async function teacher(req: Request, env: Env): Promise<Teacher> {
  const match = (req.headers.get("Cookie") ?? "").match(/(?:^|;\s*)cb_session=([^;]+)/);
  if (match) {
    const session = await verifyToken<{ tid: number; exp: number }>(match[1], env.SESSION_SECRET).catch(() => null);
    if (session) {
      const row = await env.DB.prepare("SELECT id, username FROM teachers WHERE id = ?")
        .bind(session.tid)
        .first<Teacher>();
      if (row) return row;
    }
  }
  throw fail("Teacher sign-in required", 401);
}

async function ownedClassroom(env: Env, teacherId: number, code: string) {
  return env.DB.prepare("SELECT id, code, name FROM classrooms WHERE code = ? AND teacher_id = ?")
    .bind(code, teacherId)
    .first<{ id: number; code: string; name: string }>();
}

async function login(req: Request, env: Env, url: URL): Promise<Response> {
  const body = await readJson<{ username: string; password: string }>(req);
  if (!body?.username || !body?.password) return fail("Username and password are required", 400);

  const row = await env.DB.prepare("SELECT id, username, password_hash FROM teachers WHERE username = ?")
    .bind(body.username.trim().toLowerCase())
    .first<Teacher & { password_hash: string }>();
  if (!row || !(await verifyPassword(body.password, row.password_hash))) {
    return fail("Invalid username or password", 401);
  }

  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const token = await signToken({ tid: row.id, exp }, env.SESSION_SECRET);
  return json({ teacher: { id: row.id, username: row.username } }, 200, {
    "Set-Cookie": cookie(url, token, SESSION_TTL_SECONDS),
  });
}

async function handleApi(req: Request, env: Env, url: URL): Promise<Response> {
  const p = url.pathname;
  const m = req.method;

  // ---------- auth ----------
  if (p === "/api/auth/login" && m === "POST") return login(req, env, url);
  if (p === "/api/auth/logout" && m === "POST") {
    return json({ ok: true }, 200, { "Set-Cookie": cookie(url, "", 0) });
  }
  if (p === "/api/auth/me" && m === "GET") {
    return json({ teacher: await teacher(req, env) });
  }

  // ---------- teacher accounts (any signed-in teacher) ----------
  if (p === "/api/teachers" && m === "GET") {
    await teacher(req, env);
    const { results } = await env.DB.prepare(
      "SELECT username, created_at FROM teachers ORDER BY username",
    ).all();
    return json({ teachers: results });
  }

  if (p === "/api/teachers" && m === "POST") {
    await teacher(req, env);
    const b = await readJson<{ username: string; password: string }>(req);
    const username = (b?.username ?? "").trim().toLowerCase();
    const password = b?.password ?? "";
    if (!/^[a-z0-9._-]{3,40}$/.test(username)) {
      return fail("Username must be 3 to 40 characters: letters, numbers, dot, dash, or underscore");
    }
    if (password.length < 12) return fail("Password must be at least 12 characters");
    const hash = await hashPassword(password);
    try {
      await env.DB.prepare("INSERT INTO teachers (username, password_hash) VALUES (?, ?)")
        .bind(username, hash)
        .run();
    } catch {
      return fail("That username already exists", 409);
    }
    return json({ ok: true, username }, 201);
  }

  // ---------- classrooms (teacher) ----------
  if (p === "/api/classroom/create" && m === "POST") {
    const t = await teacher(req, env);
    const body = await readJson<{ name: string }>(req);
    const name = body?.name?.trim();
    if (!name || name.length > 80) return fail("Classroom name is required (max 80 characters)");
    // Retry on the rare code collision.
    for (let i = 0; i < 5; i++) {
      const code = randomCode();
      try {
        await env.DB.prepare("INSERT INTO classrooms (code, name, teacher_id) VALUES (?, ?, ?)")
          .bind(code, name, t.id)
          .run();
        return json({ code, name }, 201);
      } catch {
        // duplicate code, try again
      }
    }
    return fail("Could not create a classroom. Try again.", 500);
  }

  if (p === "/api/classroom/mine" && m === "GET") {
    const t = await teacher(req, env);
    const { results } = await env.DB.prepare(
      "SELECT code, name, active FROM classrooms WHERE teacher_id = ? ORDER BY created_at DESC, id DESC",
    )
      .bind(t.id)
      .all();
    return json({ classrooms: results });
  }

  if (p === "/api/classroom/delete" && m === "POST") {
    const t = await teacher(req, env);
    const b = await readJson<{ code: string }>(req);
    const c = b && CODE_RE.test(b.code ?? "") ? await ownedClassroom(env, t.id, b.code!) : null;
    if (!c) return fail("Classroom not found", 404);
    await roomStub(env, c.code).fetch("https://room/stop", { method: "POST" });
    await env.DB.prepare("DELETE FROM classrooms WHERE id = ? AND teacher_id = ?").bind(c.id, t.id).run();
    return json({ ok: true });
  }

  // ---------- classroom by code (public): info, join, student websocket ----------
  const cm = p.match(/^\/api\/classroom\/([A-Z2-9]{6})(\/ws|\/join)?$/);
  if (cm) {
    const code = cm[1];
    const sub = cm[2];
    const room = await env.DB.prepare("SELECT code, name, active FROM classrooms WHERE code = ?")
      .bind(code)
      .first();
    if (!room) return fail("Classroom not found", 404);
    if (!sub && m === "GET") return json(room);
    if (sub === "/join" && m === "POST") return json({ ok: true, ...room });
    if (sub === "/ws" && m === "GET") {
      if (req.headers.get("Upgrade") !== "websocket") return fail("Expected a WebSocket upgrade", 426);
      const h = new Headers(req.headers);
      h.set("X-Role", "viewer");
      const bid = url.searchParams.get("bid") ?? "";
      h.set("X-Browser-Id", BROWSER_ID_RE.test(bid) ? bid : "");
      return roomStub(env, code).fetch("https://room/ws", { headers: h });
    }
  }

  // ---------- teacher websocket ----------
  const tw = p.match(/^\/api\/teacher\/ws\/([A-Z2-9]{6})$/);
  if (tw && m === "GET") {
    const t = await teacher(req, env);
    const c = await ownedClassroom(env, t.id, tw[1]);
    if (!c) return fail("Classroom not found", 404);
    if (req.headers.get("Upgrade") !== "websocket") return fail("Expected a WebSocket upgrade", 426);
    const h = new Headers(req.headers);
    h.set("X-Role", "teacher");
    return roomStub(env, c.code).fetch("https://room/ws", { headers: h });
  }

  // ---------- broadcast (teacher) ----------
  if (p === "/api/sfu/publish" && m === "POST") {
    const t = await teacher(req, env);
    const b = await readJson<{ code: string; sdp: string; mids: { video: string; audio?: string | null } }>(req);
    if (!b || !CODE_RE.test(b.code ?? "") || !b.sdp || !b.mids?.video) return fail("Invalid publish request");
    if (!(await ownedClassroom(env, t.id, b.code!))) return fail("Classroom not found", 404);

    const sessionId = await newSession(env);
    const id = crypto.randomUUID().slice(0, 8);
    const trackName = `screen-${id}`;
    const audioTrackName = b.mids.audio ? `audio-${id}` : null;

    const tracks: Array<{ location: string; trackName: string; mid: string }> = [
      { location: "local", trackName, mid: b.mids.video },
    ];
    if (audioTrackName && b.mids.audio) {
      tracks.push({ location: "local", trackName: audioTrackName, mid: b.mids.audio });
    }

    const res = await addTracks(env, sessionId, {
      sessionDescription: { type: "offer", sdp: b.sdp },
      tracks,
    });
    return json({ sessionId, trackName, audioTrackName, sessionDescription: res.sessionDescription });
  }

  if (p === "/api/broadcast/start" && m === "POST") {
    const t = await teacher(req, env);
    const b = await readJson<{ code: string; sessionId: string; trackName: string; audioTrackName: string | null }>(req);
    if (
      !b ||
      !CODE_RE.test(b.code ?? "") ||
      !SESSION_ID_RE.test(b.sessionId ?? "") ||
      !TRACK_RE.test(b.trackName ?? "") ||
      (b.audioTrackName != null && !TRACK_RE.test(b.audioTrackName))
    ) {
      return fail("Invalid broadcast request");
    }
    const c = await ownedClassroom(env, t.id, b.code!);
    if (!c) return fail("Classroom not found", 404);

    const inserted = await env.DB.prepare(
      "INSERT INTO broadcasts (classroom_id, teacher_id, status) VALUES (?, ?, 'live')",
    )
      .bind(c.id, t.id)
      .run();
    const res = await roomStub(env, c.code).fetch("https://room/start", {
      method: "POST",
      body: JSON.stringify({
        broadcastId: inserted.meta.last_row_id,
        sessionId: b.sessionId,
        trackName: b.trackName,
        audioTrackName: b.audioTrackName ?? null,
      }),
    });
    return json(await res.json());
  }

  if (p === "/api/broadcast/stop" && m === "POST") {
    const t = await teacher(req, env);
    const b = await readJson<{ code: string }>(req);
    const c = b && CODE_RE.test(b.code ?? "") ? await ownedClassroom(env, t.id, b.code!) : null;
    if (!c) return fail("Classroom not found", 404);
    await roomStub(env, c.code).fetch("https://room/stop", { method: "POST" });
    return json({ ok: true });
  }

  if (p === "/api/broadcast/force" && m === "POST") {
    const t = await teacher(req, env);
    const b = await readJson<{ code: string; enabled: boolean }>(req);
    const c = b && CODE_RE.test(b.code ?? "") ? await ownedClassroom(env, t.id, b.code!) : null;
    if (!c) return fail("Classroom not found", 404);
    await roomStub(env, c.code).fetch("https://room/force", {
      method: "POST",
      body: JSON.stringify({ enabled: !!b!.enabled }),
    });
    return json({ ok: true });
  }

  if (p === "/api/broadcast/status" && m === "GET") {
    const t = await teacher(req, env);
    const code = url.searchParams.get("code") ?? "";
    const c = CODE_RE.test(code) ? await ownedClassroom(env, t.id, code) : null;
    if (!c) return fail("Classroom not found", 404);
    return roomStub(env, c.code).fetch("https://room/state");
  }

  // ---------- SFU signaling (students, only for the live publisher session) ----------
  if (p === "/api/sfu/subscribe" && m === "POST") {
    const b = await readJson<{ code: string; publisherSessionId: string; trackName: string; audioTrackName: string | null }>(req);
    if (
      !b ||
      !CODE_RE.test(b.code ?? "") ||
      !SESSION_ID_RE.test(b.publisherSessionId ?? "") ||
      !TRACK_RE.test(b.trackName ?? "") ||
      (b.audioTrackName != null && !TRACK_RE.test(b.audioTrackName))
    ) {
      return fail("Invalid subscribe request");
    }
    const state = await roomStub(env, b.code!)
      .fetch("https://room/state")
      .then((r) => r.json<{ active: boolean; sessionId: string | null; trackName: string | null; audioTrackName: string | null }>());
    if (
      !state.active ||
      state.sessionId !== b.publisherSessionId ||
      state.trackName !== b.trackName ||
      (state.audioTrackName ?? null) !== (b.audioTrackName ?? null)
    ) {
      return fail("No matching active broadcast", 409);
    }

    const sessionId = await newSession(env);
    const tracks: Array<{ location: string; sessionId: string; trackName: string }> = [
      { location: "remote", sessionId: b.publisherSessionId, trackName: b.trackName },
    ];
    if (b.audioTrackName) {
      tracks.push({ location: "remote", sessionId: b.publisherSessionId, trackName: b.audioTrackName });
    }
    const res = await addTracks(env, sessionId, { tracks });
    return json({
      sessionId,
      sessionDescription: res.sessionDescription,
      requiresImmediateRenegotiation: res.requiresImmediateRenegotiation ?? false,
    });
  }

  if (p === "/api/sfu/answer" && m === "POST") {
    const b = await readJson<{ code: string; sessionId: string; sdp: string }>(req);
    if (!b || !CODE_RE.test(b.code ?? "") || !SESSION_ID_RE.test(b.sessionId ?? "") || !b.sdp) {
      return fail("Invalid answer request");
    }
    await renegotiate(env, b.sessionId!, { type: "answer", sdp: b.sdp });
    return json({ ok: true });
  }

  // ---------- devices (teacher) ----------
  if (p === "/api/devices" && m === "GET") {
    const t = await teacher(req, env);
    const { results } = await env.DB.prepare(
      `SELECT d.id, d.display_name, d.ip_address, d.is_excluded, d.last_seen, c.code AS classroom_code
         FROM devices d JOIN classrooms c ON c.id = d.classroom_id
        WHERE c.teacher_id = ? ORDER BY d.display_name`,
    )
      .bind(t.id)
      .all();
    return json({ devices: results });
  }

  if (p === "/api/devices/register" && m === "POST") {
    const t = await teacher(req, env);
    const b = await readJson<{ classroomCode: string; displayName: string; ipAddress?: string }>(req);
    const c = b && CODE_RE.test(b.classroomCode ?? "") ? await ownedClassroom(env, t.id, b.classroomCode!) : null;
    if (!c) return fail("Classroom not found", 404);
    const name = b!.displayName?.trim();
    if (!name || name.length > 80) return fail("displayName is required (max 80 characters)");
    const ip = b!.ipAddress?.trim() || null;
    const excluded = ip !== null && excludedIps(env).includes(ip) ? 1 : 0;
    await env.DB.prepare(
      "INSERT INTO devices (classroom_id, display_name, ip_address, is_excluded) VALUES (?, ?, ?, ?)",
    )
      .bind(c.id, name, ip, excluded)
      .run();
    return json({ ok: true, excluded: excluded === 1 }, 201);
  }

  const dm = p.match(/^\/api\/devices\/(\d+)\/exclude$/);
  if (dm && m === "POST") {
    const t = await teacher(req, env);
    const b = await readJson<{ excluded: boolean }>(req);
    await env.DB.prepare(
      `UPDATE devices SET is_excluded = ?
        WHERE id = ? AND classroom_id IN (SELECT id FROM classrooms WHERE teacher_id = ?)`,
    )
      .bind(b?.excluded ? 1 : 0, Number(dm[1]), t.id)
      .run();
    return json({ ok: true });
  }

  return fail("Not found", 404);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith("/api/")) return await handleApi(req, env, url);
      // Everything else is a static asset (normally served before the Worker runs).
      return env.ASSETS.fetch(req);
    } catch (err) {
      if (err instanceof Response) return err;
      console.error("Unhandled error", err);
      return fail("Server error. Check the Worker logs.", 500);
    }
  },
} satisfies ExportedHandler<Env>;
