import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { encodeWav } from "../scripts/dsp/lib/fixtures.mjs";

// A file that was cut off in a copy or an export has to stand out everywhere a
// healthy one would pass.

const SAMPLE_RATE = 48_000;
const INCOMPLETE =
  "This file looks incomplete. It should last 0:40, but only 0:02 could be read. Export or copy it again.";

/** Two seconds at about -14 LUFS, which is on target, under a header of `headerSeconds`. */
function wav(name, headerSeconds) {
  const samples = Float32Array.from({ length: 2 * SAMPLE_RATE }, (_, index) =>
    0.2 * Math.sin((2 * Math.PI * 997 * index) / SAMPLE_RATE),
  );
  return {
    name,
    mimeType: "audio/wav",
    buffer: Buffer.from(encodeWav({
      channels: [samples, samples],
      sampleRate: SAMPLE_RATE,
      declaredDataBytes: headerSeconds * SAMPLE_RATE * 2 * Float32Array.BYTES_PER_ELEMENT,
    })),
  };
}

test("a cut-off file is marked incomplete beside a healthy one", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/?ui=advanced");
  await expect(page.locator("#truepeak-main")).toHaveAttribute("data-hydrated", "true");
  await page
    .locator('input[type="file"][accept^="audio/"]')
    .setInputFiles([wav("cut.wav", 40), wav("healthy.wav", 2)]);
  await expect(page.getByText(/^All 2 files finished/)).toBeAttached();

  const row = (name) => page.getByRole("article").filter({
    has: page.getByRole("button", { name: `Inspect ${name}` }),
  });
  await expect(row("cut.wav").getByText("Incomplete", { exact: true })).toBeVisible();
  await expect(row("cut.wav").getByText("On target", { exact: true })).toHaveCount(0);
  await expect(row("cut.wav").getByText("complete", { exact: true })).toHaveCount(0);
  await expect(row("cut.wav")).toContainText("LUFS");
  await expect(row("healthy.wav").getByText("On target", { exact: true })).toBeVisible();
  await expect(row("healthy.wav").getByText("Incomplete", { exact: true })).toHaveCount(0);

  await page.getByRole("button", { name: "Inspect cut.wav" }).first().click();
  const details = page.locator("[data-inspector-panel]");
  await expect(details.getByRole("heading", { name: "cut.wav" })).toBeVisible();
  await expect(details.locator("[data-next-step]")).toHaveText(INCOMPLETE);
  await expect(details.getByText(INCOMPLETE)).toHaveCount(1);

  // Its loudness covers only part of the program, so it is no distance either.
  await page.getByRole("tab", { name: /^Compare/ }).click();
  const card = page.locator(".tp-selected-row", { hasText: "Distance to target" }).filter({ hasText: "cut.wav" });
  await expect(card.getByText("Distance to target").locator("..")).toContainText("n/a");
  await page.getByRole("tab", { name: /^Files/ }).click();

  await page.getByRole("button", { name: /^Needs attention/ }).click();
  await expect(row("cut.wav")).toBeVisible();
  await expect(row("healthy.wav")).toHaveCount(0);

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: /CSV/ }).first().click(),
  ]);
  const lines = readFileSync(await download.path(), "utf8").split("\n");
  expect(lines[0].endsWith(",Warnings")).toBe(true);
  expect(lines.find((line) => line.startsWith("cut.wav,"))).toContain(INCOMPLETE);
  expect(lines.find((line) => line.startsWith("healthy.wav,"))).not.toContain("incomplete");

  await page.goto("/?ui=advanced&screen=session&analysis=measure-only&filter=attention");
  await expect(row("cut.wav").getByText("Incomplete", { exact: true })).toBeVisible();
  await expect(row("healthy.wav")).toHaveCount(0);
});
