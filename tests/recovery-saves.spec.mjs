// The recovery copy keeps up with a large batch: once the batch ends, a reload
// brings back every file that finished.
import { expect, test } from "@playwright/test";
import { encodeWav } from "../scripts/dsp/lib/fixtures.mjs";

test.skip(({ browserName }) => browserName !== "chromium", "The page is slowed down over CDP");

const FILE_COUNT = 300;
// Slows the page and not the workers, so files finish faster than the page can
// save them one by one.
const CPU_SLOWDOWN = 4;

const SAMPLES = Float64Array.from({ length: 4000 }, (_, index) =>
  0.2 * Math.sin((2 * Math.PI * 440 * index) / 8000),
);
const FILES = Array.from({ length: FILE_COUNT }, (_, index) => ({
  name: `part ${String(index + 1).padStart(3, "0")}.wav`,
  mimeType: "audio/wav",
  buffer: Buffer.from(encodeWav({ channels: [SAMPLES], sampleRate: 8000 })),
}));

test("a reload right after a large batch restores every finished file", async ({ page }) => {
  await page.goto("/?ui=advanced&screen=session");
  await expect(page.locator("#truepeak-main")).toHaveAttribute("data-hydrated", "true");
  const client = await page.context().newCDPSession(page);
  await client.send("Emulation.setCPUThrottlingRate", { rate: CPU_SLOWDOWN });
  await page.locator('input[type="file"][accept^="audio/"]').setInputFiles(FILES);

  await expect(page.getByText(`All ${FILE_COUNT} files finished`)).toBeAttached();
  await page.reload();

  await expect(page.locator("#truepeak-main")).toHaveAttribute("data-hydrated", "true");
  await expect(
    page.getByRole("group", { name: "Filter files" })
      .getByRole("button", { name: `Complete (${FILE_COUNT})` }),
  ).toBeVisible();
});
