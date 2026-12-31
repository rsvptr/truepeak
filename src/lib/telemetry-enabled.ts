// Telemetry defaults to off. A deployment operator must both deploy on Vercel
// and explicitly opt in with NEXT_PUBLIC_ENABLE_TELEMETRY=1; without that flag,
// no Analytics or Speed Insights script loads, hosted or not.
//
// Server components only. The layout mounts telemetry from this and the page
// passes it to the home screen's note, so the two cannot disagree.
export const TELEMETRY_ENABLED =
  process.env.VERCEL === "1" && process.env.NEXT_PUBLIC_ENABLE_TELEMETRY === "1";
