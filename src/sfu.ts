// Thin client for the Cloudflare Realtime SFU.
// Docs: https://developers.cloudflare.com/realtime/sfu/

import type { Env } from "./types";

const BASE = "https://rtc.live.cloudflare.com/v1";

export interface SfuTrack {
  location: "local" | "remote";
  trackName: string;
  mid?: string;
  sessionId?: string;
}

export interface SfuSessionDescription {
  type: "offer" | "answer";
  sdp: string;
}

async function call<T>(env: Env, path: string, method: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}/apps/${env.SFU_APP_ID}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.SFU_APP_SECRET}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`SFU ${method} ${path} failed (${res.status}): ${detail.slice(0, 300)}`);
  }
  return (await res.json()) as T;
}

export async function newSession(env: Env): Promise<string> {
  const data = await call<{ sessionId: string }>(env, "/sessions/new", "POST", {});
  return data.sessionId;
}

export interface TracksResult {
  sessionDescription?: SfuSessionDescription;
  requiresImmediateRenegotiation?: boolean;
  tracks?: Array<{ mid?: string; trackName?: string; error?: { errorCode?: string; description?: string } }>;
}

export function addTracks(
  env: Env,
  sessionId: string,
  body: { sessionDescription?: SfuSessionDescription; tracks: SfuTrack[] },
): Promise<TracksResult> {
  return call<TracksResult>(env, `/sessions/${sessionId}/tracks/new`, "POST", body);
}

export function renegotiate(
  env: Env,
  sessionId: string,
  sessionDescription: SfuSessionDescription,
): Promise<{ sessionDescription?: SfuSessionDescription }> {
  return call(env, `/sessions/${sessionId}/renegotiate`, "PUT", { sessionDescription });
}

export function closeTracks(env: Env, sessionId: string, trackNames: string[]): Promise<unknown> {
  return call(env, `/sessions/${sessionId}/tracks/close`, "PUT", {
    tracks: trackNames.map((trackName) => ({ trackName })),
    force: false,
  });
}

/** Short-lived ICE servers. TURN is what gets WebRTC through school firewalls. */
export async function generateIceServers(env: Env, ttl = 86_400): Promise<unknown | null> {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return null;

  const res = await fetch(
    `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ttl }),
    },
  );
  if (!res.ok) return null;
  const data = (await res.json()) as { iceServers?: unknown };
  return data.iceServers ?? null;
}
