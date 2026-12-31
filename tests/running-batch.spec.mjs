// The Advanced queue while a large batch is still running: rows, filters and
// search have to work before the last file finishes, and focus has to survive
// Remove and Cancel although the list changes several times a second.
import { expect, test } from "@playwright/test";
import { encodeWav } from "../scripts/dsp/lib/fixtures.mjs";

test.skip(({ browserName }) => browserName !== "chromium", "The page is slowed down over CDP");

const FILE_COUNT = 300;
// Slows the page and not the workers, so the main thread is the limit on any
// machine. A list that waits for a quiet moment then waits for the whole batch.
const CPU_SLOWDOWN = 4;

const SAMPLES = Float64Array.from({ length: 4000 }, (_, index) =>
  0.2 * Math.sin((2 * Math.PI * 440 * index) / 8000),
);
const FILES = Array.from({ length: FILE_COUNT }, (_, index) => ({
  name: `part ${String(index + 1).padStart(3, "0")}.wav`,
  mimeType: "audio/wav",
  buffer: Buffer.from(encodeWav({ channels: [SAMPLES], sampleRate: 8000 })),
}));

const filter = (page, name) =>
  page.getByRole("group", { name: "Filter files" }).getByRole("button", { name });
const row = (page, name) => page.locator(`[data-queue-nav="true"][aria-label="Inspect ${name}"]`);

async function startBatch(page) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/?ui=advanced&screen=session");
  await expect(page.locator("#truepeak-main")).toHaveAttribute("data-hydrated", "true");
  const client = await page.context().newCDPSession(page);
  await client.send("Emulation.setCPUThrottlingRate", { rate: CPU_SLOWDOWN });
  await page.locator('input[type="file"][accept^="audio/"]').setInputFiles(FILES);
}

/**
 * Waits for a row count, and fails if the batch ends first. Both are read in one
 * step inside the page, so the batch cannot end between them.
 */
async function expectRowsWhileRunning(page, { min = 1, max = FILE_COUNT, unfinished = true }) {
  const seen = await page.waitForFunction(
    ([least, most, unfinishedAllowed]) => {
      const active = Array.from(document.querySelectorAll('[aria-label="Filter files"] button'))
        .map((button) => /^Active \((\d+)\)$/.exec(button.textContent ?? ""))
        .find((match) => match != null)?.[1];
      const rows = Array.from(document.querySelectorAll('[data-queue-nav="true"]'));
      const listed =
        rows.length >= least &&
        rows.length <= most &&
        (unfinishedAllowed || !rows.some((entry) => entry.closest("article")?.querySelector('[role="progressbar"]')));
      return listed || active === "0" ? { listed, rows: rows.length, active } : null;
    },
    [min, max, unfinished],
  ).then((handle) => handle.jsonValue());
  expect(seen, "the list was still behind when the batch ended").toMatchObject({ listed: true });
  expect(Number(seen.active)).toBeGreaterThan(0);
}

test("Advanced view lists, filters and searches the files while they are measured", async ({ page }) => {
  await startBatch(page);
  await expectRowsWhileRunning(page, { min: FILE_COUNT });

  await expect(filter(page, /^Complete \([1-9]/)).toBeVisible();
  await filter(page, /^Complete/).click();
  await expectRowsWhileRunning(page, { max: FILE_COUNT - 1, unfinished: false });
  await filter(page, /^All/).click();
  await expectRowsWhileRunning(page, { min: FILE_COUNT });

  await page.getByRole("searchbox").fill("part 29");
  await expectRowsWhileRunning(page, { min: 10, max: 10 });
  await page.getByRole("searchbox").fill("");
  await expectRowsWhileRunning(page, { min: FILE_COUNT });

  // The last update of the batch is not lost to the update interval.
  await expect(filter(page, `Complete (${FILE_COUNT})`)).toBeVisible();
  await expect(filter(page, "Active (0)")).toBeVisible();
  await expect(page.getByText(`All ${FILE_COUNT} files finished`)).toBeAttached();
  await expect(page.locator('article [role="progressbar"]')).toHaveCount(0);
});

test("Remove and Cancel in the middle of a batch leave focus on a file", async ({ page }) => {
  await startBatch(page);
  // The last files of the batch: they are still waiting while the test runs.
  await expectRowsWhileRunning(page, { min: FILE_COUNT });

  await page.getByRole("button", { name: "Remove part 290.wav" }).press("Enter");
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove file" }).press("Enter");
  await expect(row(page, "part 290.wav")).toHaveCount(0);
  await expect(row(page, "part 291.wav")).toBeFocused();

  // Cancel turns into Retry in place, so focus stays on the button.
  await page.getByRole("button", { name: "Cancel part 292.wav" }).press("Enter");
  await expect(page.getByRole("button", { name: "Retry part 292.wav" })).toBeFocused();

  // Under the Active filter the canceled file leaves the list with its button.
  await filter(page, /^Active/).click();
  await expect(row(page, "part 292.wav")).toHaveCount(0);
  await page.getByRole("button", { name: "Cancel part 294.wav" }).press("Enter");
  await expect(row(page, "part 294.wav")).toHaveCount(0);
  await expect(row(page, "part 295.wav")).toBeFocused();
  await expectRowsWhileRunning(page, { max: FILE_COUNT - 3 });

  await expect(filter(page, "Active (0)")).toBeVisible();
  await expect(filter(page, `Complete (${FILE_COUNT - 3})`)).toBeVisible();
  await expect(filter(page, "Failed or canceled (2)")).toBeVisible();
});
