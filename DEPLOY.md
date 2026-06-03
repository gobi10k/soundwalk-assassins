# Deploying Soundwalk Assassins

You're putting this online so people can join from their own phones. Two things
shape everything below, so read them first:

1. **This is a stateful Node + WebSocket server, not a static site.** Game state
   lives in memory and every player's socket must hit the *same running process*.
   That rules out the usual static/JAMstack hosts — **Vercel, Netlify, GitHub
   Pages and Firebase Hosting cannot run this**, because their serverless model
   doesn't hold long-lived WebSocket connections. If your gobi_10k site lives on
   one of those, leave it there and run the game on a **subdomain** (e.g.
   `assassins.gobi10k.xxx`) pointed at a real Node host.

2. **Phones require HTTPS.** `getUserMedia` (mic) and `geolocation` only work in a
   secure context on mobile. Both paths below give you HTTPS. The client already
   upgrades the socket to `wss://` automatically when the page is served over
   `https`, so there's nothing to change in the code.

Pick a path:

- **Path A — Render.** Zero DevOps, free to start, live in ~5 minutes. Best for a
  first round of phone testing. Caveat: the free tier sleeps (below).
- **Path B — Hetzner/any VPS.** ~€4–5/mo, full control, no sleep, recordings
  persist. Better once you're testing seriously or want the buffers to stick
  around.
- **Path C — Raspberry Pi at home.** Free (you own the Pi), via a Cloudflare
  Tunnel for public HTTPS. Great for self-hosted testing; bounded by your home
  upload bandwidth.

---

## Before either path: get it into Git

```bash
cd soundwalk-assassins
git init
git add .
git commit -m "Soundwalk Assassins v1"
# create an empty repo on GitHub, then:
git remote add origin git@github.com:gobi10k/soundwalk-assassins.git
git push -u origin main
```

`.gitignore` already excludes `node_modules/`, saved `.wav` recordings, and `.env`.

---

## Path A — Render (fastest)

1. Push to GitHub (above).
2. On Render: **New → Web Service** → connect the repo. It auto-detects Node.
   - **Build command:** `npm install`
   - **Start command:** `npm start`
   - Render injects `PORT` automatically; the server already reads `process.env.PORT`.
   *(Or use the included `render.yaml`: **New → Blueprint** reads it and fills these in.)*
3. **Environment → add variable** `MASTER_KEY` = something only you know. Don't use
   the default `letmein` in public.
4. Deploy. You get `https://soundwalk-assassins-xxxx.onrender.com`.
   - Master: `…onrender.com/master.html`
   - Players: `…onrender.com/player.html`
5. **Custom subdomain (optional):** Render → Settings → Custom Domains → add
   `assassins.gobi10k.xxx`, then create the CNAME it shows you at your DNS host.
   Render issues the TLS cert. Hand players the pretty URL.

**What to know about the free tier (verified early 2026 — Render shifts its plans,
so confirm on their pricing page):**

- It **spins down after ~15 min idle** and cold-starts in ~30–60 s. The first person
  to load the page after a quiet spell waits a minute. **Wake it yourself** by
  opening the master page a couple of minutes before a session.
- A restart (sleep, redeploy, or crash) **wipes in-memory game state** — any game in
  progress ends. Start games only once everyone's connected and the service is warm.
- The disk is **ephemeral**: saved `.wav` buffers disappear on redeploy/restart. Fine
  for testing; if you want to keep them, download them from the master page during the
  session, or move to Path B / add a paid persistent disk.
- Free tier is a **single instance with no autoscaling** — which is exactly what this
  app needs. If you ever upgrade, **do not enable horizontal scaling**: multiple
  instances would split players across separate in-memory games. Keep it at 1.

---

## Path B — VPS (Hetzner shown; any Ubuntu box is the same)

Gives you a persistent process, no cold starts, and recordings that survive. You'll
run the Node app on port 3000 and put **nginx** in front of it for HTTPS + WebSocket
upgrade. Hetzner's smallest shared-vCPU box (CX22, ~€4/mo, Falkenstein/Nuremberg — low
latency from NL) is plenty.

### 1. Provision + base setup

Create an Ubuntu 24.04 server, then SSH in:

```bash
# install Node 20 (NodeSource)
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs nginx
sudo npm install -g pm2

# get the code
git clone https://github.com/gobi10k/soundwalk-assassins.git
cd soundwalk-assassins
npm install --omit=dev
```

### 2. Run it under pm2 (restarts on crash/reboot)

```bash
MASTER_KEY='your-secret' PORT=3000 pm2 start server/server.js --name assassins
pm2 save
pm2 startup   # run the command it prints, to start on boot
```

Better: put the secret in an env file rather than the shell history —
`pm2 start server/server.js --name assassins` after exporting `MASTER_KEY` and
`PORT` via an `ecosystem.config.cjs` or `/etc/environment`.

### 3. Point DNS at the box

At your DNS host, add an **A record**: `assassins.gobi10k.xxx → <server IP>`.

### 4. nginx reverse proxy — *with the WebSocket upgrade headers*

This is the part people miss: without the `Upgrade`/`Connection` headers the page
loads but the socket never connects. Create `/etc/nginx/sites-available/assassins`:

```nginx
server {
    listen 80;
    server_name assassins.gobi10k.xxx;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;

        # --- WebSocket upgrade (required) ---
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";

        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # keep idle sockets alive (lobby waiting, etc.)
        proxy_read_timeout 600s;
        proxy_send_timeout 600s;
    }
}
```

```bash
sudo ln -s /etc/nginx/sites-available/assassins /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

### 5. HTTPS with Let's Encrypt

```bash
sudo apt-get install -y certbot python3-certbot-nginx
sudo certbot --nginx -d assassins.gobi10k.xxx
```

Certbot rewrites the nginx block to serve `:443` with auto-renewing TLS. Done —
visit `https://assassins.gobi10k.xxx/master.html`.

To update later: `git pull && npm install --omit=dev && pm2 restart assassins`.

### Docker alternative

A `Dockerfile` is included if you'd rather run it containerised
(`docker build -t assassins . && docker run -e MASTER_KEY=... -p 3000:3000 assassins`).
You'd still want nginx + certbot in front for TLS, exactly as above.

---

## Path C — Raspberry Pi at home (Cloudflare Tunnel)

Running the server on the Pi is the easy part. The only real problem is getting a
public **HTTPS** URL to a box behind your router — and here it's non-negotiable: this
is a *sound walk*, so players are scattered across the city on mobile data, **not** on
your WiFi. That rules out LAN-only hosting and private mesh (Tailscale private) — the
testers' phones must reach the Pi over the public internet, with HTTPS.

A **Cloudflare Tunnel** is the cleanest way to do that from home: the Pi makes an
outbound connection to Cloudflare, so there's **no port forwarding**, it works behind
**CGNAT** (common on Dutch fibre/mobile), and Cloudflare terminates TLS. WebSockets
tunnel through fine.

### 1. Run the app on the Pi

64-bit Pi OS, Node 20 (ARM builds are official):

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
sudo npm install -g pm2

git clone https://github.com/gobi10k/soundwalk-assassins.git
cd soundwalk-assassins
npm install --omit=dev

MASTER_KEY='your-secret' PORT=3000 pm2 start server/server.js --name assassins
pm2 save && pm2 startup   # run the command it prints, for start-on-boot
```

The Pi needs to be on your **normal network with internet** (WiFi or ethernet to the
router) — not the direct Mac↔Pi ethernet link you use for the DTG Looper; that's a
private point-to-point link with no route to the outside.

### 2. Expose it with cloudflared

Install `cloudflared` using Cloudflare's current ARM/Raspberry Pi instructions (their
apt repo at `pkg.cloudflare.com`), then pick one:

**Quick tunnel — no domain, instant, ephemeral URL (good for a first test):**

```bash
cloudflared tunnel --url http://localhost:3000
```

Prints a random `https://<something>.trycloudflare.com`. Share `…/master.html` and
`…/player.html` on it. The URL changes every run — fine for ad-hoc sessions.

**Named tunnel — stable subdomain (if you have a domain on Cloudflare):**

```bash
cloudflared tunnel login
cloudflared tunnel create assassins
cloudflared tunnel route dns assassins assassins.gobi10k.xxx
# point the tunnel's ingress at http://localhost:3000 in ~/.cloudflared/config.yml, then:
sudo cloudflared service install   # runs on boot, restarts itself
```

Gives a permanent `https://assassins.gobi10k.xxx`.

### What the Pi can and can't handle

- **CPU/RAM is a non-issue.** A Pi 5 (even a Pi 4) coasts through this — the relay is
  raw binary passthrough, no transcoding.
- **Your home *upload* bandwidth is the real ceiling.** Every player is one ~256 kbit/s
  mono stream in *and* one out, all funnelled through the Pi's single connection. Budget
  roughly **N × 0.25 Mbit/s of upload** — ≈2.5 Mbit/s for 10 players, ≈5 for 20. Fine on
  fibre; tight on low-upload cable/DSL. When you outgrow it, that's the cue to move to a
  VPS (Path B), where upstream is symmetric and latency is lower.
- **Reliability is your home power + internet.** pm2 restarts the app, the tunnel-as-
  service restarts itself, but for a festival a €4 VPS is less nerve-wracking than
  betting on the flat's uplink staying up for the whole game.

---

## Phone-testing checklist

- [ ] Open `https://…/master.html`, enter a code + your `MASTER_KEY`, **Open Control Room**.
- [ ] Each player opens `https://…/player.html`, enters the **same code**, taps **Join**,
      and **grants mic + location** when prompted. (First load on iOS Safari sometimes
      needs a second tap after the permission dialog — that tap is the audio "gesture".)
- [ ] Tell everyone to wear **headphones/earbuds** — otherwise the audio they're playing
      leaks back into their mic and pollutes their hunter's stream.
- [ ] Confirm each player shows a **GPS fix (±N m)** in the lobby before you Start.
- [ ] Start outdoors in an **open area** first. Bump `PROXIMITY_M` to 8–10 in
      `server/config.js` for the first runs — a literal 5 m is below phone-GPS accuracy
      (see the caveats in `README.md`). Redeploy/restart after editing config.
- [ ] If on Render free tier, **wake the service** (load the master page) a couple of
      minutes before kickoff so nobody hits the cold-start.

## Quick troubleshooting

| Symptom | Likely cause |
|---|---|
| Page loads but nothing connects / no audio routing | WebSocket blocked — missing nginx `Upgrade` headers, or you're on a host that doesn't support WS (Vercel/Netlify). |
| Mic/location permission never asked, or "not allowed" | Page isn't on HTTPS, or permissions were denied earlier — reset site permissions in the browser. |
| First load takes ~1 min | Render free-tier cold start. Wake it first. |
| Saved recordings vanished | Ephemeral disk on the PaaS — expected; download during the session or use the VPS. |
| Everyone in "their own game" after a scale-up | More than one server instance — keep it to a single instance (state is in-memory). |
| iOS audio silent until a tap | Browsers gate audio behind a user gesture; the Join tap handles it, but a stray reload can require another tap. |

## Security notes (for a public URL)

- Set a real `MASTER_KEY`; the recordings endpoint is gated by it.
- The recordings download passes the key as a `?key=` query param — encrypted in transit
  over HTTPS, but it can land in server/proxy logs. Rotate the key between events and
  don't treat saved buffers as private/secure storage.
- There's no rate limiting or account system yet; the access code is the only gate to
  joining a game. Fine for friends-and-festival testing, not for a hostile public.
