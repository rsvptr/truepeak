import type { Metadata, Viewport } from "next";
import { IBM_Plex_Mono, Space_Grotesk } from "next/font/google";
import { Telemetry } from "@/components/telemetry";
import { TELEMETRY_ENABLED } from "@/lib/telemetry-enabled";
import { THEME_COLOR } from "@/lib/theme-color";
import "./globals.css";

const sans = Space_Grotesk({
  subsets: ["latin"],
  variable: "--font-sans",
});

const mono = IBM_Plex_Mono({
  subsets: ["latin"],
  variable: "--font-mono",
  weight: ["400", "500", "600"],
  // Only the lazily loaded timeline chart uses the mono face.
  preload: false,
});

const APP_DESCRIPTION =
  "Measure LUFS, loudness range, and true peak for music, podcasts, and broadcast audio. Compare files with a delivery target. Nothing is uploaded.";

// Forks and self-hosted deployments should get OG/canonical URLs that point at
// their own origin, not the original author's. Prefer an explicit site URL,
// fall back to the project's production domain, which Vercel provides at build
// time, and only fall back to the canonical deployment as a last resort. Not
// VERCEL_URL: that names one deployment, and with deployment protection on it
// answers link previews with a login page.
const SITE_URL =
  process.env.NEXT_PUBLIC_SITE_URL ??
  (process.env.VERCEL_PROJECT_PRODUCTION_URL
    ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
    : undefined) ??
  "https://true-peak.vercel.app";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: "TruePeak: check LUFS and true peak in your browser",
  description: APP_DESCRIPTION,
  applicationName: "TruePeak",
  category: "music",
  keywords: ["TruePeak", "LUFS", "loudness", "true peak", "R128", "audio analysis", "mastering"],
  manifest: "/manifest.webmanifest",
  openGraph: {
    title: "TruePeak: check LUFS and true peak in your browser",
    description: APP_DESCRIPTION,
    url: "/",
    siteName: "TruePeak",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "TruePeak: check LUFS and true peak in your browser",
    description: APP_DESCRIPTION,
  },
};

export function generateViewport(): Viewport {
  // Match the browser UI (address bar, status bar) to the active theme, and
  // extend the layout into notch/home-indicator areas so the safe-area
  // padding in globals.css can take over.
  // Media-qualified colors keep the static shell aligned with the OS before
  // the pre-paint script resolves a saved choice. The client mutates these
  // React-owned tags in place after a theme toggle.
  return {
    width: "device-width",
    initialScale: 1,
    viewportFit: "cover",
    interactiveWidget: "resizes-content",
    themeColor: [
      { media: "(prefers-color-scheme: light)", color: THEME_COLOR.light },
      { media: "(prefers-color-scheme: dark)", color: THEME_COLOR.dark },
    ],
  };
}

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" data-theme="dark" suppressHydrationWarning>
      <body className={`${sans.variable} ${mono.variable}`}>
        {/* Pre-paint theme correction: the static shell ships with data-theme="dark" and no
            server ever reads the cookie, so first-time visitors whose OS prefers light would
            otherwise see a dark flash before React applies their preference.
            Runs before anything renders; cookie still wins when present.
            It also flags a reload into the session screen, which the static shell cannot
            render, so globals.css hides the home screen until hydration. */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              "(function(){try{var m=document.cookie.match(/(?:^|;\\s*)truepeak-theme=(light|dark)(?:;|$)/);var t=m?m[1]:(window.matchMedia&&window.matchMedia('(prefers-color-scheme: light)').matches?'light':'dark');document.documentElement.dataset.theme=t;if(new URLSearchParams(location.search).get('screen')==='session'){document.documentElement.dataset.bootScreen='session';}}catch(e){}})();",
          }}
        />
        {children}
        {TELEMETRY_ENABLED ? <Telemetry /> : null}
      </body>
    </html>
  );
}
