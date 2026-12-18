/* Student viewer: join by code, watch the broadcast, vote, raise a hand. */

const S = {
  code: null,
  room: null,
  ws: null,
  wsRetry: 0,
  wsTimer: null,
  pingTimer: null,
  pc: null,
  sessionId: null,
  publisher: null,
  soundOn: false,
  audioAllowed: true,
  handsOn: false,
  myHand: false,
  myVote: null,
  poll: null,
  forceFullscreen: false,
  left: false,
};

// ---------- boot ----------

async function init() {
  const fromUrl = codeFromUrl();
  if (fromUrl) {
    history.replaceState({}, "", "/");
    await join(fromUrl);
    return;
  }
  $("codeInput").addEventListener("input", (event) => {
    event.target.value = event.target.value.toUpperCase().replace(/[^A-Z2-9]/g, "");
  });
  $("joinBtn").addEventListener("click", () => {
    const code = $("codeInput").value.trim().toUpperCase();
    if (code.length !== 6) {
      showNotice($("notice"), "Enter the 6-character classroom code.", "bad");
      return;
    }
    join(code);
  });
  $("codeInput").addEventListener("keydown", (event) => {
    if (event.key === "Enter") $("joinBtn").click();
  });
}

async function join(code) {
  hideNotice($("notice"));
  try {
    const room = await api(`/api/classroom/${code}`);
    S.code = room.code;
    S.room = room;
    enterViewer();
    connectSocket();
  } catch (err) {
    showNotice($("notice"), err.message || "Classroom not found.", "bad");
  }
}

function enterViewer() {
  $("joinView").classList.add("hidden");
  $("viewerView").classList.remove("hidden");
  $("pageTitle").textContent = S.room.name;
  $("pageSub").textContent = `Classroom ${S.room.code}`;
  $("roomBadge").textContent = S.room.code;
  $("avatar").textContent = "ST";
}

// ---------- socket ----------

function connectSocket() {
  if (!S.code || S.left) return;
  clearTimeout(S.wsTimer);
  clearInterval(S.pingTimer);
  if (S.ws) {
    try {
      S.ws.close();
    } catch {
      /* ignore */
    }
  }

  const ws = new WebSocket(wsUrl(`/api/classroom/${S.code}/ws?bid=${encodeURIComponent(browserId())}`));
  S.ws = ws;

  ws.onopen = () => {
    S.wsRetry = 0;
    setStatus($("connStatus"), "Connected", "live");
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

    if (msg.type === "audio") {
      setAudioAllowed(!!msg.enabled);
      return;
    }
    if (msg.type === "move") {
      S.left = true;
      location.href = `/join=${msg.code}`;
      return;
    }
    if (msg.type === "state") {
      handleState(msg);
      return;
    }
    if (msg.type === "interact") {
      handleInteract(msg);
    }
  };

  ws.onclose = (event) => {
    clearInterval(S.pingTimer);
    if (S.ws !== ws || S.left) return;

    // 4001 = the teacher removed this device.
    if (event.code === 4001) {
      teardownPeer();
      setStatus($("connStatus"), "Disconnected", "bad");
      $("screenPlaceholder").textContent = "Your teacher disconnected this device";
      $("screenPlaceholder").classList.remove("hidden");
      showNotice($("notice"), "Your teacher disconnected this device. Ask them to let you back in.", "bad");
      return;
    }

    if (S.wsRetry >= 5) {
      setStatus($("connStatus"), "Disconnected", "bad");
      showNotice($("notice"), "Lost the connection to the classroom. Reload to try again.", "bad");
      return;
    }

    setStatus($("connStatus"), "Reconnecting…", "warn");
    const delay = Math.min(1000 * 2 ** S.wsRetry, 10000);
    S.wsRetry += 1;
    S.wsTimer = setTimeout(connectSocket, delay);
  };
}

// ---------- broadcast state ----------

function handleState(state) {
  if (typeof state.forceFullscreen === "boolean") {
    S.forceFullscreen = state.forceFullscreen;
    if (S.forceFullscreen) requestFullscreen();
  }

  if (!state.active) {
    S.publisher = null;
    teardownPeer();
    $("screenPlaceholder").textContent = "Waiting for teacher to start screen sharing";
    $("screenPlaceholder").classList.remove("hidden");
    setStatus($("connStatus"), "Connected", "live");
    return;
  }

  if (state.sessionId && state.sessionId !== S.publisher) {
    S.publisher = state.sessionId;
    subscribe(state).catch((err) => {
      showNotice($("notice"), err.message || "Could not connect to the stream.", "bad");
    });
  }
}

async function subscribe(state) {
  teardownPeer();
  setStatus($("connStatus"), "Connecting stream…", "warn");

  const iceServers = await getIceServers(S.code);
  const pc = new RTCPeerConnection({ ...RTC_CONFIG, iceServers });
  S.pc = pc;

  const video = $("screen");

  pc.ontrack = (event) => {
    if (event.streams[0]) {
      video.srcObject = event.streams[0];
    } else {
      const stream = video.srcObject instanceof MediaStream ? video.srcObject : new MediaStream();
      stream.addTrack(event.track);
      video.srcObject = stream;
    }
    video.muted = !(S.soundOn && S.audioAllowed);
    video.play().catch(() => {
      /* autoplay blocked until the user interacts */
    });
    $("screenPlaceholder").classList.add("hidden");
    setStatus($("connStatus"), "Watching", "live");
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed") {
      setStatus($("connStatus"), "Stream lost", "bad");
      showNotice($("notice"), "The stream dropped. Reconnecting…", "warn");
      S.publisher = null;
      setTimeout(() => {
        if (S.ws && S.ws.readyState === WebSocket.OPEN) S.ws.send("ping");
      }, 1000);
    }
  };

  const sub = await api("/api/sfu/subscribe", {
    method: "POST",
    body: {
      code: S.code,
      publisherSessionId: state.sessionId,
      trackName: state.trackName,
      audioTrackName: state.audioTrackName,
    },
  });

  S.sessionId = sub.sessionId;

  if (!sub.sessionDescription) throw new Error("The classroom server returned no stream description.");

  await pc.setRemoteDescription(sub.sessionDescription);
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);

  await api("/api/sfu/answer", {
    method: "POST",
    body: { sessionId: sub.sessionId, sdp: answer.sdp },
  });
}

function teardownPeer() {
  if (S.pc) {
    try {
      S.pc.close();
    } catch {
      /* ignore */
    }
    S.pc = null;
  }
  S.sessionId = null;
  const video = $("screen");
  if (video) video.srcObject = null;
}

// ---------- audio ----------

function setAudioAllowed(allowed) {
  S.audioAllowed = allowed;
  const video = $("screen");
  video.muted = !(S.soundOn && S.audioAllowed);
  $("soundBtn").disabled = !allowed;
  $("soundBtn").textContent = allowed ? (S.soundOn ? "🔊" : "🔇") : "🚫";
  $("soundBtn").title = allowed ? "Toggle sound" : "Audio disabled by teacher";
}

$("soundBtn").addEventListener("click", () => {
  if (!S.audioAllowed) return;
  S.soundOn = !S.soundOn;
  const video = $("screen");
  video.muted = !(S.soundOn && S.audioAllowed);
  $("soundBtn").textContent = S.soundOn ? "🔊" : "🔇";
  if (S.soundOn) video.play().catch(() => {});
});

// ---------- interact ----------

function handleInteract(msg) {
  S.handsOn = !!msg.handsOn;
  S.myHand = !!msg.myHand;
  S.myVote = msg.myVote ?? null;
  S.poll = msg.poll ?? null;

  $("handBtn").disabled = !S.handsOn;
  $("handBtn").textContent = S.myHand ? "Lower hand" : "Raise hand";
  $("handBtn").className = `btn sm ${S.myHand ? "danger" : "ghost"}`;

  renderPoll();
}

function renderPoll() {
  const box = $("pollBox");
  const poll = S.poll;
  box.innerHTML = "";

  if (!poll) {
    $("pollBadge").textContent = "None";
    $("pollBadge").className = "badge";
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "No active poll";
    box.appendChild(empty);
    return;
  }

  $("pollBadge").textContent = poll.open ? "Live" : "Closed";
  $("pollBadge").className = `badge ${poll.open ? "green" : ""}`.trim();

  const question = document.createElement("div");
  question.className = "row";
  const title = document.createElement("span");
  title.className = "title";
  title.textContent = poll.question;
  question.appendChild(title);
  box.appendChild(question);

  const counts = poll.counts || [];
  poll.options.forEach((option, index) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "row clickable";
    row.disabled = !poll.open || S.myVote !== null;

    const mark = document.createElement("span");
    mark.className = `mark ${S.myVote === index ? "green" : "dim"}`;

    const label = document.createElement("span");
    label.className = "title";
    label.textContent = option;

    row.append(mark, label);

    if (counts.length) {
      const value = document.createElement("span");
      value.className = "badge";
      value.textContent = String(counts[index] ?? 0);
      row.appendChild(value);
    }

    row.addEventListener("click", () => {
      if (!S.ws || S.ws.readyState !== WebSocket.OPEN) return;
      S.ws.send(JSON.stringify({ type: "poll:vote", index }));
    });

    box.appendChild(row);
  });
}

$("handBtn").addEventListener("click", () => {
  if (!S.ws || S.ws.readyState !== WebSocket.OPEN) return;
  S.ws.send(JSON.stringify({ type: "hand:toggle" }));
});

$("leaveBtn").addEventListener("click", () => {
  S.left = true;
  clearTimeout(S.wsTimer);
  clearInterval(S.pingTimer);
  if (S.ws) S.ws.close();
  teardownPeer();
  location.href = "/";
});

function requestFullscreen() {
  const stage = document.querySelector(".stage");
  if (!stage || document.fullscreenElement) return;
  stage.requestFullscreen?.().catch(() => {
    /* needs a user gesture; the next click will satisfy it */
  });
}

init();
