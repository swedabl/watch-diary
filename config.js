// Shared config for the watch diary PWA.
// SUPABASE_KEY is the publishable/anon key — safe to expose client-side,
// access is restricted entirely by the table's Row Level Security policy.
window.WATCH_DIARY_CONFIG = {
  SUPABASE_URL: "https://yulrofavilzzkemdaknt.supabase.co",
  SUPABASE_KEY: "sb_publishable_XGZPxICcGgljkk7b3omb8Q_DkR88JO1",

  watch: "Tudor Pelagos Ultra",
  movement: "MT5602-U (COSC + Master Chronometer, spec -2/+4 sec/day)",
  specMin: -2,
  specMax: 4,
  banners: {
    background: "Watch is ~1 year old. Historical baseline rate (prior to this diary): approx. -1 sec/day, well within spec.",
    experiment: "2026-10-07: Testing face-down resting position (previously face-up) to isolate positional drift effect.",
    service: "2026-11-25: Returned from Tudor after a guarantee service. Amplitude is back up — expect accuracy to reset vs. the pre-service readings above.",
  },
  serviceDate: "2026-11-25",
};
