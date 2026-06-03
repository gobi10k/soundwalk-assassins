import { connectWS } from "/shared.js";

const $ = (id) => document.getElementById(id);
const SR = 16000;

let conn = null;
let audioCtx = null;
let playbackNode = null;
let inAnalyser = null;
let outAnalyser = null;
let micStream = null;
let watchId = null;
let lastGpsSent = 0;
let myId = null;

// stable anonymous labels for nearby signals
const LABELS = "αβγδεζηθικλμνξο".split("");
const labelMap = new Map();
function labelFor(id) {
  if (!labelMap.has(id)) labelMap.set(id, LABELS[labelMap.size % LABELS.length]);
  return labelMap.get(id);
}

function show(sectionId) {
  for (const s of ["join", "lobby", "game", "dead", "over"]) $(s).classList.add("hide");
  $(sectionId).classList.remove("hide");
}
let toastTimer;
function toast(msg, kind = "") {
  const t = $("toast");
  t.textContent = msg;
  t.className = "toast " + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hide"), 3200);
}

// ---------- audio engine ----------
async function startAudio() {
  audioCtx = new AudioContext({ sampleRate: SR });
  if (audioCtx.sampleRate !== SR) {
    console.warn("Context sample rate is", audioCtx.sampleRate, "not", SR, "- this browser ignored the request.");
  }
  await audioCtx.audioWorklet.addModule("/capture-worklet.js");
  await audioCtx.audioWorklet.addModule("/playback-worklet.js");

  // --- playback (target audio) ---
  playbackNode = new AudioWorkletNode(audioCtx, "playback-processor");
  inAnalyser = audioCtx.createAnalyser();
  inAnalyser.fftSize = 256;
  // NOTE: future audio FX (coin system) get inserted between playbackNode and destination here.
  playbackNode.connect(inAnalyser).connect(audioCtx.destination);

  // --- capture (your mic) ---
  micStream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  const src = audioCtx.createMediaStreamSource(micStream);
  outAnalyser = audioCtx.createAnalyser();
  outAnalyser.fftSize = 256;
  src.connect(outAnalyser);
  const capNode = new AudioWorkletNode(audioCtx, "capture-processor");
  src.connect(capNode);
  // keep the worklet "pulled" without routing mic to speakers (no feedback)
  const sink = audioCtx.createGain();
  sink.gain.value = 0;
  capNode.connect(sink).connect(audioCtx.destination);
  capNode.port.onmessage = (e) => conn && conn.sendBinary(e.data);

  $("lobbyMic").textContent = "live · " + (audioCtx.sampleRate / 1000).toFixed(0) + " kHz";
  requestAnimationFrame(meterLoop);
}

function rms(analyser, buf) {
  analyser.getByteTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = (buf[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / buf.length);
}
function meterLoop() {
  if (inAnalyser) {
    const b = new Uint8Array(inAnalyser.fftSize);
    $("inLevel").style.width = Math.min(100, rms(inAnalyser, b) * 320).toFixed(0) + "%";
  }
  if (outAnalyser) {
    const b = new Uint8Array(outAnalyser.fftSize);
    $("outLevel").style.width = Math.min(100, rms(outAnalyser, b) * 320).toFixed(0) + "%";
  }
  requestAnimationFrame(meterLoop);
}

function playIncoming(arrayBuffer) {
  if (!playbackNode) return;
  const i16 = new Int16Array(arrayBuffer);
  const f = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) f[i] = i16[i] / 32768;
  playbackNode.port.postMessage(f.buffer, [f.buffer]);
}

// ---------- gps ----------
function startGps() {
  if (!navigator.geolocation) {
    $("lobbyGps").textContent = "unsupported";
    return;
  }
  watchId = navigator.geolocation.watchPosition(
    (pos) => {
      const { latitude, longitude, accuracy } = pos.coords;
      $("lobbyGps").textContent = "±" + Math.round(accuracy) + " m";
      $("acc").textContent = Math.round(accuracy);
      const t = Date.now();
      if (t - lastGpsSent > 800) {
        lastGpsSent = t;
        conn && conn.sendJSON({ type: "gps", lat: latitude, lng: longitude, accuracy });
      }
    },
    (err) => {
      $("lobbyGps").textContent = "error: " + err.message;
      toast("GPS error: " + err.message, "err");
    },
    { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 }
  );
}

// ---------- render active state ----------
function renderState(s) {
  if (s.phase === "lobby") {
    show("lobby");
    $("lobbyName").textContent = s.name || "—";
    return;
  }
  if (s.phase === "ended") {
    show("over");
    $("overTitle").textContent = s.youWon ? "YOU SURVIVED" : "GAME OVER";
    $("overTitle").className = "big " + (s.youWon ? "phos" : "");
    $("overSub").textContent = s.winnerName ? "Winner: " + s.winnerName : "The hunt has ended.";
    return;
  }
  // active
  if (!s.alive) return; // 'eliminated' handler drives the dead screen
  show("game");

  $("yourMode").textContent = s.mode === "static" ? "STATIC" : "MOVEMENT";
  $("yourMode").className = "big " + (s.mode === "static" ? "mode-static" : "mode-move");
  const secs = Math.max(0, Math.round((s.phaseEndsAt - Date.now()) / 1000));
  $("phaseTimer").textContent =
    s.mode === "static" ? `hold still · ${secs}s left` : `free to move · ${secs}s left`;

  $("warnings").textContent = s.warnings + "/" + s.maxWarnings;
  $("warnings").className = "big " + (s.warnings > 0 ? "danger-text" : "");
  $("warnHint").textContent =
    s.mode === "static" ? "moving now = warning" : "move freely";

  $("alive").textContent = s.playersAlive;
  $("kills").textContent = s.kills;
  $("coins").textContent = s.coins;

  $("targetMode").textContent = s.targetMode ? s.targetMode.toUpperCase() : "—";
  $("targetMode").className = "v " + (s.targetMode === "static" ? "mode-static" : "mode-move");

  // radar
  const blips = $("blips");
  blips.innerHTML = "";
  const PROX = 13; // PROXIMITY_M + slack, mirrors server; in-range styling only
  if (!s.nearby.length) {
    $("radarHint").textContent = "No signals in range.";
  } else {
    $("radarHint").textContent = s.nearby.length + " signal(s) detected nearby.";
    for (const b of s.nearby) {
      const inRange = b.dist <= PROX;
      const row = document.createElement("div");
      row.className = "blip" + (inRange ? " inrange" : "");
      row.innerHTML = `
        <span class="sig">${labelFor(b.id)}</span>
        <span class="d">${b.dist} m</span>
        <span class="m ${b.mode}">${b.mode}</span>`;
      if (inRange) {
        const btn = document.createElement("button");
        btn.className = "danger";
        btn.textContent = "assassinate";
        btn.onclick = () => confirmKill(b.id);
        row.appendChild(btn);
      }
      blips.appendChild(row);
    }
  }
}

function confirmKill(suspectId) {
  if (confirm("Assassinate this signal? If it's not your target, you're OUT.")) {
    conn.sendJSON({ type: "assassinate", suspectId });
  }
}

// ---------- message dispatch ----------
function onJSON(msg) {
  switch (msg.type) {
    case "joined":
      myId = msg.playerId;
      $("subtitle").textContent = "player · " + msg.code;
      show("lobby");
      $("lobbyName").textContent = msg.name;
      break;
    case "state":
      renderState(msg);
      break;
    case "warning":
      if (msg.final) toast("FINAL WARNING — eliminated for moving", "err");
      else toast(`WARNING ${msg.warnings}/${msg.max} — you moved during STATIC`, "err");
      break;
    case "assassinate_result":
      if (msg.success) toast("CONFIRMED KILL — target inherited", "ok");
      else toast("MISS — " + (msg.reason || "wrong target"), "err");
      break;
    case "audio_reset":
      playbackNode && playbackNode.port.postMessage("reset");
      break;
    case "eliminated":
      show("dead");
      $("deadReason").textContent = "Reason: " + msg.reason;
      stopGps();
      break;
    case "kicked":
      toast("Game reset by master — rejoin", "err");
      setTimeout(() => location.reload(), 1500);
      break;
    case "game_over":
      // 'state' with phase ended also fires; this is the immediate signal
      break;
    case "error":
      toast(msg.error, "err");
      break;
  }
}

function stopGps() {
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
}

// ---------- join flow ----------
$("joinBtn").addEventListener("click", async () => {
  const code = $("code").value.trim().toUpperCase();
  const name = $("name").value.trim();
  if (!code) return toast("Enter the access code", "err");
  $("joinBtn").disabled = true;
  $("joinBtn").textContent = "Connecting…";
  try {
    await startAudio(); // needs the click as a user gesture
    startGps();
    conn = connectWS({
      onJSON,
      onBinary: playIncoming,
      onOpen: () => conn.sendJSON({ type: "join", code, name }),
      onClose: () => toast("Disconnected from server", "err"),
    });
  } catch (e) {
    console.error(e);
    toast("Permission/audio error: " + e.message, "err");
    $("joinBtn").disabled = false;
    $("joinBtn").textContent = "Join Game";
  }
});
