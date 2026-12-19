// Student viewer. One WebSocket carries broadcast state, audio, polls and hands.
// Viewers only watch. Nothing here sends input to the teacher's computer.

const S = {
  code: null, ws: null, wsRetry: 0, wsTimer: null, pingTimer: null,
  pc: null, media: null, publisher: null, trackName: null, audioTrackName: null,
  force: false, soundOn: false, audioAllowed: true, resubTimer: null,
  myVote: null, myHand: false, handsOn: false,
};

function setConn(text, kind) { $("connBadge").textContent = text; $("connBadge").className = `badge ${kind}`; }
function setLive(text, kind) { $("liveBadge").textContent = text; $("liveBadge").className = `badge ${kind}`; }
function showNotice(text) { $("notice").textContent = text || ""; }
function showScreen(name) {
  $("waitingView").classList.toggle("hidden", name !== "waiting");
  $("liveView").classList.toggle("hidden", name !== "live");
}
function updateForceBanner() {
  $("forceBanner").classList.toggle("hidden", !(S.force && S.publisher && !document.fullscreenElement));
}
function applyMute() { $("video").muted = !(S.soundOn && S.audioAllowed); }

function setAudioAllowed(allowed) {
  S.audioAllowed = allowed;
  applyMute();
  $("soundBtn").disabled = !allowed;
  $("soundBtn").textContent = allowed ? (S.soundOn ? "Mute" : "Turn on sound") : "Audio off";
}

// ---------- joining ----------
async function joinByCode(raw) {
  const code = (raw || "").trim().toUpperCase();
  $("joinError").textContent = "";
  if (!/^[A-Z2-9]{6}$/.test(code)) {
    $("joinError").textContent = "Codes are 6 characters (letters and numbers).";
    return false;
  }
  let room;
  try {
    room = await api(`/api/classroom/${code}`);
  } catch {
    $("joinError").textContent = "That classroom code was not found. Check with your teacher.";
    return false;
  }
  S.code = code;
  sessionStorage.setItem("cb_code", code); // a reload in this tab rejoins
  $("classLabel").textContent = room.name ? `${room.name} · ${code}` : code;
  $("classLabel").classList.remove("hidden");
  $("popBtn").classList.remove("hidden");
  connect();
  return true;
}

$("joinForm").addEventListener("submit", (e) => { e.preventDefault(); joinByCode($("codeInput").value); });
$("codeInput").addEventListener("input", (e) => { e.target.value = e.target.value.toUpperCase(); });

// ---------- websocket (state, audio, polls, hands; no polling) ----------
function connect() {
  clearTimeout(S.wsTimer);
  clearInterval(S.pingTimer);
  if (S.ws) { S.ws.onclose = null; S.ws.close(); }

  setConn("Connecting…", "warn");
  const ws = new WebSocket(wsUrl(`/api/classroom/${S.code}/ws?bid=${encodeURIComponent(browserId())}`));
  S.ws = ws;

  ws.onopen = () => {
    S.wsRetry = 0;
    setConn("Connected", "ok");
    S.pingTimer = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send("ping"); }, 25000);
  };

  ws.onmessage = (e) => {
    if (e.data === "pong") return;
    let msg; try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === "state") handleState(msg);
    else if (msg.type === "audio") setAudioAllowed(!!msg.enabled);
    else if (msg.type === "interact") renderInteract(msg);
    else if (msg.type === "move") { sessionStorage.setItem("cb_code", msg.code); location.href = "/join=" + msg.code; }
  };

  ws.onclose = (e) => {
    clearInterval(S.pingTimer);
    if (S.ws !== ws) return;
    if (e.code === 4001) {
      tearDownPeer();
      S.publisher = S.trackName = S.audioTrackName = null;
      S.code = null;
      sessionStorage.removeItem("cb_code");
      $("classLabel").classList.add("hidden");
      $("popBtn").classList.add("hidden");
      if (popWin) popWin.close();
      $("interactPanel").classList.add("hidden");
      setConn("Disconnected", "warn");
      showScreen("waiting");
      showNotice("Your teacher disconnected this device. Ask them to let you back in.");
      return;
    }
    setConn("Reconnecting…", "warn");
    S.wsTimer = setTimeout(connect, Math.min(1000 * 2 ** S.wsRetry++, 10000));
  };
}

function applyPause(paused) {
  S.paused = !!paused;
  $("pauseOverlay").classList.toggle("hidden", !S.paused);
  const v = $("video");
  if (S.paused) v.pause();
  else if (S.publisher) v.play().catch(() => {});
}

function handleState(s) {
  S.force = !!s.forceFullscreen;
  applyPause(s.active && s.paused);

  if (!s.active) {
    if (S.publisher) {
      tearDownPeer();
      S.publisher = S.trackName = S.audioTrackName = null;
      showNotice("The teacher has ended the broadcast. You are back on the waiting screen.");
    }
    showScreen("waiting");
    updateForceBanner();
    return;
  }

  // Same broadcast and healthy connection: nothing to do.
  if (s.sessionId === S.publisher && S.pc && !["failed", "closed"].includes(S.pc.connectionState)) {
    updateForceBanner();
    return;
  }

  S.publisher = s.sessionId;
  S.trackName = s.trackName;
  S.audioTrackName = s.audioTrackName;
  showNotice("");
  updateForceBanner();
  subscribe();
}

// ---------- WebRTC subscribe via Cloudflare Realtime SFU ----------
function tearDownPeer() {
  clearTimeout(S.resubTimer);
  if (S.pc) { S.pc.onconnectionstatechange = null; S.pc.close(); S.pc = null; }
  S.media = null;
  $("video").srcObject = null;
}

function scheduleResubscribe(delayMs) {
  clearTimeout(S.resubTimer);
  S.resubTimer = setTimeout(() => {
    const healthy = S.pc && S.pc.connectionState === "connected";
    if (S.publisher && !healthy) subscribe();
  }, delayMs);
}

async function subscribe() {
  tearDownPeer();
  const { publisher: publisherSessionId, trackName, audioTrackName } = S;
  showScreen("live");
  setLive("Connecting…", "warn");

  const pc = new RTCPeerConnection(RTC_CONFIG);
  S.pc = pc;
  S.media = new MediaStream();
  $("video").srcObject = S.media;
  applyMute();

  pc.ontrack = (e) => {
    lowDelay(e.receiver);
    S.media.addTrack(e.track);
    setLive("Live", "live");
    if (!S.paused) $("video").play().catch(() => {});
  };

  pc.onconnectionstatechange = () => {
    if (S.pc !== pc) return;
    if (pc.connectionState === "connected") setLive("Live", "live");
    if (pc.connectionState === "failed") { setLive("Reconnecting…", "warn"); scheduleResubscribe(2000); }
    if (pc.connectionState === "disconnected") { setLive("Unstable…", "warn"); scheduleResubscribe(5000); }
  };

  try {
    const sub = await api("/api/sfu/subscribe", {
      method: "POST",
      body: { code: S.code, publisherSessionId, trackName, audioTrackName },
    });
    if (S.pc !== pc) return;
    await pc.setRemoteDescription(sub.sessionDescription);
    await pc.setLocalDescription(await pc.createAnswer());
    await waitForIce(pc);
    if (S.pc !== pc) return;
    await api("/api/sfu/answer", {
      method: "POST",
      body: { code: S.code, sessionId: sub.sessionId, sdp: pc.localDescription.sdp },
    });
  } catch {
    if (S.pc !== pc) return;
    setLive("Retrying…", "warn");
    scheduleResubscribe(3000);
  }
}

// Ask the browser for a small playback buffer: low delay, but still smooth.
function lowDelay(receiver) {
  // A small buffer (100 ms) keeps playback smooth on school Wi-Fi. Zero causes stutter and dropped frames.
  try { if ("jitterBufferTarget" in receiver) receiver.jitterBufferTarget = 100; } catch { /* unsupported */ }
  try { if ("playoutDelayHint" in receiver) receiver.playoutDelayHint = 0.1; } catch { /* unsupported */ }
}

// Every 2 seconds: keep the low-delay hints applied and show the current buffer + network delay.
let lastJb = null;
setInterval(async () => {
  const pc = S.pc;
  if (!pc || pc.connectionState !== "connected") { $("latency").textContent = ""; lastJb = null; return; }
  pc.getReceivers().forEach(lowDelay);
  try {
    let jb = null, rtt = null;
    (await pc.getStats()).forEach((r) => {
      if (r.type === "inbound-rtp" && r.kind === "video") jb = { d: r.jitterBufferDelay, n: r.jitterBufferEmittedCount };
      if (r.type === "candidate-pair" && r.state === "succeeded" && r.currentRoundTripTime != null) rtt = r.currentRoundTripTime;
    });
    let bufMs = null;
    if (jb && lastJb && jb.n > lastJb.n) bufMs = ((jb.d - lastJb.d) / (jb.n - lastJb.n)) * 1000;
    lastJb = jb;
    if (bufMs != null) $("latency").textContent = `~${Math.round(bufMs + (rtt ?? 0) * 500)} ms`;
  } catch { /* stats unavailable */ }
}, 2000);

// ---------- polls and hands ----------
function sendMsg(obj) { if (S.ws && S.ws.readyState === WebSocket.OPEN) S.ws.send(JSON.stringify(obj)); }

function renderInteract(msg) {
  S.lastInteract = msg;
  const p = msg.poll;
  S.handsOn = !!msg.handsOn;
  S.myHand = !!msg.myHand;
  S.myVote = msg.myVote ?? null;

  const idle = !p && !S.handsOn;
  // In the pop-out window the panel always shows, so students can see it is waiting.
  $("interactPanel").classList.toggle("hidden", idle && !popWin);
  $("idleMsg").classList.toggle("hidden", !idle);
  $("pollBox").classList.toggle("hidden", !p);
  $("raiseBtn").classList.toggle("hidden", !S.handsOn);
  $("raiseBtn").textContent = S.myHand ? "Lower hand" : "Raise hand";
  if (!p) return;

  $("pollQ").textContent = p.question;
  const opts = $("pollOpts");
  opts.innerHTML = "";
  p.options.forEach((label, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `btn ${S.myVote === i ? "primary" : "ghost"}`;
    b.textContent = label;
    b.disabled = !p.open || S.myVote !== null;
    b.addEventListener("click", () => sendMsg({ type: "poll:vote", index: i }));
    opts.appendChild(b);
  });

  let info = "";
  if (!p.open) info = "The poll is closed.";
  else if (S.myVote !== null) info = "Thanks, your answer was sent.";
  if (p.counts) {
    info += `${info ? " " : ""}Results: ${p.options.map((o, i) => `${o}: ${p.counts[i] || 0}`).join(", ")} (${p.total || 0} total)`;
  }
  $("pollInfo").textContent = info;
}
$("raiseBtn").addEventListener("click", () => sendMsg({ type: "hand:toggle" }));

// ---------- sound (browsers block audio until the student clicks) ----------
$("soundBtn").addEventListener("click", () => {
  if (!S.audioAllowed) return;
  S.soundOn = !S.soundOn;
  applyMute();
  $("soundBtn").textContent = S.soundOn ? "Mute" : "Turn on sound";
  if (S.soundOn) $("video").play().catch(() => {});
});

// ---------- pop-out window: just the Raise hand / answer buttons, floating on top ----------
let popWin = null;

async function togglePopout() {
  if (popWin) return popWin.close();
  if (!canPopout()) return alert("Pop-out needs a recent Chrome or Edge on a computer.");
  try {
    popWin = await openPopout([$("interactPanel")], {
      width: 340, height: 240,
      onClose: () => { popWin = null; $("popBtn").textContent = "Pop out"; renderInteract(S.lastInteract || {}); },
    });
    $("popBtn").textContent = "Bring back";
    renderInteract(S.lastInteract || {});
  } catch (err) { console.warn("Pop-out failed", err); }
}
$("popBtn").addEventListener("click", togglePopout);

// ---------- full screen (always user-initiated) ----------
function enterFullScreen() {
  if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {});
}
$("forceEnterBtn").addEventListener("click", enterFullScreen);
$("fsBtn").addEventListener("click", () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else enterFullScreen();
});
document.addEventListener("fullscreenchange", () => {
  $("fsBtn").textContent = document.fullscreenElement ? "Exit full screen" : "Full screen";
  updateForceBanner();
});

// ---------- startup: /join=CODE link, or a code remembered by this tab ----------
setConn("Enter code", "idle");
showScreen("waiting");
(function start() {
  // Servers may redirect "/join=CODE" to "/join%3DCODE", so decode before matching.
  let path = location.pathname;
  try { path = decodeURIComponent(path); } catch { /* keep raw */ }
  const m = path.match(/^\/join[=\/]?([A-Za-z2-9]{6})\/?$/);
  const code = m ? m[1].toUpperCase() : sessionStorage.getItem("cb_code");
  if (m) history.replaceState({}, "", "/");
  if (code) { $("codeInput").value = code; joinByCode(code); }
})();
