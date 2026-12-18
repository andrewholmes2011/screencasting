/* Teacher console: broadcast control, device management, polls. */

const S = {
  email: null,
  classrooms: [],
  code: null,
  ws: null,
  wsRetry: 0,
  wsTimer: null,
  pingTimer: null,
  pc: null,
  stream: null,
  sessionId: null,
  live: false,
  force: false,
  audioOn: true,
  handsOn: false,
  manage: false,
  lastInteract: null,
};

// ---------- boot ----------

async function init() {
  try {
    const me = await api("/api/auth/me");
    S.email = me.email;
    enterConsole();
  } catch {
    showLogin();
  }
}

function showLogin() {
  $("loginView").classList.remove("hidden");
  $("consoleView").classList.add("hidden");
}

function enterConsole() {
  $("loginView").classList.add("hidden");
  $("consoleView").classList.remove("hidden");
  $("avatar").textContent = (S.email || "??").slice(0, 2).toUpperCase();
  loadClassrooms();
}

// ---------- auth ----------

$("loginForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  hideNotice($("loginError"));
  try {
    const data = await api("/api/auth/login", {
      method: "POST",
      body: { email: $("email").value.trim(), password: $("password").value },
    });
    S.email = data.email;
    enterConsole();
  } catch (err) {
    showNotice($("loginError"), err.message, "bad");
  }
});

$("logoutBtn").addEventListener("click", async () => {
  try {
    await api("/api/auth/logout", { method: "POST" });
  } catch {
    /* ignore */
  }
  location.reload();
});

// ---------- classrooms ----------

async function loadClassrooms() {
  try {
    S.classrooms = await api("/api/classrooms");
  } catch {
    S.classrooms = [];
  }

  const select = $("classSelect");
  select.innerHTML = "";

  if (S.classrooms.length === 0) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No classrooms yet — create one";
    select.appendChild(option);
    syncButtons();
    return;
  }

  for (const room of S.classrooms) {
    const option = document.createElement("option");
    option.value = room.code;
    option.textContent = `${room.name} — ${room.code}`;
    select.appendChild(option);
  }

  selectClassroom(S.classrooms[0].code);
}

function selectClassroom(code) {
  if (!code || code === S.code) {
    syncButtons();
    return;
  }
  S.code = code;
  S.wsRetry = 0;
  S.lastInteract = null;
  connectTeacherSocket();
  syncButtons();
}

$("classSelect").addEventListener("change", (event) => selectClassroom(event.target.value));

$("newClassBtn").addEventListener("click", async () => {
  const name = prompt("Classroom name:");
  if (!name) return;
  try {
    const room = await api("/api/classrooms", { method: "POST", body: { name } });
    await loadClassrooms();
    selectClassroom(room.code);
  } catch (err) {
    showNotice($("notice"), err.message, "bad");
  }
});

$("copyJoinBtn").addEventListener("click", async () => {
  if (!S.code) return;
  const link = `${location.origin}/join=${S.code}`;
  try {
    await navigator.clipboard.writeText(link);
    showNotice($("notice"), `Copied: ${link}`, "good");
  } catch {
    prompt("Join link:", link);
  }
});

function syncButtons() {
  const has = !!S.code;
  $("startBtn").disabled = !has || S.live;
  $("forceBtn").disabled = !has;
  $("audioAllBtn").disabled = !has;
  $("manageBtn").disabled = !has;
  $("pollStartBtn").disabled = !has;
  $("pollShareBtn").disabled = !has;
  $("pollEndBtn").disabled = !has;
  $("pollClearBtn").disabled = !has;
  $("handsBtn").disabled = !has;
  $("lowerAllBtn").disabled = !has;
}

// ---------- teacher socket ----------

function connectTeacherSocket() {
  if (!S.code) return;
  clearTimeout(S.wsTimer);
  clearInterval(S.pingTimer);
  if (S.ws) {
    try {
      S.ws.close();
    } catch {
      /* ignore */
    }
  }

  const ws = new WebSocket(wsUrl(`/api/teacher/ws/${S.code}`));
  S.ws = ws;

  ws.onopen = () => {
    S.wsRetry = 0;
    setStatus($("connStatus"), S.live ? "Live" : "Ready", S.live ? "live" : "");
    S.pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send("ping");
    }, 25000);
  };

  ws.onmessage = (event) => {
    if (event.data === "pong") return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.type === "interact") renderInteract(msg);
    else if (msg.type === "state") renderState(msg);
  };

  ws.onclose = () => {
    clearInterval(S.pingTimer);
    if (S.ws !== ws) return;
    // Stop retrying on a permanent failure instead of hammering the Worker forever.
    if (S.wsRetry >= 5) {
      setStatus($("connStatus"), "Disconnected", "bad");
      showNotice($("notice"), "Could not connect to the classroom. Sign in again, or pick another classroom.", "bad");
      return;
    }
    const delay = Math.min(1000 * 2 ** S.wsRetry, 10000);
    S.wsRetry += 1;
    S.wsTimer = setTimeout(connectTeacherSocket, delay);
  };
}

function send(msg) {
  if (!S.ws || S.ws.readyState !== WebSocket.OPEN) return false;
  S.ws.send(JSON.stringify(msg));
  return true;
}

// ---------- broadcast ----------

$("startBtn").addEventListener("click", startBroadcast);
$("stopBtn").addEventListener("click", () => stopBroadcast());

async function startBroadcast() {
  if (!S.code || S.live) return;
  hideNotice($("notice"));

  try {
    setStatus($("connStatus"), "Requesting screen…", "warn");

    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 30 },
      audio: true,
    });
    S.stream = stream;
    $("preview").srcObject = stream;
    $("previewPlaceholder").classList.add("hidden");

    const iceServers = await getIceServers(S.code);
    const pc = new RTCPeerConnection({ ...RTC_CONFIG, iceServers });
    S.pc = pc;

    const videoTrack = stream.getVideoTracks()[0];
    const audioTrack = stream.getAudioTracks()[0];

    const videoTx = pc.addTransceiver(videoTrack, { direction: "sendonly", streams: [stream] });
    const audioTx = audioTrack
      ? pc.addTransceiver(audioTrack, { direction: "sendonly", streams: [stream] })
      : null;

    videoTrack.addEventListener("ended", () => stopBroadcast());

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") {
        showNotice(
          $("notice"),
          "The connection to the classroom server was lost. This is usually the network blocking UDP — try a phone hotspot, then start again.",
          "bad",
        );
        stopBroadcast();
      }
    };

    await pc.setLocalDescription(await pc.createOffer());
    await waitForIce(pc, 10000);

    if (!hasUsableCandidate(pc)) {
      throw new Error(
        "This network is blocking the connection to the classroom server. Try a different network, or ask IT to allow UDP 3478 to stun.cloudflare.com.",
      );
    }

    const pub = await api("/api/sfu/publish", {
      method: "POST",
      body: {
        code: S.code,
        sdp: pc.localDescription.sdp,
        videoMid: videoTx.mid,
        audioMid: audioTx ? audioTx.mid : undefined,
      },
    });

    S.sessionId = pub.sessionId;

    if (pub.sessionDescription) {
      await pc.setRemoteDescription(pub.sessionDescription);
    }

    await api("/api/broadcast/start", {
      method: "POST",
      body: {
        code: S.code,
        sessionId: pub.sessionId,
        broadcastId: pub.broadcastId,
        audioTrackName: audioTx ? "audio" : null,
      },
    });

    send({ type: "publishing", sessionId: pub.sessionId });

    S.live = true;
    setStatus($("connStatus"), "Live", "live");
    $("startBtn").classList.add("hidden");
    $("stopBtn").classList.remove("hidden");
  } catch (err) {
    showNotice($("notice"), err.message || "Could not start screen sharing.", "bad");
    stopBroadcast(true);
  }
}

async function stopBroadcast(silent) {
  const wasLive = S.live;

  if (S.pc) {
    try {
      S.pc.close();
    } catch {
      /* ignore */
    }
    S.pc = null;
  }

  if (S.stream) {
    for (const track of S.stream.getTracks()) track.stop();
    S.stream = null;
  }

  $("preview").srcObject = null;
  $("previewPlaceholder").classList.remove("hidden");

  if (wasLive && S.code) {
    try {
      await api("/api/broadcast/stop", { method: "POST", body: { code: S.code } });
    } catch {
      /* ignore */
    }
  }

  S.live = false;
  S.sessionId = null;
  setStatus($("connStatus"), "Idle", "");
  $("startBtn").classList.remove("hidden");
  $("stopBtn").classList.add("hidden");
  if (!silent) hideNotice($("notice"));
  syncButtons();
}

$("forceBtn").addEventListener("click", async () => {
  if (!S.code) return;
  S.force = !S.force;
  $("forceBtn").textContent = S.force ? "Release full screen" : "Force full screen";
  try {
    await api("/api/broadcast/force", { method: "POST", body: { code: S.code, enabled: S.force } });
  } catch (err) {
    showNotice($("notice"), err.message, "bad");
  }
});

$("audioAllBtn").addEventListener("click", () => {
  if (!S.code) return;
  send({ type: "audio:global", enabled: !S.audioOn });
});

// ---------- state + roster ----------

function renderState(state) {
  if (typeof state.audioOn === "boolean") {
    S.audioOn = state.audioOn;
    $("audioAllBtn").textContent = S.audioOn ? "Disable audio" : "Enable audio";
  }
  if (typeof state.forceFullscreen === "boolean") {
    S.force = state.forceFullscreen;
    $("forceBtn").textContent = S.force ? "Release full screen" : "Force full screen";
  }
  if (typeof state.viewers === "number") {
    $("viewerCount").textContent = `${state.viewers} online`;
  }
}

function renderInteract(msg) {
  S.lastInteract = msg;

  if (typeof msg.audioOn === "boolean") {
    S.audioOn = msg.audioOn;
    $("audioAllBtn").textContent = S.audioOn ? "Disable audio" : "Enable audio";
  }

  S.handsOn = !!msg.handsOn;
  $("handsBtn").textContent = S.handsOn ? "Disable hands" : "Enable hands";
  $("handsBadge").textContent = msg.handsRaised ? `${msg.handsRaised} hands up` : "Hands off";
  $("handsBadge").className = `badge ${msg.handsRaised ? "amber" : ""}`.trim();

  renderRoster(msg.roster || []);
  renderPoll(msg.poll);
}

function renderRoster(devices) {
  const box = $("rosterList");
  box.innerHTML = "";
  $("viewerCount").textContent = `${devices.length} online`;

  if (devices.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "No devices connected";
    box.appendChild(empty);
    return;
  }

  for (const device of devices) {
    const row = document.createElement("div");
    row.className = "device";

    const name = document.createElement("span");
    name.className = "name";
    name.textContent = device.name || device.device;
    if (device.name) {
      const code = document.createElement("code");
      code.textContent = ` ${device.device}`;
      name.appendChild(code);
    }

    const flags = document.createElement("div");
    flags.className = "flags";
    if (device.hand) flags.appendChild(badge("Hand up", "amber"));
    if (device.voted) flags.appendChild(badge(device.voted, "blue"));
    if (device.audio === false) flags.appendChild(badge("Muted", "red"));
    if (!device.hand && !device.voted && device.audio !== false) flags.appendChild(badge("Connected", "green"));

    row.append(name, flags);

    const actions = document.createElement("div");
    actions.className = `actions ${S.manage ? "" : "hidden"}`.trim();
    actions.append(
      actionButton("Rename", () => {
        const next = prompt(`Nickname for ${device.name || device.device}`, device.name || "");
        if (next !== null) send({ type: "device:rename", device: device.device, name: next });
      }),
      actionButton("Lower hand", () => send({ type: "device:lower-hand", device: device.device }), !device.hand),
      actionButton(device.audio === false ? "Enable audio" : "Disable audio", () =>
        send({ type: "device:audio", device: device.device, enabled: device.audio === false }),
      ),
      actionButton("Change classroom", () => {
        const code = prompt(`Move ${device.name || device.device} to classroom code:`);
        if (code) send({ type: "device:move", device: device.device, code: code.trim().toUpperCase() });
      }),
      actionButton(
        "Disconnect",
        () => {
          if (confirm(`Disconnect ${device.name || device.device}?`)) {
            send({ type: "device:disconnect", device: device.device });
          }
        },
        false,
        "danger",
      ),
    );

    row.appendChild(actions);
    box.appendChild(row);
  }
}

function badge(text, tone) {
  const span = document.createElement("span");
  span.className = `badge ${tone || ""}`.trim();
  span.textContent = text;
  return span;
}

function actionButton(label, onClick, disabled, tone) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `btn sm ${tone || "ghost"}`.trim();
  button.textContent = label;
  button.disabled = !!disabled;
  button.addEventListener("click", onClick);
  return button;
}

$("manageBtn").addEventListener("click", () => {
  S.manage = !S.manage;
  $("manageBtn").textContent = S.manage ? "Done" : "Manage device";
  if (S.lastInteract) renderRoster(S.lastInteract.roster || []);
});

// ---------- polls ----------

function renderPoll(poll) {
  const box = $("pollResults");
  box.innerHTML = "";
  if (!poll) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "No active poll";
    box.appendChild(empty);
    return;
  }

  const head = document.createElement("div");
  head.className = "row";
  const kind = document.createElement("span");
  kind.className = "kind";
  kind.textContent = poll.open ? "Live poll" : "Closed";
  const title = document.createElement("span");
  title.className = "title";
  title.textContent = poll.question;
  const total = document.createElement("span");
  total.className = "meta";
  total.textContent = `${poll.total || 0} votes`;
  head.append(kind, title, total);
  box.appendChild(head);

  const counts = poll.counts || [];
  poll.options.forEach((option, index) => {
    const row = document.createElement("div");
    row.className = "row";
    const mark = document.createElement("span");
    mark.className = "mark blue";
    const label = document.createElement("span");
    label.className = "title";
    label.textContent = option;
    const value = document.createElement("span");
    value.className = "badge";
    value.textContent = String(counts[index] ?? 0);
    row.append(mark, label, value);
    box.appendChild(row);
  });
}

$("pollStartBtn").addEventListener("click", () => {
  const question = $("pollQuestion").value.trim();
  const options = $("pollOptions")
    .value.split(",")
    .map((option) => option.trim())
    .filter(Boolean);
  if (!question || options.length < 2) {
    showNotice($("notice"), "Enter a question and at least two options.", "bad");
    return;
  }
  hideNotice($("notice"));
  send({ type: "poll:start", question, options, shareResults: false });
});

$("pollShareBtn").addEventListener("click", () => send({ type: "poll:share", shareResults: true }));
$("pollEndBtn").addEventListener("click", () => send({ type: "poll:end" }));
$("pollClearBtn").addEventListener("click", () => send({ type: "poll:clear" }));
$("handsBtn").addEventListener("click", () => send({ type: "hands:enable", on: !S.handsOn }));
$("lowerAllBtn").addEventListener("click", () => send({ type: "hands:lower" }));

$("soundToggle").addEventListener("click", () => {
  const preview = $("preview");
  preview.muted = !preview.muted;
});

init();
