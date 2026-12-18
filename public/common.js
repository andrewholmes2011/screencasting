/* Shared helpers for the teacher and student pages. */

const $ = (id) => document.getElementById(id);

const RTC_CONFIG = {
  iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }],
  bundlePolicy: "max-bundle",
};

let icePromise = null;

/** JSON fetch that throws a useful error instead of silently returning HTML. */
async function api(path, options = {}) {
  const opts = { credentials: "same-origin", ...options };
  if (opts.body && typeof opts.body !== "string") {
    opts.body = JSON.stringify(opts.body);
    opts.headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
  }
  const res = await fetch(path, opts);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const message = (data && data.error) || `Request failed (${res.status})`;
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }
  return data;
}

/**
 * ICE servers for this classroom. TURN is what lets WebRTC through school
 * firewalls that block UDP. Falls back to plain STUN if TURN is not configured.
 */
async function getIceServers(code) {
  if (!icePromise) {
    icePromise = api(`/api/turn-credentials?code=${encodeURIComponent(code)}`)
      .then((data) => (data && data.iceServers) || RTC_CONFIG.iceServers)
      .catch(() => RTC_CONFIG.iceServers);
  }
  return icePromise;
}

function browserId() {
  const KEY = "educore_bid";
  let id = localStorage.getItem(KEY);
  if (!id || !/^[\w-]{8,64}$/.test(id)) {
    id = crypto.randomUUID();
    localStorage.setItem(KEY, id);
  }
  return id;
}

function wsUrl(path) {
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.host}${path}`;
}

/** Waits for ICE gathering. The SFU needs complete SDP, so a short timeout truncates it. */
function waitForIce(pc, timeoutMs = 10000) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    const finish = () => {
      pc.removeEventListener("icegatheringstatechange", onChange);
      clearTimeout(timer);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === "complete") finish();
    };
    pc.addEventListener("icegatheringstatechange", onChange);
    const timer = setTimeout(finish, timeoutMs);
  });
}

/**
 * True when the SDP carries a candidate the SFU can actually reach.
 * Chrome hides host candidates behind mDNS (.local), which a remote server cannot resolve.
 */
function hasUsableCandidate(pc) {
  return (pc.localDescription?.sdp ?? "")
    .split("\n")
    .filter((line) => line.startsWith("a=candidate:"))
    .some((line) => / typ (srflx|relay) /.test(line) || (/ typ host /.test(line) && !/\.local/.test(line)));
}

function setStatus(el, text, tone) {
  if (!el) return;
  const dot = el.querySelector(".dot");
  if (dot) dot.className = `dot ${tone || ""}`.trim();
  const label = el.querySelector(".label");
  if (label) label.textContent = text;
  else el.textContent = text;
}

function showNotice(el, message, tone) {
  if (!el) return;
  el.textContent = message;
  el.className = `notice ${tone || ""}`.trim();
  el.classList.remove("hidden");
}

function hideNotice(el) {
  if (el) el.classList.add("hidden");
}

/** Parses /join=CODE and /join/CODE. */
function codeFromUrl() {
  const match = location.pathname.match(/^\/join=?\/?([A-Za-z2-9]{6})\/?$/);
  return match ? match[1].toUpperCase() : null;
}
