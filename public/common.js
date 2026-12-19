// Shared helpers for every page.
const RTC_CONFIG = { iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }] };

async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// Give ICE a moment to gather host candidates, but never hold up the connection for long.
function waitForIce(pc, timeoutMs = 400) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    const finish = () => {
      pc.removeEventListener("icegatheringstatechange", check);
      clearTimeout(timer);
      resolve();
    };
    const check = () => { if (pc.iceGatheringState === "complete") finish(); };
    pc.addEventListener("icegatheringstatechange", check);
    const timer = setTimeout(finish, timeoutMs);
  });
}

function wsUrl(path) {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${path}`;
}

// A random ID kept in this browser. One vote and one raised hand per browser.
function browserId() {
  let id = localStorage.getItem("cb_bid");
  if (!id || !/^[\w-]{8,64}$/.test(id)) {
    id = crypto.randomUUID();
    localStorage.setItem("cb_bid", id);
  }
  return id;
}

const $ = (id) => document.getElementById(id);

const LOGO = `<svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true"><path d="M2 20V9h3v11zm5 0V4h3v16zm5 0V12h3v8zm5 0V7h3v13z" fill="#ff2d3d"/></svg>`;
document.querySelectorAll("[data-logo]").forEach((n) => (n.innerHTML = LOGO));
