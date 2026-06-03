# Soundwalk Assassins

A browser-based **Assassins** game played as a **sound walk**. Every player hears
one other player's live microphone and must hunt them through real space by
matching that sound to a person — before their own hunter finds them.

This is a working **v1 vertical slice**: lobby, kill-chain, live audio routing,
GPS proximity, static/movement enforcement, and the 30-second rolling buffer are
all implemented. The coin/effects system is scaffolded but intentionally not yet
wired into gameplay (see below).

---

## The loop

Players form a single directed **cycle**: `A → B → C → … → A`.

- You continuously **hear your target** (the next person in the cycle).
- You are **heard by your hunter** (the previous person).
- You also see your target's current **mode** (STATIC / MOVEMENT) — a clue — and an
  anonymised **radar** of other players nearby (their distance + their mode).
- You do **not** see which nearby blip *is* your target, and you never receive
  your target's identity. You have to match the audio + the mode clue to a blip.
- Get within range of the signal you believe is your target and **assassinate**.
  - **Right** → the victim is out, you inherit their target, the cycle splices shut.
  - **Wrong** → *you* are out, and your hunter inherits your target.
- **Static / movement**: each player has their own alternating timeline. Move
  during your STATIC phase and you're warned; keep moving and you're eliminated.
- On any elimination, that player's **last 30 s of audio** is saved as a `.wav`
  the master can review.

Last player standing wins.

---

## Architecture

```
browser (player)                     Node server                     browser (master)
─────────────────                    ───────────                     ────────────────
mic ─AudioWorklet─► PCM16 ─WS(bin)─►  AudioRelay                       control panel
                                       ├─ 30s ring buffer / player     ├─ start / end / reset
speaker ◄─AudioWorklet◄─ PCM16 ◄────  └─ routes mic ► hunter           ├─ live chain view
GPS ─WS(json)─────────────────────►  GameManager                      └─ saved buffers (audio)
                                       ├─ cycle, targets, kills
                                       ├─ static/move phases
                                       └─ proximity (Haversine)
```

- **Audio transport is server-relayed raw PCM** (16 kHz mono Int16 over the
  WebSocket), played through a Web Audio graph. This was a deliberate choice over
  WebRTC for v1 because: the master must monitor + buffer + (later) apply effects
  centrally; routing changes every time the chain splices, and raw PCM is
  chunk-independent so there's no codec-header pain on reroute; and it makes the
  rolling buffer and future effects trivial (it's already a Web Audio node graph).
  **Production upgrade path:** swap the relay for an SFU (LiveKit / mediasoup) and
  feed its server-side track into the same ring buffer. The game logic doesn't change.
- **Anti-cheat posture (v1, partial):** the client is never told its target's id
  or distance, and incoming audio carries no sender identity, so you can't trivially
  read off who your target is. Nearby blips are keyed by player id (the client needs
  a handle to assassinate), so a determined player inspecting traffic could correlate
  blips over time — fine for a friendly game, harden with rotating opaque tokens later.

Files:

```
server/
  server.js        Express + WebSocket, protocol, audio pass-through, recordings API
  gameManager.js   all authoritative game state + rules (unit-tested)
  audioRelay.js    per-player 30s ring buffer, routing, WAV flush
  geo.js           Haversine distance
  config.js        every tunable knob
public/
  index / player / master  (.html + .js)
  capture-worklet.js   mic → Int16 PCM
  playback-worklet.js  jitter-buffered playback
  styles.css           surveillance-terminal theme
recordings/        saved .wav buffers land here
```

---

## Run it

Requires Node 18+.

```bash
npm install
npm start
# player : http://localhost:3000/player.html
# master : http://localhost:3000/master.html   (master key: "letmein")
```

Set a real master key with `MASTER_KEY=... npm start`.

**Quick local test (one machine):** open the master page, pick a code (e.g. `SOLWAY`),
enter the key, **Open Control Room**. Open two+ player tabs, join with that code, then
**Start Hunt**. On `localhost`, mic/GPS work without HTTPS. Use headphones to avoid
your mic picking up the audio you're playing.

### Phones need HTTPS

`getUserMedia` and `geolocation` only work in a **secure context** on phones. For a
real outdoor playtest you must serve over HTTPS. Easiest: a tunnel —

```bash
npx localtunnel --port 3000          # or: cloudflared tunnel --url http://localhost:3000
```

— and hand players the `https://…` URL. (A `wss://` socket is selected automatically
when the page is served over `https`.)

### Putting it on a real domain

To deploy for multi-phone testing on your own URL, see **[DEPLOY.md](DEPLOY.md)** —
it covers a fast managed path (Render) and a persistent VPS path (nginx + Let's
Encrypt), plus a phone-testing checklist. Note: static-site hosts (Vercel, Netlify,
GitHub Pages, Firebase Hosting) **cannot** run this — it needs a persistent Node
process for the WebSocket server, so run it on a subdomain.

---

## Real-world caveats (read before playtesting)

- **The 5 m kill radius is at the edge of consumer GPS.** Phone GPS is typically
  accurate to ±5–15 m, worse among buildings. The server grants a little slack
  based on each player's reported accuracy (`PROXIMITY_ACCURACY_SLACK_M`), but
  expect this to feel finicky. Tune `PROXIMITY_M` upward (8–10 m) for first tests,
  and prefer open areas.
- **Static-phase drift detection** uses the same noisy GPS. `STATIC_WARN_M` is set
  to 8 m to absorb jitter; a stationary phone can still drift enough to false-trigger
  on a bad fix. Tune per environment.
- **Audio latency** over a relay (especially through a tunnel) can be a second or
  more. That's fine for "identify the ambience" but don't expect conversation-grade
  sync. An SFU lowers this substantially.
- **`AudioContext({sampleRate: 16000})`** is honoured by current Chrome/Firefox;
  some older Safari builds ignore it and pick 44.1/48 kHz. The capture worklet still
  works (it just sends whatever rate the context runs at), but the server assumes
  16 kHz when writing WAVs — if you target Safari, read `audioCtx.sampleRate` and
  send it to the server so the relay/WAV header match.

---

## What's next (hooks already in place)

- **Coins & effects.** `STARTING_COINS` / `COINS_PER_KILL` are tracked and shown.
  The insertion point for audio FX is marked in `player.js` (between `playbackNode`
  and `destination`) — buying an effect on *your* outgoing audio means inserting a
  node in the *capture* path before sending; "removing" a target's effect is a
  server-side routing/processing decision. A coin economy + a small shop UI slots
  onto the existing state messages without touching the core loop.
- **Master live-monitor.** The server already has every player's stream; add a
  master subscribe message to listen in live, not just post-mortem.
- **Late joins / spectators**, map view for the master, and rotating blip tokens
  for stronger anti-cheat.
```
