// How the session answers a click: where a file opens, where focus goes, where
// notices show, what the file filter and search say, and what a destructive
// dialog tells you before you confirm it.
import { expect, test } from "@playwright/test";
import { encodeWav } from "../scripts/dsp/lib/fixtures.mjs";

const SAMPLE_RATE = 48_000;

/** A stereo 997 Hz tone. It reads about 20 * log10(amplitude) LUFS and dBTP. */
function tone(name, amplitude = 0.2) {
  const samples = Float64Array.from({ length: SAMPLE_RATE * 2 }, (_, index) =>
    amplitude * Math.sin((2 * Math.PI * 997 * index) / SAMPLE_RATE),
  );
  return {
    name,
    mimeType: "audio/wav",
    buffer: Buffer.from(encodeWav({ channels: [samples, samples], sampleRate: SAMPLE_RATE })),
  };
}

// Against the default -14 LUFS, -1 dBTP target.
const ON_TARGET = tone("on target.wav", 0.2);
const TOO_HOT = tone("hot.wav", 0.95);
const BROKEN = { name: "broken.wav", mimeType: "audio/wav", buffer: Buffer.from("not audio at all") };
const batch = (count) => Array.from({ length: count }, (_, index) => tone(`track ${index + 1}.wav`));

async function open(page, query, files = [], size = { width: 1440, height: 900 }) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize(size);
  await page.goto(`/?${query}`);
  await expect(page.locator("#truepeak-main")).toHaveAttribute("data-hydrated", "true");
  if (files.length) {
    await addFiles(page, files);
    await expect(page.getByText(new RegExp(`^(All )?${files.length} files? finished`))).toBeAttached();
  }
}

const addFiles = (page, files) =>
  page.locator('input[type="file"][accept^="audio/"]').setInputFiles(files);
const row = (page, name) => page.locator(`[data-queue-nav="true"][aria-label="Inspect ${name}"]`);
const rows = (page) => page.locator('[data-queue-nav="true"]');
const details = (page) => page.getByRole("dialog", { name: "File details" });
// Confirmations never expire, so one cannot leave in time to hide a bug.
const keepConfirmations = (page) => page.addInitScript(() => {
  const setTimeoutBefore = window.setTimeout.bind(window);
  window.setTimeout = (callback, delay, ...args) =>
    setTimeoutBefore(callback, delay > 5000 ? 2 ** 30 : delay, ...args);
});
const topOf = (locator) => locator.evaluate((element) => element.getBoundingClientRect().top);

test("Simple view opens a file in the details drawer, and closing it returns to the row", async ({ page }) => {
  await open(page, "ui=simple", batch(3));
  const target = row(page, "track 2.wav");

  await target.click();
  await expect(details(page)).toBeVisible();
  await expect(details(page).getByRole("heading", { name: "track 2.wav" })).toBeVisible();
  await expect(page).toHaveURL(/drawer=inspector/);
  await page.keyboard.press("Escape");
  await expect(details(page)).toHaveCount(0);
  await expect(target).toBeFocused();
  await expect(page).not.toHaveURL(/drawer=/);
  // The drawer is the only place for details in this view.
  await expect(page.getByRole("tablist", { name: "File detail sections" })).toHaveCount(0);

  await target.press("Enter");
  await expect(details(page)).toBeVisible();
  await page.goBack();
  await expect(details(page)).toHaveCount(0);
  await expect(target).toBeFocused();

  await target.press("Enter");
  await expect(details(page)).toBeVisible();
  await page.reload();
  await expect(details(page).getByRole("heading", { name: "track 2.wav" })).toBeVisible();
});

test("the toolbar keeps its height while a batch starts, runs and ends", async ({ page }) => {
  await open(page, "ui=advanced", [tone("first.wav")]);
  for (const width of [320, 640, 768, 1024, 1280, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    // Every height the header has had by the end of a frame, with and without
    // the batch's progress bar.
    await page.evaluate(() => {
      const seen = { idle: new Set(), running: new Set() };
      const header = document.querySelector("header");
      const read = () => {
        const isRunning = header.querySelector('[role="progressbar"][aria-label="Batch progress"]') != null;
        seen[isRunning ? "running" : "idle"].add(header.offsetHeight);
        window.__heightFrame = requestAnimationFrame(read);
      };
      window.__heights = seen;
      read();
    });
    await addFiles(page, Array.from({ length: 12 }, (_, index) => tone(`${width} ${index + 1}.wav`)));
    await expect.poll(() => page.evaluate(() => window.__heights.running.size)).toBeGreaterThan(0);
    await expect(page.getByRole("progressbar", { name: "Batch progress" })).toHaveCount(0);
    const { idle, running } = await page.evaluate(() => {
      cancelAnimationFrame(window.__heightFrame);
      return { idle: [...window.__heights.idle], running: [...window.__heights.running] };
    });
    expect(idle, `at ${width} px`).toHaveLength(1);
    expect(running, `at ${width} px`).toEqual(idle);
  }
});

test("Advanced view keeps its inline details panel", async ({ page }) => {
  await open(page, "ui=advanced", batch(3));
  await row(page, "track 2.wav").click();
  await expect(page.locator("#selected-file-details-heading")).toBeFocused();
  await expect(details(page)).toHaveCount(0);
  await expect(page).not.toHaveURL(/drawer=/);
});

test("opening a file from Compare or Insights brings its details into view", async ({ page }) => {
  await open(page, "ui=advanced", batch(12));
  // A search that hides the file: opening it brings the rows back first.
  await page.getByRole("searchbox").fill("track 1.wav");
  await expect(rows(page)).toHaveCount(1);
  const heading = page.locator("#selected-file-details-heading");

  await page.getByRole("tab", { name: /^Compare/ }).click();
  await page.getByRole("button", { name: "Inspect track 7.wav" }).click();
  await expect(rows(page)).toHaveCount(12);
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport();
  await expect(page.locator("#selected-file-details")).toContainText("track 7.wav");

  await page.getByRole("tab", { name: /^Insights/ }).click();
  await page.getByRole("button", { name: /^Inspect hottest peak/ }).click();
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport();
});

test("buttons that switch views move focus to the tab they open", async ({ page }) => {
  await open(page, "ui=advanced&screen=session&tab=compare");
  await page.getByRole("button", { name: "Go to files" }).click();
  await expect(page.getByRole("tab", { name: /^Files/ })).toBeFocused();

  await addFiles(page, batch(2));
  await expect(page.getByText(/^All 2 files finished/)).toBeAttached();
  await page.getByRole("tab", { name: /^Insights/ }).click();
  await page.getByRole("button", { name: "Open compare" }).click();
  await expect(page.getByRole("tab", { name: /^Compare/ })).toBeFocused();
});

test("closing a file opened from Insights on a phone lands on its row", async ({ page }) => {
  await open(page, "ui=advanced", batch(3), { width: 390, height: 844 });
  await page.getByRole("tab", { name: /^Insights/ }).click();
  await page.getByRole("button", { name: /^Inspect hottest peak/ }).click();
  await expect(details(page)).toBeVisible();
  const name = await details(page).getByRole("heading", { name: /^track/ }).innerText();
  await page.keyboard.press("Escape");
  await expect(details(page)).toHaveCount(0);
  await expect(row(page, name)).toBeFocused();
  await expect(row(page, name)).toBeInViewport();
});

test("notices show below the toolbar while scrolled and leave the list where it is", async ({ page }) => {
  await open(page, "ui=simple", batch(20));
  const search = page.getByRole("searchbox");
  const removed = page.getByText("File removed from this session.");

  // A confirmation at the top of the page takes no room.
  const searchTop = await topOf(search);
  await page.getByRole("button", { name: "Remove track 1.wav" }).click();
  await page.getByRole("button", { name: "Remove file" }).click();
  await expect(removed).toBeVisible();
  expect(await topOf(search)).toBe(searchTop);

  const target = row(page, "track 15.wav");
  await target.evaluate((element) => element.scrollIntoView({ block: "center" }));
  const targetTop = await topOf(target);
  await addFiles(page, [{ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") }]);
  const dismiss = page.getByRole("button", { name: "Dismiss" });
  await expect(dismiss).toBeInViewport({ ratio: 1 });
  expect(await topOf(target)).toBeCloseTo(targetTop, 0);
  const toolbarBottom = await page.locator("header").evaluate((element) => element.getBoundingClientRect().bottom);
  expect(await topOf(dismiss)).toBeGreaterThanOrEqual(toolbarBottom);
});

test("a drop with an unreadable file keeps saying so after the rest has finished", async ({ page }) => {
  await open(page, "ui=simple");
  await page.evaluate((base64) => {
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    const fileEntry = (name, file) => ({ isFile: true, isDirectory: false, name, file });
    const pages = [
      [
        fileEntry("good.wav", (resolve) => resolve(new File([bytes], "good.wav", { type: "audio/wav" }))),
        fileEntry("locked.wav", (resolve, reject) => reject(new DOMException("NotReadableError"))),
      ],
      [],
    ];
    const album = {
      isFile: false,
      isDirectory: true,
      name: "album",
      createReader: () => ({ readEntries: (resolve) => resolve(pages.shift()) }),
    };
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", {
      value: { types: ["Files"], files: [], items: [{ kind: "file", webkitGetAsEntry: () => album }] },
    });
    document.querySelector("#truepeak-main").dispatchEvent(event);
  }, ON_TARGET.buffer.toString("base64"));

  await expect(page.getByText(/^(All )?1 files? finished/)).toBeAttached();
  // The visible box of a lasting notice; a passing confirmation is not hidden.
  await expect(page.locator('span[aria-hidden="true"]', { hasText: "couldn't be read" })).toBeVisible();
});

test("the newest confirmation replaces an older one", async ({ page }) => {
  await keepConfirmations(page);
  await open(page, "ui=simple", batch(2));
  await page.getByRole("button", { name: "Remove track 1.wav" }).click();
  await page.getByRole("button", { name: "Remove file" }).click();
  const removed = page.getByText("File removed from this session.");
  await expect(removed).toBeVisible();
  await addFiles(page, batch(2).slice(0, 1));
  await expect(page.getByText("Added 1 file.")).toBeVisible();
  await expect(removed).toHaveCount(0);
});

test("a confirmation does not stay over a control that Tab reaches", async ({ page }) => {
  await keepConfirmations(page);
  await open(page, "ui=advanced", batch(5), { width: 390, height: 844 });
  // A confirmation wide enough to cover the whole of the control below.
  await page.getByRole("button", { name: "Remove track 1.wav" }).click();
  await page.getByRole("button", { name: "Remove file" }).click();
  const confirmation = page.getByText("File removed from this session.");
  await expect(confirmation).toBeVisible();
  await expect(page.getByRole("button", { name: "Complete (4)" })).toBeVisible();
  const covered = () => page.getByRole("button", { name: "Active (0)" }).evaluate((control) => {
    const box = document.querySelector(".tp-notice-in").getBoundingClientRect();
    const target = control.getBoundingClientRect();
    const width = Math.min(box.right, target.right) - Math.max(box.left, target.left);
    const height = Math.min(box.bottom, target.bottom) - Math.max(box.top, target.top);
    return (Math.max(0, width) * Math.max(0, height)) / (target.width * target.height);
  });

  // Scroll the control under the confirmation, then step back onto it.
  await page.getByRole("button", { name: "Complete (4)" }).focus();
  await page.getByRole("button", { name: "Active (0)" }).evaluate((control) => {
    const topOf = (element) => element.getBoundingClientRect().top;
    window.scrollBy(0, topOf(control) - 200);
    window.scrollBy(0, topOf(control) - topOf(document.querySelector(".tp-notice-in")) - 4);
  });
  expect(await covered()).toBe(1);
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByRole("button", { name: "Active (0)" })).toBeFocused();
  await expect(confirmation).toBeVisible();
  await expect.poll(covered).toBeLessThan(0.5);
});

test("a click or Escape closes a confirmation, after anything open in front of it", async ({ page }) => {
  await keepConfirmations(page);
  await open(page, "ui=simple", batch(1));
  const confirmation = page.getByText("Added 1 file.");
  await expect(confirmation).toBeVisible();

  const menu = page.getByRole("menu");
  await page.getByRole("button", { name: "More session actions" }).click();
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await page.getByRole("button", { name: "Remove track 1.wav" }).click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await row(page, "track 1.wav").click();
  await expect(details(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(details(page)).toHaveCount(0);
  await expect(confirmation).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(confirmation).toHaveCount(0);
  await addFiles(page, [tone("extra.wav")]);
  await confirmation.click();
  await expect(confirmation).toHaveCount(0);
});

test("a failed save and a skipped file leave half of a small window to the results", async ({ page }) => {
  await keepConfirmations(page);
  await open(page, "ui=advanced", batch(3), { width: 320, height: 568 });
  await row(page, "track 3.wav").evaluate((element) => element.scrollIntoView({ block: "center" }));
  await page.evaluate(() => {
    IDBDatabase.prototype.transaction = () => {
      throw new DOMException("No space left", "QuotaExceededError");
    };
  });
  await addFiles(page, [
    tone("extra.wav"),
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") },
  ]);
  await expect(page.getByRole("alert").filter({ hasText: "recovery copy" })).toBeAttached();
  // The warning is above the window, so a confirmation points to it.
  const pointer = page.getByText("There's a warning at the top of the page.");
  await expect(pointer).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "Dismiss" })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(pointer).toHaveCount(0);

  const lowest = await page.locator("header, .tp-notice-in").evaluateAll((elements) =>
    Math.max(...elements.map((element) => element.getBoundingClientRect().bottom)),
  );
  expect(568 - lowest).toBeGreaterThanOrEqual(284);
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(page.locator('span[aria-hidden="true"]', { hasText: "recovery copy" })).toBeInViewport();
});

test("the file list filters by verdict, and search and filter results are announced", async ({ page }) => {
  await open(page, "ui=simple", [ON_TARGET, TOO_HOT, BROKEN]);
  const filters = page.getByRole("group", { name: "Filter files" });
  const search = page.getByRole("searchbox");
  const announcement = (text) => page.getByRole("status").filter({ hasText: text });

  await filters.getByRole("button", { name: "Needs attention (1)" }).click();
  await expect(rows(page)).toHaveCount(1);
  await expect(row(page, "hot.wav")).toBeVisible();
  await expect(page).toHaveURL(/filter=attention/);
  await expect(announcement("1 of 3 files shown.")).toBeAttached();

  await filters.getByRole("button", { name: "Failed or canceled (1)" }).click();
  await expect(row(page, "broken.wav")).toBeVisible();
  await expect(page.getByText(/^This WAV file is damaged or isn't really a WAV\./).first()).toBeAttached();
  await filters.getByRole("button", { name: "All (3)" }).click();
  await expect(announcement("3 of 3 files shown.")).toBeAttached();

  await expect(search).toHaveAttribute("placeholder", /verdict/);
  await search.fill("too hot");
  await expect(rows(page)).toHaveCount(1);
  await expect(row(page, "hot.wav")).toBeVisible();
  await expect(announcement("1 of 3 files shown.")).toBeAttached();
  await search.fill("nothing like this");
  await expect(announcement("No files match.")).toBeAttached();
});

test("the search text survives a reload and never leaves the browser", async ({ page }) => {
  await open(page, "ui=advanced", batch(2));
  const search = page.getByRole("searchbox");
  const requests = [];
  page.on("request", (request) => requests.push([request.url(), JSON.stringify(request.headers()), request.postData()].join(" ")));

  await search.fill("track 2");
  await expect(rows(page)).toHaveCount(1);
  await page.waitForFunction(() => JSON.stringify(window.history.state).includes("track 2"));
  await page.reload();
  await expect(search).toHaveValue("track 2");
  await expect(row(page, "track 2.wav")).toBeVisible();
  await expect(rows(page)).toHaveCount(1);
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.filter((request) => /track(\+|%20| )2/.test(request))).toEqual([]);

  // Opening a file adds a history entry. Back returns to the search as it was then.
  await row(page, "track 2.wav").click();
  await search.fill("");
  await expect(rows(page)).toHaveCount(2);
  await page.waitForFunction(() => !JSON.stringify(window.history.state).includes("track 2"));
  await page.goBack();
  await expect(search).toHaveValue("track 2");
  await page.goForward();
  await expect(search).toHaveValue("");

  // A link from an older version works, and its address is cleaned.
  await page.goto("/?ui=advanced&screen=session&search=track+1");
  await expect(search).toHaveValue("track 1");
  await expect(page).not.toHaveURL(/search=/);
});

test("an old filter link still works, and Measure only keeps the attention filter", async ({ page }) => {
  await open(page, "ui=simple&screen=session&filter=issues", [ON_TARGET, BROKEN]);
  await expect(page.getByRole("button", { name: "Failed or canceled (1)" })).toHaveAttribute("aria-pressed", "true");
  await expect(rows(page)).toHaveCount(1);
  await expect(row(page, "broken.wav")).toBeVisible();

  await open(page, "ui=simple&screen=session&analysis=measure-only&filter=attention");
  await expect(page.getByRole("button", { name: /^Needs attention/ })).toHaveAttribute("aria-pressed", "true");
});

test("destructive dialogs name the file, count the files and say what is deleted", async ({ page }) => {
  await open(page, "ui=simple", [ON_TARGET, TOO_HOT, BROKEN]);
  const dialog = page.getByRole("alertdialog");
  const fromMenu = async (item) => {
    await page.getByRole("button", { name: "More session actions" }).click();
    await page.getByRole("menuitem", { name: item }).click();
  };
  const expectDialog = async (title, body) => {
    await expect(dialog.getByRole("heading")).toHaveText(title);
    await expect(dialog).toHaveAccessibleDescription(body);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
  };

  await page.getByRole("button", { name: "Remove hot.wav" }).click();
  await expectDialog("Remove hot.wav?", "Its result is deleted. To measure it again, you'll need to add the file again.");
  await page.getByRole("button", { name: "Remove broken.wav" }).click();
  await expectDialog("Remove broken.wav?", "It has no result. To measure it later, you'll need to add the file again.");
  await fromMenu("Clear finished");
  await expectDialog("Clear 3 finished files?", "Their results are deleted. This can't be undone.");
  await fromMenu("Clear session");
  await expectDialog(
    "Clear all 3 files?",
    "Their results and the recovery copy in this browser are deleted. This can't be undone. Export the session first if you want to keep them.",
  );
});

test("clearing saved history from Home keeps focus in the history section", async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem("truepeak-history-enabled", "true"));
  await open(page, "ui=simple", [ON_TARGET]);
  const dialog = page.getByRole("alertdialog");
  await page.getByRole("button", { name: "More session actions" }).click();
  await page.getByRole("menuitem", { name: "Clear session" }).click();
  await expect(dialog).toHaveAccessibleDescription(/Saved history is kept\.$/);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Home", exact: true }).click();
  for (const index of [0, 1]) {
    const clear = page.getByRole("button", { name: "Clear saved history" }).nth(index);
    await expect(clear).toBeEnabled();
    const heading = await clear.evaluate((element) => {
      let node = element.parentElement;
      while (!node.querySelector("h2")) node = node.parentElement;
      return node.querySelector("h2").textContent;
    });
    await clear.click();
    await expect(dialog).toHaveAccessibleDescription(/This can't be undone\./);
    await dialog.getByRole("button", { name: "Clear saved history" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator("h2:focus")).toHaveText(heading);
    if (index === 0) {
      await page.getByRole("button", { name: /^Resume session \(/ }).click();
      await addFiles(page, [TOO_HOT]);
      await expect(page.getByText("1 file finished.").or(page.getByText("All 1 file finished"))).toBeAttached();
      await page.getByRole("button", { name: "Home", exact: true }).click();
    }
  }
});

test("closing the preset drawer with an unapplied edit names the target that stays", async ({ page }) => {
  await open(page, "ui=simple&screen=session");
  const drawer = page.getByRole("dialog", { name: "Presets" });
  const dialog = page.getByRole("alertdialog");
  const openPresets = () => page.getByRole("button", { name: "Presets" }).click();
  const closeAndExpect = async (body) => {
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveAccessibleDescription(body);
    await dialog.getByRole("button", { name: "Discard changes" }).click();
    await expect(drawer).toHaveCount(0);
  };

  await openPresets();
  await drawer.getByRole("spinbutton", { name: /tolerance/i }).fill("0.4");
  await closeAndExpect("Your tolerance change hasn't been applied. Streaming standard keeps ±1 LU.");

  await openPresets();
  await drawer.getByRole("radio", { name: /^Custom target/ }).check();
  await drawer.getByRole("spinbutton", { name: /^Loudness target/ }).fill("-9");
  await closeAndExpect("Your custom target hasn't been applied. Streaming standard stays active.");

  await openPresets();
  await drawer.getByRole("radio", { name: /^Custom target/ }).check();
  await drawer.getByRole("spinbutton", { name: /^Loudness target/ }).fill("-9");
  await drawer.getByRole("button", { name: /^Apply/ }).click();
  await drawer.getByRole("spinbutton", { name: /^Loudness target/ }).fill("-10");
  await closeAndExpect("Your custom target hasn't been applied. Your previous custom target stays active.");
});
