import type { MetadataRoute } from "next";
export const dynamic = "force-static";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "TruePeak",
    short_name: "TruePeak",
    description: "Measure LUFS, loudness range, and true peak for music, podcasts, and broadcast audio. Compare files with a delivery target. Nothing is uploaded.",
    start_url: "/",
    display: "standalone",
    background_color: "#071412",
    theme_color: "#071412",
    icons: [
      {
        src: "/favicon.png",
        sizes: "192x192",
        type: "image/png",
      },
      {
        src: "/logo.png",
        sizes: "512x512",
        type: "image/png",
      },
      {
        src: "/icon-maskable.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}
