import type { Classroom, Env, Teacher } from "./types";
import {
  clearSessionCookie,
  createSessionToken,
  hashPassword,
  readCookie,
  readSessionToken,
  sessionCookie,
  verifyPassword,
} from "./auth";
import { addTracks, generateIceServers, newSession, renegotiate } from "./sfu";
import { ClassroomRoom } from "./classroom";

export { ClassroomRoom };

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_RE = /^[A-Z2-9]{6}$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const TRACK_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BROWSER_ID_RE = /^[\w-]{8,64}$/;

// ---------- response helpers ----------

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

const fail = (message: string, status = 400): Response => json({ error: message }, status);

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const data = await req.json();
    return data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function newCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

// ---------- data helpers ----------

async function currentTeacher(req: Request, env: Env): Promise<Teacher | null> {
  const token = readCookie(req);
  if (!token) return null;
  const id = await readSessionToken(env.SESSION_SECRET, token);
  if (id === null) return null;
  return env.DB.prepare("SELECT * FROM teachers WHERE id = ?").bind(id).first<Teacher>();
}

async function ownedClassroom(env: Env, teacherId: number, code: string): Promise<Classroom | null> {
  if (!CODE_RE.test(code)) return null;
  return env.DB.prepare("SELECT * FROM classrooms WHERE code = ? AND teacher_id = ? AND active = 1")
    .bind(code, teacherId)
    .first<Classroom>();
}

async function publicClassroom(env: Env, code: string): Promise<Classroom | null> {
  if (!CODE_RE.test(code)) return null;
  return env.DB.prepare("SELECT * FROM classrooms WHERE code = ? AND active = 1").bind(code).first<Classroom>();
}

const roomStub = (env: Env, code: string) => env.CLASSROOM.get(env.CLASSROOM.idFromName(code));

// ---------- worker ----------

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    const m = req.method;

    if (!p.startsWith("/api/")) return env.ASSETS.fetch(req);

    try {
      // ---------- auth ----------

      if (p === "/api/auth/login" && m === "POST") {
        const body = await readJson(req);
        const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
        const password = typeof body?.password === "string" ? body.password : "";
        if (!email || !password) return fail("Email and password are required", 400);

        const teacher = await env.DB.prepare("SELECT * FROM teachers WHERE email = ?")
          .bind(email)
          .first<Teacher>();
        if (!teacher) return fail("Incorrect email or password", 401);
        if (!(await verifyPassword(password, teacher.password_hash, teacher.password_salt))) {
          return fail("Incorrect email or password", 401);
        }

        const token = await createSessionToken(env.SESSION_SECRET, teacher.id);
        return new Response(JSON.stringify({ ok: true, email: teacher.email }), {
          status: 200,
          headers: { "Content-Type": "application/json", "Set-Cookie": sessionCookie(token) },
        });
      }

      if (p === "/api/auth/logout" && m === "POST") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json", "Set-Cookie": clearSessionCookie() },
        });
      }

      if (p === "/api/auth/me" && m === "GET") {
        const teacher = await currentTeacher(req, env);
        if (!teacher) return fail("Not signed in", 401);
        return json({ id: teacher.id, email: teacher.email });
      }

      // ---------- classrooms (teacher) ----------

      if (p === "/api/classrooms" && m === "GET") {
        const teacher = await currentTeacher(req, env);
        if (!teacher) return fail("Not signed in", 401);
        const rows = await env.DB.prepare(
          "SELECT id, code, name, active, created_at FROM classrooms WHERE teacher_id = ? ORDER BY id DESC",
        )
          .bind(teacher.id)
          .all();
        return json(rows.results ?? []);
      }

      if (p === "/api/classrooms" && m === "POST") {
        const teacher = await currentTeacher(req, env);
        if (!teacher) return fail("Not signed in", 401);
        const body = await readJson(req);
        const name = typeof body?.name === "string" ? body.name.trim().slice(0, 60) : "";
        if (!name) return fail("Classroom name is required", 400);

        for (let attempt = 0; attempt < 5; attempt++) {
          const code = newCode();
          try {
            const inserted = await env.DB.prepare(
              "INSERT INTO classrooms (code, name, teacher_id) VALUES (?, ?, ?)",
            )
              .bind(code, name, teacher.id)
              .run();
            return json({ id: inserted.meta.last_row_id, code, name, active: 1 });
          } catch {
            /* code collision — try another */
          }
        }
        return fail("Could not allocate a classroom code", 500);
      }

      const del = p.match(/^\/api\/classrooms\/(\d+)$/);
      if (del && m === "DELETE") {
        const teacher = await currentTeacher(req, env);
        if (!teacher) return fail("Not signed in", 401);
        await env.DB.prepare("UPDATE classrooms SET active = 0 WHERE id = ? AND teacher_id = ?")
          .bind(Number(del[1]), teacher.id)
          .run();
        return json({ ok: true });
      }

      // ---------- public classroom ----------

      const cm = p.match(/^\/api\/classroom\/([A-Z2-9]{6})(\/ws)?$/);
      if (cm) {
        const code = cm[1];
        if (cm[2]) {
          const bid = url.searchParams.get("bid") ?? "";
          const headers = new Headers(req.headers);
          headers.set("X-Role", "viewer");
          headers.set("X-Browser-Id", BROWSER_ID_RE.test(bid) ? bid : "");
          return roomStub(env, code).fetch(new Request("https://room/ws", { headers }));
        }
        const room = await publicClassroom(env, code);
        if (!room) return fail("Classroom not found", 404);
        return json({ code: room.code, name: room.name, active: room.active });
      }

      // ---------- teacher websocket ----------

      const tm = p.match(/^\/api\/teacher\/ws\/([A-Z2-9]{6})$/);
      if (tm) {
        const teacher = await currentTeacher(req, env);
        if (!teacher) return fail("Not signed in", 401);
        const room = await ownedClassroom(env, teacher.id, tm[1]);
        if (!room) return fail("Classroom not found", 404);
        const headers = new Headers(req.headers);
        headers.set("X-Role", "teacher");
        return roomStub(env, tm[1]).fetch(new Request("https://room/ws", { headers }));
      }

      // ---------- ICE servers (TURN) ----------

      if (p === "/api/turn-credentials" && m === "GET") {
        const code = (url.searchParams.get("code") ?? "").toUpperCase();
        const room = await publicClassroom(env, code);
        if (!room) return fail("Classroom not found", 404);

        const iceServers = await generateIceServers(env);
        if (!iceServers) return json({ iceServers: null });
        return json({ iceServers });
      }

      // ---------- SFU ----------

      if (p === "/api/sfu/publish" && m === "POST") {
        const teacher = await currentTeacher(req, env);
        if (!teacher) return fail("Not signed in", 401);
        const body = await readJson(req);
        const code = typeof body?.code === "string" ? body.code.toUpperCase() : "";
        const room = await ownedClassroom(env, teacher.id, code);
        if (!room) return fail("Classroom not found", 404);
        if (typeof body?.sdp !== "string" || !body.sdp) return fail("sdp is required", 400);

        const sessionId = await newSession(env);
        const tracks = [
          { location: "local" as const, trackName: "video", mid: String(body.videoMid ?? "0") },
        ];
        if (typeof body.audioMid === "string") {
          tracks.push({ location: "local" as const, trackName: "audio", mid: body.audioMid });
        }

        const result = await addTracks(env, sessionId, {
          sessionDescription: { type: "offer", sdp: body.sdp },
          tracks,
        });

        const inserted = await env.DB.prepare(
          "INSERT INTO broadcasts (classroom_id, teacher_id, status) VALUES (?, ?, 'live')",
        )
          .bind(room.id, teacher.id)
          .run();

        return json({
          sessionId,
          broadcastId: inserted.meta.last_row_id,
          sessionDescription: result.sessionDescription,
          requiresImmediateRenegotiation: !!result.requiresImmediateRenegotiation,
        });
      }

      if (p === "/api/sfu/subscribe" && m === "POST") {
        const body = await readJson(req);
        const code = typeof body?.code === "string" ? body.code.toUpperCase() : "";
        const room = await publicClassroom(env, code);
        if (!room) return fail("Classroom not found", 404);

        const publisherSessionId = String(body?.publisherSessionId ?? "");
        const trackName = String(body?.trackName ?? "");
        if (!SESSION_ID_RE.test(publisherSessionId)) return fail("publisherSessionId is invalid", 400);
        if (!TRACK_RE.test(trackName)) return fail("trackName is invalid", 400);

        const tracks = [
          { location: "remote" as const, sessionId: publisherSessionId, trackName },
        ];
        const audioTrackName = body?.audioTrackName;
        if (typeof audioTrackName === "string" && TRACK_RE.test(audioTrackName)) {
          tracks.push({ location: "remote" as const, sessionId: publisherSessionId, trackName: audioTrackName });
        }

        const sessionId = await newSession(env);
        const result = await addTracks(env, sessionId, { tracks });

        return json({
          sessionId,
          sessionDescription: result.sessionDescription,
          requiresImmediateRenegotiation: !!result.requiresImmediateRenegotiation,
        });
      }

      if (p === "/api/sfu/answer" && m === "POST") {
        const body = await readJson(req);
        const sessionId = String(body?.sessionId ?? "");
        const sdp = typeof body?.sdp === "string" ? body.sdp : "";
        if (!SESSION_ID_RE.test(sessionId) || !sdp) return fail("sessionId and sdp are required", 400);
        const result = await renegotiate(env, sessionId, { type: "answer", sdp });
        return json({ sessionDescription: result.sessionDescription ?? null });
      }

      // ---------- broadcast ----------

      if (p === "/api/broadcast/start" && m === "POST") {
        const teacher = await currentTeacher(req, env);
        if (!teacher) return fail("Not signed in", 401);
        const body = await readJson(req);
        const code = typeof body?.code === "string" ? body.code.toUpperCase() : "";
        const room = await ownedClassroom(env, teacher.id, code);
        if (!room) return fail("Classroom not found", 404);
        if (typeof body?.sessionId !== "string") return fail("sessionId is required", 400);

        await roomStub(env, code).fetch("https://room/start", {
          method: "POST",
          body: JSON.stringify({
            broadcastId: Number(body.broadcastId ?? 0),
            sessionId: body.sessionId,
            trackName: "video",
            audioTrackName: typeof body.audioTrackName === "string" ? body.audioTrackName : null,
          }),
        });
        return json({ ok: true });
      }

      if (p === "/api/broadcast/stop" && m === "POST") {
        const teacher = await currentTeacher(req, env);
        if (!teacher) return fail("Not signed in", 401);
        const body = await readJson(req);
        const code = typeof body?.code === "string" ? body.code.toUpperCase() : "";
        const room = await ownedClassroom(env, teacher.id, code);
        if (!room) return fail("Classroom not found", 404);

        await roomStub(env, code).fetch("https://room/stop", { method: "POST" });
        await env.DB.prepare(
          "UPDATE broadcasts SET status = 'ended', ended_at = datetime('now') WHERE classroom_id = ? AND status = 'live'",
        )
          .bind(room.id)
          .run();
        return json({ ok: true });
      }

      if (p === "/api/broadcast/force" && m === "POST") {
        const teacher = await currentTeacher(req, env);
        if (!teacher) return fail("Not signed in", 401);
        const body = await readJson(req);
        const code = typeof body?.code === "string" ? body.code.toUpperCase() : "";
        const room = await ownedClassroom(env, teacher.id, code);
        if (!room) return fail("Classroom not found", 404);

        await roomStub(env, code).fetch("https://room/force", {
          method: "POST",
          body: JSON.stringify({ enabled: !!body?.enabled }),
        });
        return json({ ok: true });
      }

      if (p === "/api/broadcast/status" && m === "GET") {
        const teacher = await currentTeacher(req, env);
        if (!teacher) return fail("Not signed in", 401);
        const code = (url.searchParams.get("code") ?? "").toUpperCase();
        const room = await ownedClassroom(env, teacher.id, code);
        if (!room) return fail("Classroom not found", 404);
        const res = await roomStub(env, code).fetch("https://room/state");
        return json(await res.json());
      }

      // ---------- device inventory ----------

      if (p === "/api/devices" && m === "GET") {
        const teacher = await currentTeacher(req, env);
        if (!teacher) return fail("Not signed in", 401);
        const code = (url.searchParams.get("code") ?? "").toUpperCase();
        const room = await ownedClassroom(env, teacher.id, code);
        if (!room) return fail("Classroom not found", 404);
        const rows = await env.DB.prepare(
          "SELECT id, display_name, ip_address, is_excluded, last_seen FROM devices WHERE classroom_id = ? ORDER BY id DESC",
        )
          .bind(room.id)
          .all();
        return json(rows.results ?? []);
      }

      const dcm = p.match(/^\/api\/devices\/(\d+)\/classroom$/);
      if (dcm && m === "POST") {
        const teacher = await currentTeacher(req, env);
        if (!teacher) return fail("Not signed in", 401);
        const body = await readJson(req);
        const target = await ownedClassroom(env, teacher.id, String(body?.classroomCode ?? "").toUpperCase());
        if (!target) return fail("Target classroom not found", 404);

        await env.DB.prepare(
          `UPDATE devices SET classroom_id = ?
            WHERE id = ? AND classroom_id IN (SELECT id FROM classrooms WHERE teacher_id = ?)`,
        )
          .bind(target.id, Number(dcm[1]), teacher.id)
          .run();
        return json({ ok: true });
      }

      return fail("Not found", 404);
    } catch (err) {
      console.error("unhandled", err);
      return fail("Server error", 500);
    }
  },
};
