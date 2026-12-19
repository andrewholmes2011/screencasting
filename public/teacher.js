// Teacher dashboard. One WebSocket per selected classroom carries status, polls, hands and the roster.

const S = {
  code: null, stream: null, pc: null, sessionId: null,
  ws: null, wsRetry: 0, wsTimer: null, pingTimer: null,
  force: false, serverActive: false,
  handsOn: false, audioOn: true, manage: false, last: null, paused: false,
};
// Quality presets. For text, fewer frames per second means more data per frame, so it is far sharper
// at the same bitrate and adds no delay. Pick "Smooth" when you are playing video or animations.
const QUALITY = {
  sharp:    { w: 1920, h: 1080, fps: 15, video: 8_000_000,  hint: "text",   degrade: "maintain-resolution" },
  ultra:    { w: 2560, h: 1440, fps: 10, video: 10_000_000, hint: "text",   degrade: "maintain-resolution" },
  smooth:   { w: 1920, h: 1080, fps: 30, video: 6_000_000,  hint: "detail", degrade: "maintain-resolution" },
  fast:     { w: 1280, h: 720,  fps: 30, video: 2_500_000,  hint: "motion", degrade: "maintain-framerate" },
};
const TABS = ["broadcast", "interact", "devices", "classrooms", "teachers"];

function showError(msg) { $("errorBox").textContent = msg || ""; }
function setBadge(text, kind) {
  for (const id of ["statusBadge", "miniBadge"]) { $(id).textContent = text; $(id).className = `badge ${kind}`; }
}

// ---------- views and tabs ----------
function showView(loggedIn, username) {
  $("loginView").classList.toggle("hidden", loggedIn);
  $("dashView").classList.toggle("hidden", !loggedIn);
  $("nav").classList.toggle("hidden", !loggedIn);
  $("logoutBtn").classList.toggle("hidden", !loggedIn);
  $("avatar").classList.toggle("hidden", !loggedIn);
  if (username) $("avatar").textContent = username.slice(0, 2);
}

function showTab(name) {
  if (!TABS.includes(name)) name = "broadcast";
  document.querySelectorAll("[data-panel]").forEach((p) => p.classList.toggle("hidden", p.dataset.panel !== name));
  document.querySelectorAll("#nav [data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  if (location.hash !== `#${name}`) history.replaceState({}, "", `#${name}`);
  if (name === "teachers") loadTeachers();
}
document.querySelectorAll("#nav [data-tab]").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
window.addEventListener("hashchange", () => showTab(location.hash.slice(1)));

// ---------- auth ----------
async function init() {
  try {
    const { teacher } = await api("/api/auth/me");
    showView(true, teacher.username);
    showTab(location.hash.slice(1));
    await loadClassrooms();
  } catch {
    showView(false);
  }
}

$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("loginError").textContent = "";
  try {
    const { teacher } = await api("/api/auth/login", {
      method: "POST",
      body: { username: $("username").value.trim(), password: $("password").value },
    });
    $("password").value = "";
    showView(true, teacher.username);
    showTab(location.hash.slice(1));
    await loadClassrooms();
  } catch (err) {
    $("loginError").textContent = err.message;
  }
});

$("logoutBtn").addEventListener("click", async () => {
  await stopBroadcast();
  await api("/api/auth/logout", { method: "POST" }).catch(() => {});
  location.reload();
});

// ---------- classrooms ----------
let classrooms = [];

async function loadClassrooms(preferCode) {
  ({ classrooms } = await api("/api/classroom/mine"));
  const sel = $("classSelect");
  sel.innerHTML = "";
  for (const c of classrooms) sel.append(new Option(c.name, c.code));
  if (!classrooms.length) sel.append(new Option("No classrooms yet. Create one in Classrooms.", ""));
  const want = preferCode || S.code;
  if (want && classrooms.some((c) => c.code === want)) sel.value = want;
  selectClassroom(classrooms.length ? sel.value : null);
  renderClassList();
}

function selectClassroom(code) {
  S.code = code || null;
  $("accessCode").textContent = code ?? "—";
  $("codePill").textContent = code ?? "—";
  $("joinLink").textContent = code ? `${location.origin}/join=${code}` : "";
  $("startBtn").disabled = !code;
  $("forceBtn").disabled = !code;
  S.serverActive = false;
  S.last = null;
  renderBroadcastUi();
  renderForceButton();
  syncInteractButtons();
  renderRoster([], null);
  renderPollResults(null);
  connectSocket();
}

function renderClassList() {
  const box = $("classList");
  box.innerHTML = "";
  if (!classrooms.length) { box.innerHTML = '<div class="row-item compact muted">No classrooms yet.</div>'; return; }
  for (const c of classrooms) {
    const row = document.createElement("div");
    row.className = "row-item";
    const tag = document.createElement("span"); tag.className = "tag"; tag.textContent = "Class";
    const title = document.createElement("span"); title.className = "title"; title.textContent = c.name;
    const code = document.createElement("span"); code.className = "pill"; code.textContent = c.code;
    const use = document.createElement("button"); use.className = "btn ghost small"; use.type = "button"; use.textContent = "Select";
    use.addEventListener("click", () => {
      if (S.stream) return alert("Stop the current broadcast before switching classrooms.");
      $("classSelect").value = c.code; selectClassroom(c.code); showTab("broadcast");
    });
    const del = document.createElement("button"); del.className = "btn danger small"; del.type = "button"; del.textContent = "Delete";
    del.addEventListener("click", () => deleteClassroom(c));
    row.append(tag, title, code, use, del);
    box.appendChild(row);
  }
}

$("classSelect").addEventListener("change", (e) => {
  if (S.stream) { showError("Stop the current broadcast before switching classrooms."); e.target.value = S.code; return; }
  selectClassroom(e.target.value);
});

$("createBtn").addEventListener("click", async () => {
  $("classError").textContent = "";
  const name = $("newClassName").value.trim();
  if (!name) return ($("classError").textContent = "Enter a classroom name first.");
  try {
    const { code } = await api("/api/classroom/create", { method: "POST", body: { name } });
    $("newClassName").value = "";
    await loadClassrooms(code);
  } catch (err) { $("classError").textContent = err.message; }
});
$("newClassName").addEventListener("keydown", (e) => { if (e.key === "Enter") $("createBtn").click(); });

async function deleteClassroom(c) {
  if (S.stream && c.code === S.code) return ($("classError").textContent = "Stop the broadcast before deleting this classroom.");
  if (!confirm(`Delete “${c.name}” (${c.code})? Students will lose access. This cannot be undone.`)) return;
  try {
    await api("/api/classroom/delete", { method: "POST", body: { code: c.code } });
    await loadClassrooms(c.code === S.code ? null : S.code);
  } catch (err) { $("classError").textContent = err.message; }
}

// ---------- forced full screen ----------
function renderForceButton() {
  $("forceBtn").textContent = S.force ? "Disable forced screen" : "Enable forced screen";
}
$("forceBtn").addEventListener("click", async () => {
  if (!S.code) return;
  showError("");
  try { await api("/api/broadcast/force", { method: "POST", body: { code: S.code, enabled: !S.force } }); }
  catch (err) { showError(err.message); }
});

// ---------- websocket ----------
function send(obj) { if (S.ws && S.ws.readyState === WebSocket.OPEN) S.ws.send(JSON.stringify(obj)); }

function connectSocket() {
  clearTimeout(S.wsTimer);
  clearInterval(S.pingTimer);
  if (S.ws) { S.ws.onclose = null; S.ws.close(); S.ws = null; }
  if (!S.code) return;

  const ws = new WebSocket(wsUrl(`/api/teacher/ws/${S.code}`));
  S.ws = ws;

  ws.onopen = () => {
    S.wsRetry = 0;
    if (S.sessionId) sendPublishing();
    S.pingTimer = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send("ping"); }, 25000);
  };

  ws.onmessage = (e) => {
    if (e.data === "pong") return;
    let msg; try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === "state") onState(msg);
    else if (msg.type === "interact") renderInteract(msg);
  };

  ws.onclose = () => {
    clearInterval(S.pingTimer);
    if (S.ws !== ws) return;
    S.wsTimer = setTimeout(connectSocket, Math.min(1000 * 2 ** S.wsRetry++, 10000));
  };
}

function sendPublishing() {
  if (S.sessionId) send({ type: "publishing", sessionId: S.sessionId });
}

function onState(s) {
  S.force = !!s.forceFullscreen;
  S.serverActive = !!s.active;
  S.paused = !!s.paused;
  if (s.audioOn !== undefined) S.audioOn = s.audioOn !== false;
  renderForceButton();
  const vtxt = `${s.viewers} ${s.viewers === 1 ? "VIEWER" : "VIEWERS"}`;
  $("viewerCount").textContent = vtxt;
  $("miniViewers").textContent = vtxt;
  renderBroadcastUi();
}

// Buttons and badge reflect both this tab's stream and what the server thinks is live.
function renderBroadcastUi() {
  renderBroadcastUiInner();
  $("miniStop").disabled = $("stopBtn").disabled;
  renderQuickControls();
}

// The same three controls live on the Broadcast tab and in the pop-out window.
function renderQuickControls() {
  const live = !!(S.stream || S.serverActive);
  const pauseText = S.paused ? "Resume screenshare" : "Pause screenshare";
  const muteText = S.audioOn ? "Mute all" : "Unmute all";
  const handsText = S.handsOn ? "Disable hands" : "Enable hands";
  for (const id of ["pauseBtn", "miniPause"]) {
    $(id).textContent = pauseText;
    $(id).disabled = !live;
    $(id).classList.toggle("primary", S.paused);
    $(id).classList.toggle("ghost", !S.paused);
  }
  for (const id of ["muteAllBtn", "miniAudio"]) {
    $(id).textContent = muteText;
    $(id).disabled = !S.code;
    $(id).classList.toggle("danger", !S.audioOn);
    $(id).classList.toggle("ghost", S.audioOn);
  }
  for (const id of ["handsQuickBtn", "miniHands"]) {
    $(id).textContent = handsText;
    $(id).disabled = !S.code;
  }
  if (S.paused && live) setBadge("Paused", "warn");
}
function renderBroadcastUiInner() {
  if (S.stream) {
    setBadge("Live", "live");
    $("startBtn").disabled = true;
    $("stopBtn").disabled = false;
  } else if (S.serverActive) {
    // A broadcast is registered but this tab isn't publishing it (e.g. after a page reload).
    setBadge("Stale broadcast", "warn");
    $("startBtn").disabled = true;
    $("stopBtn").disabled = false;
  } else {
    setBadge("Not broadcasting", "idle");
    $("startBtn").disabled = !S.code;
    $("stopBtn").disabled = true;
  }
}

// ---------- broadcast ----------
async function startBroadcast() {
  showError("");
  if (!S.code || S.stream) return;

  if (!navigator.mediaDevices?.getDisplayMedia) {
    return showError("This browser or connection can't share the screen. Use a current Chrome, Edge or Firefox over HTTPS.");
  }
  const q = QUALITY[$("qualitySel").value] || QUALITY.sharp;
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: q.w, max: q.w }, height: { ideal: q.h, max: q.h }, frameRate: { ideal: q.fps, max: q.fps } },
      audio: true,
    });
  } catch {
    return showError("Screen selection was cancelled or blocked by the browser.");
  }

  $("startBtn").disabled = true;
  setBadge("Starting…", "warn");

  const videoTrack = stream.getVideoTracks()[0];
  videoTrack.contentHint = q.hint;
  const audioTrack = stream.getAudioTracks()[0] || null;
  if (!audioTrack) showError("No sound is being shared. To include sound, start again and tick “Share audio” in the picker.");

  let pc = null;
  try {
    pc = new RTCPeerConnection(RTC_CONFIG);
    const videoTx = pc.addTransceiver(videoTrack, { direction: "sendonly", streams: [stream] });
    const audioTx = audioTrack ? pc.addTransceiver(audioTrack, { direction: "sendonly", streams: [stream] }) : null;

    await pc.setLocalDescription(await pc.createOffer());
    // Set bitrate and priority now so the very first frames already obey them.
    await applySenderSettings(videoTx, q.video, q.degrade, q.fps);
    if (audioTx) await applySenderSettings(audioTx, 96_000, "maintain-framerate");
    await waitForIce(pc);

    const pub = await api("/api/sfu/publish", {
      method: "POST",
      body: { code: S.code, sdp: pc.localDescription.sdp, mids: { video: videoTx.mid, audio: audioTx ? audioTx.mid : null } },
    });
    await pc.setRemoteDescription(pub.sessionDescription);

    await applySenderSettings(videoTx, q.video, q.degrade, q.fps);
    if (audioTx) await applySenderSettings(audioTx, 96_000, "maintain-framerate");

    await api("/api/broadcast/start", {
      method: "POST",
      body: { code: S.code, sessionId: pub.sessionId, trackName: pub.trackName, audioTrackName: pub.audioTrackName ?? null },
    });

    S.pc = pc;
    S.stream = stream;
    S.sessionId = pub.sessionId;
    sendPublishing();

    videoTrack.onended = () => stopBroadcast();
    pc.onconnectionstatechange = () => {
      if (S.pc === pc && pc.connectionState === "failed") {
        showError("The connection to the classroom server was lost. Click Start screen sharing to resume.");
        stopBroadcast();
      }
    };

    $("preview").srcObject = stream;
    renderBroadcastUi();
  } catch (err) {
    if (pc) pc.close();
    stream.getTracks().forEach((t) => t.stop());
    showError(err.message || "Could not start the broadcast.");
    renderBroadcastUi();
  }
}

// Bitrate and priority must be set after negotiation, once the encoder parameters exist.
async function applySenderSettings(tx, maxBitrate, degradation, maxFramerate) {
  try {
    const params = tx.sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = maxBitrate;
    if (maxFramerate) params.encodings[0].maxFramerate = maxFramerate;
    params.encodings[0].priority = "high";
    params.encodings[0].networkPriority = "high";
    params.degradationPreference = degradation;
    await tx.sender.setParameters(params);
  } catch { /* not supported in this browser; the defaults are fine */ }
}

async function stopBroadcast() {
  const hadLocal = !!(S.stream || S.pc);
  if (S.stream) { S.stream.getTracks().forEach((t) => { t.onended = null; t.stop(); }); }
  if (S.pc) { S.pc.onconnectionstatechange = null; S.pc.close(); }
  S.stream = null; S.pc = null; S.sessionId = null;
  $("preview").srcObject = null;
  if (S.code && (hadLocal || S.serverActive)) {
    await api("/api/broadcast/stop", { method: "POST", body: { code: S.code } }).catch(() => {});
  }
  S.serverActive = false;
  S.paused = false;
  renderBroadcastUi();
}

// What the browser is really sending (helps diagnose blur): size, fps, bitrate, and why it is limited.
let lastSent = null;
setInterval(async () => {
  const box = $("sendStats");
  if (!S.pc) { box.textContent = ""; lastSent = null; return; }
  try {
    let v = null;
    (await S.pc.getStats()).forEach((r) => { if (r.type === "outbound-rtp" && r.kind === "video") v = r; });
    if (!v) return;
    let kbps = "…";
    if (lastSent && v.timestamp > lastSent.timestamp) kbps = Math.round(((v.bytesSent - lastSent.bytesSent) * 8) / (v.timestamp - lastSent.timestamp)) + " kbps";
    lastSent = { bytesSent: v.bytesSent, timestamp: v.timestamp };
    const limit = v.qualityLimitationReason && v.qualityLimitationReason !== "none" ? ` · limited by ${v.qualityLimitationReason}` : "";
    box.textContent = `Sending ${v.frameWidth || "?"}×${v.frameHeight || "?"} · ${Math.round(v.framesPerSecond || 0)} fps · ${kbps}${limit}`;
  } catch { /* stats unavailable */ }
}, 2000);

$("qualitySel").addEventListener("change", () => {
  if (S.stream) showError("Quality changes apply the next time you start sharing.");
});
const togglePause = () => send({ type: "pause", on: !S.paused });
const toggleMuteAll = () => send({ type: "audio:global", enabled: !S.audioOn });
const toggleHands = () => send({ type: "hands:enable", on: !S.handsOn });
$("pauseBtn").addEventListener("click", togglePause);
$("miniPause").addEventListener("click", togglePause);
$("muteAllBtn").addEventListener("click", toggleMuteAll);
$("miniAudio").addEventListener("click", toggleMuteAll);
$("handsQuickBtn").addEventListener("click", toggleHands);
$("miniHands").addEventListener("click", toggleHands);
$("miniStop").addEventListener("click", stopBroadcast);
$("miniLower").addEventListener("click", () => send({ type: "hands:lower" }));

let ctlWin = null;
$("popCtlBtn").addEventListener("click", async () => {
  if (ctlWin) return ctlWin.close();
  if (!canPopout()) return showError("Pop-out needs a recent Chrome or Edge on a computer.");
  try {
    ctlWin = await openPopout([$("miniPanel")], { width: 360, height: 200, onClose: () => { ctlWin = null; $("popCtlBtn").textContent = "Pop out controls"; } });
    $("popCtlBtn").textContent = "Close pop-out";
  } catch (err) { showError("Could not open the pop-out window."); }
});
$("startBtn").addEventListener("click", startBroadcast);
$("stopBtn").addEventListener("click", stopBroadcast);
$("fullscreenBtn").addEventListener("click", () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else $("previewStage").requestFullscreen?.();
});
document.addEventListener("fullscreenchange", () => {
  $("fullscreenBtn").textContent = document.fullscreenElement ? "Exit full screen" : "Full screen";
});
// Free the stage if the tab closes mid-broadcast; the server also ends it after 15 seconds.
window.addEventListener("pagehide", () => { if (S.stream) S.stream.getTracks().forEach((t) => t.stop()); });

// ---------- interact: polls, hands, audio ----------
function syncInteractButtons() {
  const has = !!S.code;
  $("startPollBtn").disabled = !has;
  $("handsBtn").disabled = !has;
  $("manageBtn").disabled = !has;
  $("audioAllBtn").disabled = !has;
  if (!has) { $("lowerHandsBtn").disabled = true; $("endPollBtn").disabled = true; $("clearPollBtn").disabled = true; }
}

function renderInteract(s) {
  S.last = s;
  S.handsOn = !!s.handsOn;
  S.audioOn = s.audioOn !== false;

  $("handsBtn").textContent = s.handsOn ? "Disable hands" : "Enable hands";
  $("handsCount").textContent = `${s.handsRaised || 0} ${s.handsRaised === 1 ? "HAND" : "HANDS"} RAISED`;
  $("lowerHandsBtn").disabled = !S.code || !(s.handsRaised > 0);
  $("audioAllBtn").textContent = S.audioOn ? "Disable audio" : "Enable audio";
  $("miniHandsCount").textContent = $("handsCount").textContent;
  $("miniLower").disabled = $("lowerHandsBtn").disabled;
  renderQuickControls();

  const p = s.poll;
  $("endPollBtn").disabled = !(p && p.open);
  $("clearPollBtn").disabled = !p;
  $("pollShare").checked = !!(p && p.shareResults);
  $("pollStatus").textContent = !p ? "No poll yet." : p.open ? `Open: ${p.question}` : `Closed: ${p.question}`;

  renderPollResults(p);
  renderRoster(s.roster || [], p);
}

function renderPollResults(p) {
  const box = $("pollResults");
  box.innerHTML = "";
  if (!p) return;
  const counts = p.counts || [];
  const total = p.total || 0;
  p.options.forEach((label, i) => {
    const n = counts[i] || 0;
    const pct = total ? Math.round((n / total) * 100) : 0;
    const row = document.createElement("div"); row.className = "poll-row";
    const name = document.createElement("span"); name.textContent = label;
    const track = document.createElement("div"); track.className = "poll-track";
    const bar = document.createElement("div"); bar.className = "poll-bar"; bar.style.width = `${pct}%`;
    track.appendChild(bar);
    const count = document.createElement("span"); count.className = "poll-count"; count.textContent = `${n} · ${pct}%`;
    row.append(name, track, count);
    box.appendChild(row);
  });
}

function renderRoster(devices, p) {
  const box = $("rosterList");
  box.innerHTML = "";
  if (!devices.length) { box.innerHTML = '<div class="row-item compact muted">No devices connected.</div>'; return; }
  for (const d of devices) {
    const parts = [];
    if (p) parts.push(d.voted ? `Voted ${d.voted}` : "Not voted");
    if (d.hand) parts.push("✋ Hand raised");
    if (d.audio === false) parts.push("🔇 Audio off");

    const row = document.createElement("div");
    row.className = "row-item compact";
    const tag = document.createElement("span"); tag.className = "tag hollow"; tag.textContent = "Device";
    const name = document.createElement("span"); name.className = "title roster-name"; name.textContent = d.name ? `${d.name} (${d.device})` : d.device;
    const status = document.createElement("span");
    status.className = `pill ${d.hand ? "warn" : "ok"}`;
    status.textContent = parts.join(" · ") || "Connected";
    row.append(tag, name, status);
    if (S.manage) row.appendChild(deviceActions(d));
    box.appendChild(row);
  }
}

function deviceActions(d) {
  const wrap = document.createElement("div");
  wrap.className = "device-actions";
  const mk = (label, fn, { danger = false, disabled = false } = {}) => {
    const b = document.createElement("button");
    b.type = "button"; b.className = `btn small ${danger ? "danger" : "ghost"}`;
    b.textContent = label; b.disabled = disabled; b.addEventListener("click", fn);
    wrap.appendChild(b);
  };
  const label = d.name || d.device;
  mk("Rename", () => {
    const name = prompt(`Nickname for ${label}`, d.name || "");
    if (name !== null) send({ type: "device:rename", device: d.device, name });
  });
  mk("Lower hand", () => send({ type: "device:lower-hand", device: d.device }), { disabled: !d.hand });
  mk(d.audio === false ? "Enable audio" : "Disable audio", () => send({ type: "device:audio", device: d.device, enabled: d.audio === false }));
  mk("Change classroom", () => {
    const code = prompt(`Move ${label} to classroom code:`);
    if (code) send({ type: "device:move", device: d.device, code: code.trim().toUpperCase() });
  });
  mk("Disconnect", () => { if (confirm(`Disconnect ${label}?`)) send({ type: "device:disconnect", device: d.device }); }, { danger: true });
  return wrap;
}

$("startPollBtn").addEventListener("click", () => {
  const err = (t) => ($("pollError").textContent = t);
  err("");
  const question = $("pollQuestion").value.trim();
  const options = $("pollOptions").value.split(",").map((s) => s.trim()).filter(Boolean);
  if (!S.code) return err("Select a classroom first.");
  if (!question) return err("Type a question first.");
  if (options.length < 2 || options.length > 10) return err("Enter 2 to 10 options.");
  if (options.some((o) => o.length > 12)) return err("Each option must be 12 characters or fewer.");
  send({ type: "poll:start", question, options, shareResults: $("pollShare").checked });
  $("pollQuestion").value = "";
});
$("endPollBtn").addEventListener("click", () => send({ type: "poll:end" }));
$("clearPollBtn").addEventListener("click", () => send({ type: "poll:clear" }));
$("pollShare").addEventListener("change", (e) => send({ type: "poll:share", shareResults: e.target.checked }));
$("handsBtn").addEventListener("click", () => send({ type: "hands:enable", on: !S.handsOn }));
$("lowerHandsBtn").addEventListener("click", () => send({ type: "hands:lower" }));
$("audioAllBtn").addEventListener("click", () => send({ type: "audio:global", enabled: !S.audioOn }));
$("manageBtn").addEventListener("click", () => {
  S.manage = !S.manage;
  $("manageBtn").textContent = S.manage ? "Done" : "Manage devices";
  if (S.last) renderInteract(S.last);
});

// ---------- teacher accounts ----------
async function loadTeachers() {
  const box = $("teacherList");
  try {
    const { teachers } = await api("/api/teachers");
    box.innerHTML = "";
    for (const t of teachers) {
      const row = document.createElement("div"); row.className = "row-item compact";
      const tag = document.createElement("span"); tag.className = "tag diamond"; tag.textContent = "Teacher";
      const n = document.createElement("span"); n.className = "title"; n.textContent = t.username;
      row.append(tag, n);
      box.appendChild(row);
    }
  } catch (err) { box.textContent = err.message; }
}

$("addForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("addError").textContent = ""; $("addOk").textContent = "";
  const username = $("newUsername").value.trim().toLowerCase();
  try {
    await api("/api/teachers", { method: "POST", body: { username, password: $("newPassword").value } });
    $("addOk").textContent = `Added ${username}.`;
    $("newUsername").value = ""; $("newPassword").value = "";
    loadTeachers();
  } catch (err) { $("addError").textContent = err.message; }
});

init();
