// Thin client for the Cloudflare Realtime SFU REST API.
// Verify these paths and body shapes against the current Realtime docs before deploying.
// Only this file talks to rtc.live.cloudflare.com, and only the Worker holds the App Secret.

import type { Env } from "./types";

interface SessionDescription {
  type: "offer" | "answer";
  sdp: string;
}

interface TracksResponse {
  sessionDescription: SessionDescription;
  requiresImmediateRenegotiation?: boolean;
  tracks?: unknown[];
}

async function sfu<T>(env: Env, path: string, method: "POST" | "PUT", body?: unknown): Promise<T> {
  const res = await fetch(`https://rtc.live.cloudflare.com/v1/apps/${env.SFU_APP_ID}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.SFU_APP_SECRET}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { errorDescription?: string };
  if (!res.ok) {
    throw new Error(`Realtime SFU ${method} ${path} failed (${res.status}): ${data.errorDescription ?? "unknown"}`);
  }
  return data;
}

/** Create a new Realtime session (one per publisher, and one per subscriber). */
export async function newSession(env: Env): Promise<string> {
  const data = await sfu<{ sessionId: string }>(env, "/sessions/new", "POST");
  return data.sessionId;
}

/** Add tracks to a session. Local tracks come from a publisher offer; remote tracks reference another session. */
export function addTracks(env: Env, sessionId: string, body: unknown): Promise<TracksResponse> {
  return sfu<TracksResponse>(env, `/sessions/${sessionId}/tracks/new`, "POST", body);
}

/** Send the subscriber's SDP answer back to the SFU. */
export function renegotiate(env: Env, sessionId: string, answer: SessionDescription): Promise<unknown> {
  return sfu(env, `/sessions/${sessionId}/renegotiate`, "PUT", { sessionDescription: answer });
}
