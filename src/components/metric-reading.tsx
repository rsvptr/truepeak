import { cn } from "@/lib/utils";

/**
 * One measured value. The number and its unit stay on one line; a qualifier
 * such as "(unstable)" gets its own muted line. A measured true peak over the
 * ceiling is named as well as colored.
 */
export function MetricReading({ value, overCeiling = false }: { value: string; overCeiling?: boolean }) {
  const [, reading = value, qualifier] = /^(.*?)(?: (\([^)]*\)))?$/.exec(value) ?? [];
  return (
    <>
      <span className={cn(/^[-+]?\d/.test(reading) && "whitespace-nowrap", overCeiling && "text-[var(--danger)]")}>
        {reading}
      </span>
      {qualifier ? <span className="block text-xs font-medium leading-4 text-[var(--muted)]">{qualifier}</span> : null}
      {overCeiling ? <span className="block text-xs font-medium leading-4 text-[var(--danger)]">Over limit</span> : null}
    </>
  );
}
