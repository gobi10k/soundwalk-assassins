import { connectWS } from "/shared.js";

const $ = (id) => document.getElementById(id);
let conn = null;
let masterKey = "";
let code = "";

let toastTimer;
function toast(msg, kind = "") {
  const t = $("toast");
  t.textContent = msg;
  t.className = "toast " + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hide"), 3200);
}

function renderMaster(s) {
  $("cCode").textContent = s.code;
  $("cPhase").textContent = s.phase.toUpperCase();
  $("cPhase").className = "v " + (s.phase === "active" ? "phos" : "");
  $("cWinner").textContent = s.winnerName || "—";

  const tbody = $("ptable");
  tbody.innerHTML = "";
  $("pempty").style.display = s.players.length ? "none" : "block";
  for (const p of s.players) {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escapeHtml(p.name)}${p.connected ? "" : " <span class='muted'>(off)</span>"}</td>
      <td><span class="pill ${p.alive ? "alive" : "dead"}">${p.alive ? "alive" : "out"}</span></td>
      <td class="${p.mode === "static" ? "mode-static" : "mode-move"}">${p.alive ? p.mode : "—"}</td>
      <td class="muted">${p.hunting ? escapeHtml(p.hunting) : "—"}</td>
      <td class="muted">${p.huntedBy ? escapeHtml(p.huntedBy) : "—"}</td>
      <td>${p.kills}</td>
      <td class="${p.warnings ? "danger-text" : "muted"}">${p.warnings}</td>
      <td class="muted" style="color:var(--amber)">${p.coins}</td>`;
    tbody.appendChild(tr);
  }

  const startable = s.phase === "lobby" && s.players.length >= 2;
  $("startBtn").disabled = !startable;
  $("startBtn").textContent = s.phase === "active" ? "Hunt In Progress" : "Start Hunt";
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function loadRecordings() {
  try {
    const r = await fetch("/api/recordings?key=" + encodeURIComponent(masterKey));
    if (!r.ok) return;
    const { files } = await r.json();
    renderRecs(files);
  } catch {}
}
function renderRecs(files) {
  const wrap = $("recs");
  wrap.innerHTML = "";
  if (!files.length) {
    wrap.innerHTML = '<p class="muted" style="font-size:11px">None yet.</p>';
    return;
  }
  for (const f of files) {
    const row = document.createElement("div");
    row.className = "kv";
    const url = "/api/recordings/" + encodeURIComponent(f) + "?key=" + encodeURIComponent(masterKey);
    row.innerHTML = `<span class="k" style="text-transform:none;letter-spacing:0">${escapeHtml(f)}</span>`;
    const right = document.createElement("span");
    const audio = document.createElement("audio");
    audio.controls = true;
    audio.src = url;
    audio.style.height = "30px";
    right.appendChild(audio);
    row.appendChild(right);
    wrap.appendChild(row);
  }
}

function onJSON(msg) {
  switch (msg.type) {
    case "master_ok":
      $("auth").classList.add("hide");
      $("control").classList.remove("hide");
      toast("Control room open · " + msg.code, "ok");
      loadRecordings();
      break;
    case "master_state":
      renderMaster(msg);
      break;
    case "recording":
      toast("Buffer saved: " + (msg.name || msg.file), "ok");
      loadRecordings();
      break;
    case "error":
      toast(msg.error, "err");
      break;
  }
}

$("openBtn").addEventListener("click", () => {
  code = $("code").value.trim().toUpperCase();
  masterKey = $("key").value;
  if (!code || !masterKey) return toast("Enter code and master key", "err");
  conn = connectWS({
    onJSON,
    onOpen: () => conn.sendJSON({ type: "master_open", code, key: masterKey }),
    onClose: () => toast("Disconnected", "err"),
  });
});

$("startBtn").addEventListener("click", () => conn && conn.sendJSON({ type: "master_start" }));
$("endBtn").addEventListener("click", () => {
  if (confirm("End the game for everyone?")) conn.sendJSON({ type: "master_end" });
});
$("resetBtn").addEventListener("click", () => {
  if (confirm("Reset to a fresh lobby? Players must rejoin.")) conn.sendJSON({ type: "master_reset" });
});
