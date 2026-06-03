import express from "express";
import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocketServer } from "ws";
import { CONFIG } from "./config.js";
import { GameManager } from "./gameManager.js";
import { AudioRelay } from "./audioRelay.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, "..", "public");
const REC_DIR = path.join(__dirname, "..", "recordings");
const MASTER_KEY = process.env.MASTER_KEY || "letmein";

const app = express();
app.use(express.static(PUBLIC));
app.get("/", (_req, res) => res.sendFile(path.join(PUBLIC, "index.html")));

// ---- recordings API (master-only via key) ----
app.get("/api/recordings", (req, res) => {
  if (req.query.key !== MASTER_KEY) return res.status(403).json({ error: "forbidden" });
  const files = fs.existsSync(REC_DIR) ? fs.readdirSync(REC_DIR).filter((f) => f.endsWith(".wav")) : [];
  files.sort().reverse();
  res.json({ files });
});
app.get("/api/recordings/:file", (req, res) => {
  if (req.query.key !== MASTER_KEY) return res.status(403).send("forbidden");
  const f = path.basename(req.params.file);
  const p = path.join(REC_DIR, f);
  if (!fs.existsSync(p)) return res.status(404).send("not found");
  res.sendFile(p);
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

// ---- game registry (keyed by access code) ----
const games = new Map(); // code -> { gm, relay, masters:Set<ws>, players:Map<playerId, ws> }

function makeGame(code) {
  const game = { code, masters: new Set(), players: new Map(), gm: null, relay: null };
  const hooks = {
    sendTo: (playerId, obj) => {
      const ws = game.players.get(playerId);
      if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
    },
    broadcastMasters: (obj) => {
      const s = JSON.stringify(obj);
      for (const m of game.masters) if (m.readyState === m.OPEN) m.send(s);
    },
    audioReset: (playerId) => {
      const ws = game.players.get(playerId);
      if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "audio_reset" }));
    },
    saveBuffer: (playerId, meta) => {
      const fname = game.relay?.flush(playerId, meta);
      if (fname) hooks.broadcastMasters({ type: "recording", file: fname, name: meta.name });
    },
  };
  game.gm = new GameManager(code, hooks);
  game.relay = new AudioRelay(game.gm, {
    sendAudio: (playerId, frame) => {
      const ws = game.players.get(playerId);
      if (ws && ws.readyState === ws.OPEN) ws.send(frame, { binary: true });
    },
  });
  games.set(code, game);
  return game;
}

function getGame(code) {
  return games.get(String(code || "").trim().toUpperCase());
}

// ---- websocket handling ----
wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.role = null; // 'master' | 'player'
  ws.code = null;
  ws.playerId = null;
  ws.on("pong", () => (ws.isAlive = true));

  const fail = (error) => ws.send(JSON.stringify({ type: "error", error }));

  ws.on("message", (data, isBinary) => {
    // Binary frames from a player = microphone PCM.
    if (isBinary) {
      if (ws.role === "player" && ws.code && ws.playerId) {
        const g = games.get(ws.code);
        if (g && g.gm.phase === "active") {
          const ab = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
          g.relay.ingest(ws.playerId, ab);
        }
      }
      return;
    }

    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return fail("bad json");
    }

    switch (msg.type) {
      case "master_open": {
        if (msg.key !== MASTER_KEY) return fail("bad master key");
        const code = String(msg.code || "").trim().toUpperCase();
        if (!code) return fail("missing code");
        let g = getGame(code) || makeGame(code);
        ws.role = "master";
        ws.code = code;
        g.masters.add(ws);
        ws.send(JSON.stringify({ type: "master_ok", code }));
        ws.send(JSON.stringify(g.gm.masterView()));
        break;
      }

      case "master_start": {
        const g = getGame(ws.code);
        if (ws.role !== "master" || !g) return fail("not a master");
        const r = g.gm.start();
        if (!r.ok) return fail(r.error);
        break;
      }

      case "master_end": {
        const g = getGame(ws.code);
        if (ws.role !== "master" || !g) return fail("not a master");
        g.gm.end("ended by master");
        break;
      }

      case "master_reset": {
        const g = getGame(ws.code);
        if (ws.role !== "master" || !g) return fail("not a master");
        // Tell players to rejoin, then swap in a fresh lobby on the same code.
        for (const pws of g.players.values()) {
          if (pws.readyState === pws.OPEN) pws.send(JSON.stringify({ type: "kicked", reason: "game reset" }));
          pws.playerId = null;
        }
        const masters = g.masters;
        const fresh = makeGame(g.code);
        fresh.masters = masters; // keep masters attached
        fresh.gm.pushMaster();
        break;
      }

      case "join": {
        const g = getGame(msg.code);
        if (!g) return fail("no game with that code");
        if (g.gm.phase !== "lobby") return fail("game already started");
        const p = g.gm.addPlayer(msg.name);
        ws.role = "player";
        ws.code = g.code;
        ws.playerId = p.id;
        g.players.set(p.id, ws);
        ws.send(JSON.stringify({ type: "joined", playerId: p.id, code: g.code, name: p.name }));
        g.gm.pushPlayer(p.id);
        break;
      }

      case "gps": {
        const g = getGame(ws.code);
        if (ws.role !== "player" || !g || !ws.playerId) return;
        g.gm.updateGps(ws.playerId, msg.lat, msg.lng, msg.accuracy);
        g.gm.pushPlayer(ws.playerId); // snappy self-refresh
        break;
      }

      case "assassinate": {
        const g = getGame(ws.code);
        if (ws.role !== "player" || !g || !ws.playerId) return fail("not in a game");
        const r = g.gm.assassinate(ws.playerId, msg.suspectId);
        if (!r.ok) ws.send(JSON.stringify({ type: "assassinate_result", success: false, reason: r.error }));
        break;
      }

      default:
        fail("unknown message");
    }
  });

  ws.on("close", () => {
    const g = ws.code ? games.get(ws.code) : null;
    if (!g) return;
    if (ws.role === "master") {
      g.masters.delete(ws);
    } else if (ws.role === "player" && ws.playerId) {
      g.players.delete(ws.playerId);
      g.gm.dropPlayer(ws.playerId);
      g.relay.drop(ws.playerId);
    }
  });
});

// keep-alive ping
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

// periodic state push so radars / phase countdowns stay fresh even when idle
setInterval(() => {
  for (const g of games.values()) {
    if (g.gm.phase !== "active") continue;
    for (const p of g.gm.players.values()) if (p.alive) g.gm.pushPlayer(p.id);
    g.gm.pushMaster();
  }
}, 1500);

server.listen(CONFIG.PORT, () => {
  console.log(`\n  Sound-walk Assassins running:`);
  console.log(`    player : http://localhost:${CONFIG.PORT}/player.html`);
  console.log(`    master : http://localhost:${CONFIG.PORT}/master.html   (key: ${MASTER_KEY})`);
  console.log(`\n  For phones you'll need HTTPS + a tunnel — see README.\n`);
});
