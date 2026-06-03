import { CONFIG } from "./config.js";
import { distanceMeters } from "./geo.js";

const now = () => Date.now();
const rand = (min, max) => min + Math.random() * (max - min);
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * GameManager holds all authoritative state. It never touches WebSockets
 * directly; the server passes in `hooks` so this stays pure-ish logic:
 *   hooks.sendTo(playerId, obj)      -> push JSON to one player
 *   hooks.broadcastMasters(obj)      -> push JSON to all master clients
 *   hooks.saveBuffer(playerId, meta) -> ask the audio relay to flush a player's
 *                                       rolling buffer to disk (on elimination)
 *   hooks.audioReset(playerId)       -> tell a player to reset playback because
 *                                       the person they hear (their target) changed
 */
export class GameManager {
  constructor(code, hooks) {
    this.code = code;
    this.hooks = hooks;
    this.phase = "lobby"; // lobby | active | ended
    this.players = new Map(); // id -> player
    this.phaseTimers = new Map(); // id -> timeout handle
    this.winnerId = null;
  }

  // ---------- lobby ----------
  addPlayer(name) {
    const id = "p_" + Math.random().toString(36).slice(2, 9);
    const player = {
      id,
      name: (name || "anon").slice(0, 24),
      alive: false,
      pos: null, // {lat,lng,accuracy,ts}
      targetId: null,
      hunterId: null,
      mode: "static",
      phaseEndsAt: 0,
      staticAnchor: null,
      warnings: 0,
      lastWarnAt: 0,
      coins: 0,
      kills: 0,
      connected: true,
    };
    this.players.set(id, player);
    this.pushMaster();
    return player;
  }

  dropPlayer(id) {
    const p = this.players.get(id);
    if (!p) return;
    if (this.phase === "active" && p.alive) {
      // Treat a mid-game disconnect as leaving the game: splice the chain and
      // archive their buffer just like any other elimination.
      this.eliminate(id, "disconnected", null);
    } else {
      this.players.delete(id);
      this.pushMaster();
    }
  }

  // ---------- game lifecycle ----------
  start() {
    const ids = [...this.players.keys()];
    if (this.phase !== "lobby") return { ok: false, error: "already started" };
    if (ids.length < 2) return { ok: false, error: "need at least 2 players" };

    shuffle(ids);
    // Build one directed cycle: ids[i] hunts ids[i+1], last hunts first.
    for (let i = 0; i < ids.length; i++) {
      const p = this.players.get(ids[i]);
      const targetId = ids[(i + 1) % ids.length];
      p.targetId = targetId;
      this.players.get(targetId).hunterId = ids[i];
      p.alive = true;
      p.coins = CONFIG.STARTING_COINS;
      p.kills = 0;
      p.warnings = 0;
    }
    this.phase = "active";
    for (const id of ids) this.startPhase(id, "static");
    this.pushMaster();
    for (const id of ids) this.pushPlayer(id);
    return { ok: true };
  }

  end(reason = "ended by master") {
    this.phase = "ended";
    for (const h of this.phaseTimers.values()) clearTimeout(h);
    this.phaseTimers.clear();
    for (const id of this.players.keys()) {
      this.hooks.sendTo(id, { type: "game_over", reason, winnerId: this.winnerId });
    }
    this.pushMaster();
  }

  // ---------- static / movement phases (per-player timelines) ----------
  startPhase(id, mode) {
    const p = this.players.get(id);
    if (!p || !p.alive) return;
    p.mode = mode;
    const dur =
      mode === "static"
        ? rand(CONFIG.STATIC_MIN_S, CONFIG.STATIC_MAX_S)
        : rand(CONFIG.MOVE_MIN_S, CONFIG.MOVE_MAX_S);
    p.phaseEndsAt = now() + dur * 1000;
    if (mode === "static") {
      p.staticAnchor = p.pos ? { lat: p.pos.lat, lng: p.pos.lng } : null;
      p.warnings = 0;
    } else {
      p.staticAnchor = null;
    }
    const old = this.phaseTimers.get(id);
    if (old) clearTimeout(old);
    this.phaseTimers.set(
      id,
      setTimeout(() => this.startPhase(id, mode === "static" ? "move" : "static"), dur * 1000)
    );
    this.pushPlayer(id);
    if (p.hunterId) this.pushPlayer(p.hunterId); // hunter sees target's mode flip
  }

  // ---------- gps + movement enforcement ----------
  updateGps(id, lat, lng, accuracy) {
    const p = this.players.get(id);
    if (!p) return;
    p.pos = { lat, lng, accuracy: accuracy ?? 999, ts: now() };
    if (this.phase !== "active" || !p.alive) return;

    // Anchor on first fix during a static phase.
    if (p.mode === "static" && !p.staticAnchor) {
      p.staticAnchor = { lat, lng };
    }

    // Movement violation during static phase.
    if (p.mode === "static" && p.staticAnchor) {
      const drift = distanceMeters(p.staticAnchor, { lat, lng });
      if (drift > CONFIG.STATIC_WARN_M && now() - p.lastWarnAt > CONFIG.STATIC_WARN_COOLDOWN_S * 1000) {
        p.lastWarnAt = now();
        p.warnings += 1;
        if (p.warnings >= CONFIG.STATIC_MAX_WARNINGS) {
          this.hooks.sendTo(id, { type: "warning", reason: "moved-during-static", final: true });
          this.eliminate(id, "moved during static phase", null);
          return;
        }
        this.hooks.sendTo(id, {
          type: "warning",
          reason: "moved-during-static",
          warnings: p.warnings,
          max: CONFIG.STATIC_MAX_WARNINGS,
        });
      }
    }
  }

  // ---------- the kill ----------
  assassinate(id, suspectId) {
    const a = this.players.get(id);
    if (this.phase !== "active") return { ok: false, error: "game not active" };
    if (!a || !a.alive) return { ok: false, error: "you are out" };
    const suspect = this.players.get(suspectId);
    if (!suspect || !suspect.alive) return { ok: false, error: "no such player" };

    // Server-authoritative proximity check (never trust the client's button).
    const dist = distanceMeters(a.pos, suspect.pos);
    const slack = Math.min(
      CONFIG.PROXIMITY_ACCURACY_SLACK_M,
      ((a.pos?.accuracy || 0) + (suspect.pos?.accuracy || 0)) / 2
    );
    if (dist > CONFIG.PROXIMITY_M + slack) {
      return { ok: false, error: `too far (${dist.toFixed(1)} m)` };
    }

    if (suspectId === a.targetId) {
      // Correct! Splice the chain: A inherits B's target.
      const victim = suspect;
      const inherited = victim.targetId; // C
      a.kills += 1;
      a.coins += CONFIG.COINS_PER_KILL;

      this.eliminate(victim.id, "assassinated", a.id, /*skipSplice*/ true);

      if (inherited === a.id) {
        // A was hunting B who was hunting A -> A is the last one standing.
        this.declareWinner(a.id);
        return { ok: true, success: true, won: true };
      }
      a.targetId = inherited;
      this.players.get(inherited).hunterId = a.id;
      this.hooks.audioReset(a.id); // A now hears a new person
      this.pushPlayer(a.id);
      this.hooks.sendTo(a.id, { type: "assassinate_result", success: true });
      this.pushMaster();
      return { ok: true, success: true };
    }

    // Wrong guess: A is out; A's hunter inherits A's target.
    this.hooks.sendTo(a.id, { type: "assassinate_result", success: false, reason: "wrong target" });
    this.eliminate(a.id, "guessed wrong", null);
    return { ok: true, success: false };
  }

  // ---------- elimination + chain repair ----------
  eliminate(id, reason, byId, skipSplice = false) {
    const p = this.players.get(id);
    if (!p || !p.alive) return;
    p.alive = false;

    const t = this.phaseTimers.get(id);
    if (t) clearTimeout(t);
    this.phaseTimers.delete(id);

    // Archive the rolling buffer for review.
    this.hooks.saveBuffer(id, { name: p.name, reason, code: this.code, at: new Date().toISOString() });

    this.hooks.sendTo(id, { type: "eliminated", reason, by: byId });

    if (!skipSplice) {
      // Heal the cycle: hunter(p) now hunts target(p).
      const hunterId = p.hunterId;
      const targetId = p.targetId;
      if (hunterId && targetId && hunterId !== id && targetId !== id) {
        const hunter = this.players.get(hunterId);
        const target = this.players.get(targetId);
        if (hunter && target && hunter.alive) {
          if (hunterId === targetId) {
            // Only the hunter remains.
            this.declareWinner(hunterId);
          } else {
            hunter.targetId = targetId;
            target.hunterId = hunterId;
            this.hooks.audioReset(hunterId);
            this.pushPlayer(hunterId);
          }
        }
      }
    }

    const aliveIds = [...this.players.values()].filter((x) => x.alive).map((x) => x.id);
    if (this.phase === "active" && aliveIds.length === 1) {
      this.declareWinner(aliveIds[0]);
    }
    this.pushMaster();
  }

  declareWinner(id) {
    this.winnerId = id;
    this.end(`winner: ${this.players.get(id)?.name ?? id}`);
  }

  // ---------- views ----------
  playerView(id) {
    const p = this.players.get(id);
    if (!p) return null;
    if (this.phase === "lobby") return { type: "state", phase: "lobby", name: p.name };
    if (this.phase === "ended") {
      return {
        type: "state",
        phase: "ended",
        winnerName: this.winnerId ? this.players.get(this.winnerId)?.name : null,
        youWon: this.winnerId === id,
      };
    }

    const target = p.targetId ? this.players.get(p.targetId) : null;

    // Anonymous nearby radar. We send each blip's real id as an opaque handle
    // (the client needs *something* to pass back when assassinating) but never
    // the player's name, and never which blip is the target.
    const nearby = [];
    let canAssassinate = false;
    if (p.alive && p.pos) {
      for (const other of this.players.values()) {
        if (other.id === id || !other.alive || !other.pos) continue;
        const d = distanceMeters(p.pos, other.pos);
        if (d <= CONFIG.NEARBY_RADAR_M) {
          const shown = CONFIG.COARSE_RADAR ? Math.round(d / 5) * 5 : Math.round(d);
          nearby.push({ id: other.id, dist: shown, mode: other.mode });
          if (d <= CONFIG.PROXIMITY_M + CONFIG.PROXIMITY_ACCURACY_SLACK_M) canAssassinate = true;
        }
      }
      nearby.sort((x, y) => x.dist - y.dist);
    }

    return {
      type: "state",
      phase: "active",
      alive: p.alive,
      mode: p.mode,
      phaseEndsAt: p.phaseEndsAt,
      warnings: p.warnings,
      maxWarnings: CONFIG.STATIC_MAX_WARNINGS,
      coins: p.coins,
      kills: p.kills,
      targetMode: target ? target.mode : null, // the clue: your target's static/move state
      nearby,
      canAssassinate,
      playersAlive: [...this.players.values()].filter((x) => x.alive).length,
    };
  }

  masterView() {
    const byId = (i) => this.players.get(i);
    return {
      type: "master_state",
      code: this.code,
      phase: this.phase,
      winnerName: this.winnerId ? byId(this.winnerId)?.name : null,
      players: [...this.players.values()].map((p) => ({
        id: p.id,
        name: p.name,
        alive: p.alive,
        connected: p.connected,
        mode: p.mode,
        coins: p.coins,
        kills: p.kills,
        hasPos: !!p.pos,
        warnings: p.warnings,
        hunting: p.targetId ? byId(p.targetId)?.name : null,
        huntedBy: p.hunterId ? byId(p.hunterId)?.name : null,
      })),
    };
  }

  pushPlayer(id) {
    const v = this.playerView(id);
    if (v) this.hooks.sendTo(id, v);
  }
  pushMaster() {
    this.hooks.broadcastMasters(this.masterView());
  }

  // Who should HEAR player `id`'s microphone? Their hunter.
  listenerOf(id) {
    const p = this.players.get(id);
    return p && p.alive ? p.hunterId : null;
  }
}
