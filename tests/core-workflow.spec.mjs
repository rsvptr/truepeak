// The path every session takes, through the parts only the production build wires
// together: retargeting, sorting, export, cancel, recovery and the headers.
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { encodeWav } from "../scripts/dsp/lib/fixtures.mjs";

const SAMPLE_RATE = 48_000;

/** A stereo 997 Hz tone at about -14 LUFS: on target for the default preset. */
function tone(name) {
  const samples = Float64Array.from({ length: SAMPLE_RATE * 2 }, (_, index) =>
    0.2 * Math.sin((2 * Math.PI * 997 * index) / SAMPLE_RATE),
  );
  return {
    name,
    mimeType: "audio/wav",
    buffer: Buffer.from(encodeWav({ channels: [samples, samples], sampleRate: SAMPLE_RATE })),
  };
}

async function open(page) {
  const response = await page.goto("/?ui=advanced");
  await expect(page.locator("#truepeak-main")).toHaveAttribute("data-hydrated", "true");
  return response;
}

const addFiles = (page, files) =>
  page.locator('input[type="file"][accept^="audio/"]').setInputFiles(files);
const rows = (page) => page.locator("article").filter({ has: page.locator('[data-queue-nav="true"]') });
const rowsWithText = (page, text) => rows(page).filter({ has: page.getByText(text, { exact: true }) });
const names = (page) => rows(page).locator('button[data-queue-nav="true"]');

/** What IndexedDB holds, independent of what the page shows. */
const storedNames = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open("truepeak-live-session");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const all = request.result.transaction("jobs").objectStore("jobs").getAll();
          all.onsuccess = () => {
            request.result.close();
            resolve(all.result.map((row) => row.fileName).sort());
          };
        };
      }),
  );

test("results follow the preset and the sort, and export as CSV under the CSP", async ({ page }) => {
  const response = await open(page);
  expect(response.headers()["content-security-policy"]).toMatch(/(?:^|; )connect-src 'self' blob:;/);

  await addFiles(page, [tone("zulu.wav"), tone("alpha.wav")]);
  await expect(rowsWithText(page, "On target")).toHaveCount(2);

  await page.getByRole("button", { name: /^Presets/ }).click();
  const drawer = page.getByRole("dialog", { name: "Presets" });
  await drawer.getByRole("radio", { name: /Broadcast EBU R128/ }).click();
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(rowsWithText(page, "Too loud")).toHaveCount(2);
  await expect(rowsWithText(page, "On target")).toHaveCount(0);

  await expect(names(page)).toHaveText(["zulu.wav", "alpha.wav"]);
  await page.getByRole("combobox", { name: "Sort:" }).selectOption({ label: "File name" });
  await expect(names(page)).toHaveText(["alpha.wav", "zulu.wav"]);

  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/^truepeak-analysis-.+\.csv$/);
  const [header] = (await readFile(await download.path(), "utf8")).split("\n");
  expect(header).toMatch(/^\uFEFFFilename \(.+?\),Status,Analysis Mode,Target,.*,True Peak dBTP,/);
});

test("a canceled file stays canceled, and finished results come back after a reload", async ({ page }) => {
  await open(page);
  await addFiles(page, [tone("one.wav"), tone("two.wav")]);
  await expect(rowsWithText(page, "complete")).toHaveCount(2);
  await expect.poll(() => storedNames(page)).toEqual(["one.wav", "two.wav"]);

  // No worker hears of the third file, so it cannot finish before the click.
  await page.evaluate(() => {
    Worker.prototype.postMessage = () => {};
  });
  await addFiles(page, [tone("three.wav")]);
  await rows(page).getByRole("button", { name: "Cancel three.wav" }).click();
  await expect(rowsWithText(page, "canceled")).toHaveCount(1);

  await page.reload();
  await expect(rowsWithText(page, "complete")).toHaveCount(2);
  await expect(names(page)).toHaveCount(2);
});
