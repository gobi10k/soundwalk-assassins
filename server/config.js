// All the knobs in one place. These are the levers you'll want to tune on a
// real playtest — especially the GPS-related ones (see README caveats).
export const CONFIG = {
  PORT: process.env.PORT || 3000,

  // --- Geolocation / proximity ---
  // Consumer phone GPS is typically accurate to ~5–15 m, so a literal 5 m kill
  // radius is right at the edge of what hardware can do. Treat this as a design
  // dial, not a guarantee. We accept a kill if reported_distance <= radius +
  // a slack derived from both players' reported accuracy (capped).
  PROXIMITY_M: 5, // "within 5 metres" to assassinate
  PROXIMITY_ACCURACY_SLACK_M: 8, // max extra metres granted from GPS accuracy
  NEARBY_RADAR_M: 40, // how far away other players show up as anonymous blips
  COARSE_RADAR: false, // true => round blip distances to reduce triangulation

  // --- Static / movement phases (per player, independent timelines) ---
  STATIC_MIN_S: 20,
  STATIC_MAX_S: 45,
  MOVE_MIN_S: 30,
  MOVE_MAX_S: 90,
  STATIC_WARN_M: 8, // moving more than this from your anchor during a static phase => warning
  STATIC_WARN_COOLDOWN_S: 4, // min seconds between warnings
  STATIC_MAX_WARNINGS: 3, // this many warnings during static => eliminated

  // --- Audio ---
  AUDIO_SAMPLE_RATE: 16000, // mono; keep capture + playback contexts at this rate
  BUFFER_SECONDS: 30, // rolling per-player buffer saved on elimination

  // --- Coins (scaffolded, not wired into gameplay yet) ---
  STARTING_COINS: 10,
  COINS_PER_KILL: 5,
};
