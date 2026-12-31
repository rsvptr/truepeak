// Work and stored results survive the things that go wrong around them: code
// that fails to load, other tabs, a tab that closes, a click a moment too late.
import { expect, test } from "@playwright/test";

/** A mono 16-bit WAV holding a sine tone, as a file-picker payload. */
function toneFile(name, seconds = 2) {
  const sampleRate = 48_000;
  const frames = sampleRate * seconds;
  const buffer = Buffer.alloc(44 + frames * 2);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + frames * 2, 4);
  buffer.write("WAVEfmt ", 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(frames * 2, 40);
  for (let index = 0; index < frames; index += 1) {
    buffer.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 997 * index) / sampleRate)), 44 + index * 2);
  }
  return { name, mimeType: "audio/wav", buffer };
}

async function open(page, url = "/?ui=advanced") {
  // Playwright sometimes misses that a page has arrived in Firefox, and would wait
  // for it until the test times out, although the page has loaded and works. A
  // second visit is always seen.
  const visit = (options) => page.goto(url, { waitUntil: "commit", ...options });
  await visit({ timeout: 15_000 }).catch(() => visit());
  await expect(page.locator("#truepeak-main")).toHaveAttribute("data-hydrated", "true");
}

async function addFiles(page, files) {
  await page.locator('input[type="file"][accept^="audio/"]').setInputFiles(files);
}

const rows = (page) => page.locator("article").filter({ has: page.locator('[data-queue-nav="true"]') });
const rowsWithStatus = (page, status) =>
  rows(page).filter({ has: page.getByText(status, { exact: true }) });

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

async function analyzeThree(page) {
  await addFiles(page, ["one.wav", "two.wav", "three.wav"].map((name) => toneFile(name)));
  await expect(rowsWithStatus(page, "complete")).toHaveCount(3);
  await expect.poll(() => storedNames(page)).toHaveLength(3);
}

async function clearSession(page) {
  await page.getByRole("button", { name: "More session actions" }).click();
  await page.getByRole("menuitem", { name: "Clear session" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Clear session" }).click();
  await expect(rows(page)).toHaveCount(0);
}

const setConnection = (saveData) => {
  Object.defineProperty(navigator, "connection", {
    configurable: true,
    value: { saveData, effectiveType: "4g", addEventListener() {}, removeEventListener() {} },
  });
};

test("a panel that fails to load stays contained, the batch finishes, and Try again works", async ({ page }) => {
  // Data Saver keeps the panels from being fetched ahead of time.
  await page.addInitScript(setConnection, true);
  const loaded = new Set();
  let offline = false;
  await page.route("**/_next/static/**", (route) => {
    const url = route.request().url();
    if (offline && !loaded.has(url)) {
      return route.fulfill({ status: 404, body: "not found" });
    }
    loaded.add(url);
    return route.continue();
  });
  await open(page);
  await addFiles(page, [toneFile("first.wav"), toneFile("second.wav")]);
  await expect(rowsWithStatus(page, "complete")).toHaveCount(2);

  offline = true;
  await addFiles(page, Array.from({ length: 24 }, (_, index) => toneFile(`batch-${index}.wav`, 8)));
  const failure = page.getByText(/couldn't open\. Your files and any running analysis aren't affected/);

  for (const tab of ["Compare", "Insights"]) {
    await page.getByRole("tab", { name: new RegExp(`^${tab}`) }).click();
    await expect(failure).toBeVisible();
    await expect(page.getByRole("tab", { name: /^Files/ })).toBeVisible();
    offline = false;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.locator(`#workspace-panel-${tab.toLowerCase()} h2`).first()).toBeAttached();
    await expect(failure).toHaveCount(0);
    offline = true;
  }

  // The preset drawer: dismissible, focus goes back, nothing left inert.
  const presets = page.getByRole("button", { name: /^Presets/ }).first();
  await presets.click();
  const dialog = page.getByRole("dialog");
  // The drawer answers Escape from the moment it takes focus.
  const drawerReady = () => expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
  await expect(dialog).toContainText("Presets couldn't open");
  await drawerReady();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(presets).toBeFocused();
  await expect(page.locator("[inert]")).toHaveCount(0);
  offline = false;
  await presets.click();
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByRole("radio").first()).toBeVisible();
  await drawerReady();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  offline = true;

  await page.getByRole("tab", { name: /^Files/ }).click();
  await expect(rowsWithStatus(page, "complete")).toHaveCount(26);

  await page.locator('[data-queue-nav="true"]').first().click();
  // Opening a file scrolls to its details, so the tab moves until then.
  await expect(page.locator("#selected-file-details-heading")).toBeFocused();
  await page.getByRole("tab", { name: "Timeline" }).click();
  await expect(failure).toBeVisible();
  await expect(rows(page)).toHaveCount(26);
  offline = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.locator(".uplot canvas")).toHaveCount(2);
});

test("the on-demand panels are fetched while idle, but not with Data Saver on", async ({ browser }) => {
  const scriptsAfterLoad = async (saveData) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.addInitScript(setConnection, saveData);
    await open(page);
    // Idle callbacks run in order, so once this one has run, a preload the page
    // asked for before it has run too and has put its script tags in the page.
    // Safari has none, and the page waits 2 s instead.
    await page.evaluate(() => new Promise((resolve) => {
      if (typeof requestIdleCallback === "function") {
        requestIdleCallback(resolve);
      } else {
        setTimeout(resolve, 2000);
      }
    }));
    const count = await page.locator('script[src*="/_next/static/"]').count();
    await context.close();
    return count;
  };
  const saving = await scriptsAfterLoad(true);
  const normal = await scriptsAfterLoad(false);
  expect(normal).toBeGreaterThanOrEqual(saving + 4);
});

async function reopenAfterClosing(context) {
  const first = await context.newPage();
  await open(first);
  await analyzeThree(first);
  const second = await context.newPage();
  await first.close();
  await open(second, "/?ui=advanced&screen=session");
  await expect(rows(second)).toHaveCount(3);
  return second;
}

test("files a closed tab left unfinished are reported once", async ({ page }) => {
  await open(page);
  await page.evaluate(() => localStorage.setItem("truepeak-pending-analysis-count-v1", "3"));
  const notice = page.getByText(/^3 files hadn't finished\. Add them again to analyze them\./);
  await page.reload();
  await expect(notice.first()).toBeAttached();
  await page.reload();
  await expect(page.locator("#truepeak-main")).toHaveAttribute("data-hydrated", "true");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("truepeak-pending-analysis-count-v1"))).toBeNull();
  await expect(notice).toHaveCount(0);
});

test("files added again after a reload take the place of their restored rows", async ({ page }) => {
  const names = page.locator('article [data-queue-nav="true"]');
  await open(page, "/?ui=advanced&screen=session");
  await analyzeThree(page);
  await page.reload();
  await expect(rowsWithStatus(page, "Restored")).toHaveCount(3);
  await expect(names).toHaveText(["one.wav", "two.wav", "three.wav"]);

  // two.wav is selected, the reference in Compare, and has focus.
  await page.getByRole("tab", { name: /^Compare/ }).click();
  await page.getByRole("button", { name: "Reference delta" }).click();
  await page.getByLabel("Choose a reference file").selectOption({ label: "two.wav" });
  await page.getByRole("tab", { name: /^Files/ }).click();
  await names.nth(1).click();
  const heading = page.locator("#selected-file-details h2, #selected-file-details h3").filter({ hasText: "two.wav" });
  await expect(heading.first()).toBeVisible();
  await page.getByRole("tab", { name: "Technical" }).click();
  await expect(page.locator("#selected-file-details-heading")).toBeAttached();
  const remove = page.getByRole("button", { name: "Remove two.wav" });
  await remove.focus();
  const before = new URL(page.url()).searchParams;

  await addFiles(page, [
    toneFile("one.wav"), toneFile("two.wav"), toneFile("three.wav"), toneFile("changed.wav", 3),
  ]);
  await expect(page.getByText("3 restored results were replaced by the files you added.")).toBeVisible();
  await expect(names).toHaveText(["changed.wav", "one.wav", "two.wav", "three.wav"]);
  await expect(rowsWithStatus(page, "Restored")).toHaveCount(0);

  await expect(rows(page).nth(2)).toHaveAttribute("data-selected", "true");
  await expect(remove).toBeFocused();
  await expect(heading.first()).toBeVisible();
  await expect(page.getByRole("tab", { name: "Technical" })).toHaveAttribute("aria-selected", "true");
  const after = new URL(page.url()).searchParams;
  expect(after.get("job")).not.toBe(before.get("job"));
  expect(after.get("reference")).toBe(after.get("job"));
  await page.getByRole("tab", { name: /^Compare/ }).click();
  await expect(page.getByLabel("Choose a reference file").locator("option:checked")).toHaveText("two.wav");

  await expect.poll(() => storedNames(page)).toEqual(["changed.wav", "one.wav", "three.wav", "two.wav"]);
  await open(page, "/?ui=advanced&screen=session");
  await expect(names).toHaveText(["changed.wav", "one.wav", "two.wav", "three.wav"]);
});

test("focus stays with an added file that moves to its restored row's place", async ({ page }) => {
  await open(page, "/?ui=advanced&screen=session");
  await analyzeThree(page);
  await page.reload();
  await expect(rowsWithStatus(page, "Restored")).toHaveCount(3);

  // Held back until its row has focus.
  await page.evaluate(() => {
    const post = Worker.prototype.postMessage;
    const held = [];
    window.__release = () => {
      Worker.prototype.postMessage = post;
      held.forEach(([worker, args]) => post.apply(worker, args));
    };
    Worker.prototype.postMessage = function hold(...args) {
      held.push([this, args]);
    };
  });
  await addFiles(page, [toneFile("three.wav")]);
  await expect(rows(page)).toHaveCount(4);
  const added = rows(page).first().locator('[data-queue-nav="true"]');
  await added.focus();
  await page.evaluate(() => window.__release());
  await expect(rows(page)).toHaveCount(3);
  await expect(rows(page).nth(2).locator('[data-queue-nav="true"]')).toBeFocused();
});

test("results another tab owns stay beside the same files added here", async ({ context }) => {
  const first = await context.newPage();
  await open(first);
  await analyzeThree(first);
  const second = await context.newPage();
  await open(second, "/?ui=advanced&screen=session");
  await expect(rowsWithStatus(second, "Restored")).toHaveCount(3);
  await addFiles(second, [toneFile("one.wav")]);
  await expect.poll(() => storedNames(second)).toEqual(["one.wav", "one.wav", "three.wav", "two.wav"]);
  await expect(rows(second)).toHaveCount(4);
});

test("Remove deletes a result that a closed tab left behind", async ({ context }) => {
  const page = await reopenAfterClosing(context);
  await page.getByRole("button", { name: "Remove one.wav" }).first().click();
  await page.getByRole("button", { name: "Remove file" }).click();
  await expect.poll(() => storedNames(page)).toEqual(["three.wav", "two.wav"]);
  await page.reload();
  await expect(rows(page)).toHaveCount(2);
});

test("Clear session deletes what a closed tab left behind", async ({ context }) => {
  const page = await reopenAfterClosing(context);
  await clearSession(page);
  await expect(page.getByText(/^Session cleared\.$/)).toBeVisible();
  expect(await storedNames(page)).toEqual([]);
  await open(page, "/?ui=advanced&screen=session");
  await expect(rows(page)).toHaveCount(0);
});

test("clearing beside an open tab keeps that tab's results and says so", async ({ context }) => {
  const live = await context.newPage();
  await open(live);
  await analyzeThree(live);

  const other = await context.newPage();
  await open(other, "/?ui=advanced&screen=session");
  await expect(rows(other)).toHaveCount(3);
  await other.getByRole("button", { name: "Remove one.wav" }).first().click();
  await other.getByRole("button", { name: "Remove file" }).click();
  await expect(other.getByText(/1 saved result was kept because another TruePeak tab/).last()).toBeVisible();

  await clearSession(other);
  await expect(other.getByText(/Cleared this session\. 3 saved results were kept because another TruePeak tab/).last()).toBeVisible();
  expect(await storedNames(other)).toHaveLength(3);

  await live.reload();
  await expect(rows(live)).toHaveCount(3);
  await clearSession(live);
  await expect.poll(() => storedNames(live)).toEqual([]);
});

for (const queryWorks of [true, false]) {
  test(`a tab idle for ten minutes keeps its results when another tab clears (lock query ${queryWorks ? "answered" : "failing"})`, async ({ context }) => {
    // The clock of every tab here jumps ten minutes, well past the two after which
    // a heartbeat counts as stale.
    await context.clock.install();
    const idle = await context.newPage();
    await idle.addInitScript(() => {
      const nativeOpen = IDBFactory.prototype.open;
      window.__databaseOpens = 0;
      IDBFactory.prototype.open = function (...args) {
        window.__databaseOpens += 1;
        return nativeOpen.apply(this, args);
      };
    });
    await open(idle);
    await analyzeThree(idle);
    const opensBeforeJump = await idle.evaluate(() => window.__databaseOpens);
    await context.clock.fastForward("10:00");
    // A due tick has run by now, and it opens the database before anything else.
    expect(await idle.evaluate(() => window.__databaseOpens)).toBe(opensBeforeJump);

    const other = await context.newPage();
    if (!queryWorks) {
      await other.addInitScript(() => {
        LockManager.prototype.query = () => Promise.reject(new Error("synthetic query failure"));
      });
    }
    await open(other, "/?ui=advanced&screen=session");
    await expect(rows(other)).toHaveCount(3);
    await clearSession(other);
    await expect(other.getByText(/3 saved results were kept because another TruePeak tab/).last()).toBeVisible();

    await idle.reload();
    await expect(rows(idle)).toHaveCount(3);
    expect(await storedNames(idle)).toHaveLength(3);
  });
}

test("a duplicated tab cannot clear the original's results", async ({ context }) => {
  const original = await context.newPage();
  await open(original);
  await analyzeThree(original);

  // An opened window starts with a copy of this tab's sessionStorage, like
  // Duplicate tab.
  const [duplicate] = await Promise.all([
    context.waitForEvent("page"),
    original.evaluate(() => void window.open("/?ui=advanced&screen=session")),
  ]);
  await expect(duplicate.locator("#truepeak-main")).toHaveAttribute("data-hydrated", "true");
  const ownerKey = "truepeak-live-session-owner";
  expect(await duplicate.evaluate((key) => sessionStorage.getItem(key), ownerKey)).toBe(
    await original.evaluate((key) => sessionStorage.getItem(key), ownerKey),
  );
  await expect(rows(duplicate)).toHaveCount(3);
  await clearSession(duplicate);
  await expect(duplicate.getByText(/3 saved results were kept because another TruePeak tab/).last()).toBeVisible();
  expect(await storedNames(original)).toHaveLength(3);
});

test("Cancel clicked as a file finishes leaves the result complete", async ({ page }) => {
  // The queue renders a moment behind the store, so a finished row can still
  // offer Cancel. The analyzer's result is held back until that row is on
  // screen, then released, and Cancel is clicked before the row can be redrawn.
  await page.addInitScript(() => {
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(...args) {
        super(...args);
        this.addEventListener("message", (event) => {
          if (event.data?.type !== "result" || !event.data.jobId || !event.isTrusted) {
            return;
          }
          event.stopImmediatePropagation();
          window.__releaseResult = () =>
            this.dispatchEvent(new MessageEvent("message", { data: event.data }));
        });
      }
    };
  });
  await open(page);
  await addFiles(page, [toneFile("track.wav")]);
  await expect(rows(page).getByRole("button", { name: "Cancel track.wav" })).toBeVisible();
  await page.waitForFunction(() => window.__releaseResult);

  // The pending count is written straight from the store, so dropping it is the
  // moment the file is finished and the row still offers Cancel.
  const canceledLate = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const removeItem = Storage.prototype.removeItem;
        Storage.prototype.removeItem = function (key) {
          removeItem.call(this, key);
          if (!key.startsWith("truepeak-pending-analysis-count")) {
            return;
          }
          Storage.prototype.removeItem = removeItem;
          const cancel = document.querySelector('article button[aria-label="Cancel track.wav"]');
          cancel?.click();
          resolve(cancel !== null);
        };
        window.__releaseResult();
      }),
  );
  expect(canceledLate).toBe(true);
  await expect(rowsWithStatus(page, "complete")).toHaveCount(1);
  await expect(rowsWithStatus(page, "canceled")).toHaveCount(0);
});

test("the page title follows the open tab from the first load", async ({ page }) => {
  for (const [url, title] of [
    ["/?ui=advanced&screen=session", "Files · Review session · TruePeak"],
    ["/?ui=advanced&screen=session&tab=compare", "Compare · Review session · TruePeak"],
    ["/", "TruePeak: check LUFS and true peak in your browser"],
  ]) {
    await open(page, url);
    // The static title used to come back when React took over the title element,
    // a moment after the page was hydrated. React marks the elements it owns.
    await page.waitForFunction(() =>
      Object.keys(document.querySelector("title") ?? {}).some((key) => key.startsWith("__react")),
    );
    await expect(page).toHaveTitle(title);
    await expect(page.locator("title")).toHaveCount(1);
  }
  await open(page, "/?ui=advanced&screen=session");
  await page.getByRole("tab", { name: /^Insights/ }).click();
  await expect(page).toHaveTitle("Insights · Review session · TruePeak");
});
