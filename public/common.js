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

// Pop-out windows (Document Picture-in-Picture) are separate documents, so $() searches them too.
const POP_DOCS = new Set();
const $ = (id) => {
  let n = document.getElementById(id);
  if (!n) for (const d of POP_DOCS) { n = d.getElementById(id); if (n) break; }
  return n;
};

const canPopout = () => "documentPictureInPicture" in window;

/**
 * Moves the given elements into a small always-on-top window (Chrome/Edge 116+).
 * Everything is moved back when the window closes. Must be called from a click.
 */
async function openPopout(els, { width = 480, height = 300, onClose } = {}) {
  const win = await window.documentPictureInPicture.requestWindow({ width, height });
  document.querySelectorAll('link[rel="stylesheet"]').forEach((l) => {
    const n = win.document.createElement("link");
    n.rel = "stylesheet"; n.href = l.href;
    win.document.head.appendChild(n);
  });
  win.document.body.className = `${document.body.className} popout`;
  win.document.title = document.title;

  const homes = els.map((el) => {
    const marker = document.createComment("popout-home");
    el.parentNode.insertBefore(marker, el);
    return { el, marker };
  });
  POP_DOCS.add(win.document);
  homes.forEach(({ el }) => win.document.body.appendChild(el));

  win.addEventListener("pagehide", () => {
    homes.forEach(({ el, marker }) => { if (marker.parentNode) marker.parentNode.replaceChild(el, marker); });
    POP_DOCS.delete(win.document);
    if (onClose) onClose();
  });
  return win;
}

const LOGO = `<svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true"><path d="M2 20V9h3v11zm5 0V4h3v16zm5 0V12h3v8zm5 0V7h3v13z" fill="#ff2d3d"/></svg>`;
document.querySelectorAll("[data-logo]").forEach((n) => (n.innerHTML = LOGO));
