import type { Metadata } from "next";
import { TruePeakWorkbench } from "@/components/truepeak-workbench";
import { TELEMETRY_ENABLED } from "@/lib/telemetry-enabled";

// The workbench renders the title, because it follows the open tab.
export const metadata: Metadata = {
  title: null,
  alternates: { canonical: "/" },
};

export default function Page() {
  return <TruePeakWorkbench telemetryEnabled={TELEMETRY_ENABLED} />;
}

