// What moves and what stays put: rows while a batch runs, overlays closed while
// they are still opening, and the exit of a confirmation. Positions are read on
// every animation frame, so a jump that lasts one frame still counts.
import { expect, test } from "@playwright/test";
import { encodeWav } from "../scripts/dsp/lib/fixtures.mjs";

const SAMPLE_RATE = 48_000;
const LONG_NAME = "mastered for streaming session take with a rather long descriptive file name";

const SAMPLES = Float64Array.from({ length: SAMPLE_RATE * 2 }, (_, index) =>
  0.2 * Math.sin((2 * Math.PI * 997 * index) / SAMPLE_RATE),
);
const BUFFER = Buffer.from(encodeWav({ channels: [SAMPLES], sampleRate: SAMPLE_RATE }));
const tone = (name) => ({ name, mimeType: "audio/wav", buffer: BUFFER });

const addFiles = (page, files) =>
  page.locator('input[type="file"][accept^="audio/"]').setInputFiles(files);

async function open(page, { width, height = 900, reducedMotion = "no-preference", files = [] }) {
  await page.emulateMedia({ reducedMotion });
  await page.setViewportSize({ width, height });
  await page.goto("/?ui=simple");
  await expect(page.locator("#truepeak-main")).toHaveAttribute("data-hydrated", "true");
  if (files.length) {
    await addFiles(page, files);
    await expect(page.getByText(new RegExp(`^(All )?${files.length} files? finished`))).toBeAttached();
  }
}

for (const width of [768, 1440]) {
  test(`a row in view stays put while 30 files finish at ${width}px`, async ({ page }) => {
    await open(page, { width });
    await page.evaluate(() => {
      const tops = [];
      let row = null;
      const running = () => document.querySelectorAll('tbody [role="progressbar"]').length;
      window.batch = new Promise((resolve) => {
        const sample = () => {
          const rows = document.querySelectorAll("tbody tr");
          if (!row && rows.length === 30) {
            row = rows[18];
            row.scrollIntoView({ block: "center" });
            window.runningAtStart = running();
          } else if (row) {
            tops.push(row.getBoundingClientRect().top);
            if (!running()) {
              resolve(Math.max(...tops) - Math.min(...tops));
              return;
            }
          }
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
    });
    await addFiles(page, Array.from({ length: 30 }, (_, index) =>
      tone(`${index % 3 ? "track" : LONG_NAME} ${index + 1}.wav`),
    ));
    expect(await page.evaluate(() => window.batch)).toBeLessThanOrEqual(4);
    expect(await page.evaluate(() => window.runningAtStart)).toBeGreaterThan(15);
  });
}

const OVERLAYS = [
  { name: "the preset drawer", width: 1440, opener: /^Presets/, role: "dialog" },
  { name: "the More sheet on a phone", width: 390, opener: "More session actions", role: "menu" },
  { name: "a confirmation dialog", width: 1440, opener: "Remove track.wav", role: "alertdialog" },
];

for (const reducedMotion of ["no-preference", "reduce"]) {
  for (const { name, width, opener, role } of OVERLAYS) {
    test(`${name} turns back from where it is (motion: ${reducedMotion})`, async ({ page }) => {
      await open(page, { width, reducedMotion, files: [tone("track.wav")] });
      const trigger = page.getByRole("button", { name: opener });
      const panel = page.locator(`[role="${role}"]`);
      // The first opening may load the panel's code, so it is not the one tested.
      await trigger.click();
      await expect(panel.locator(":focus")).toBeAttached();
      await page.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
      await expect(trigger).toBeFocused();

      const path = await trigger.evaluate(async (button, role) => {
        const frame = () => new Promise(requestAnimationFrame);
        const find = () => document.querySelector(`[role="${role}"]`);
        // Answers as soon as the page has changed, ahead of the next frame: a
        // short fade can be over within a few slow ones.
        const until = (isTrue) => new Promise((resolve) => {
          const check = () => {
            if (isTrue()) {
              observer.disconnect();
              resolve();
            }
          };
          const observer = new MutationObserver(check);
          observer.observe(document, { subtree: true, childList: true, attributes: true });
          check();
        });
        // Grows as the panel closes: it moves right or down, or it fades.
        const closedness = (element) => {
          const { left, top } = element.getBoundingClientRect();
          return left + top + (1 - getComputedStyle(element).opacity) * 1000;
        };
        // Holds the running entrance or exit at a point in the middle.
        const holdMidway = async (element) => {
          while (!element.getAnimations().length) await frame();
          for (const animation of element.getAnimations()) {
            animation.pause();
            // Turning back shortens a transition, so no fixed time is safe.
            animation.currentTime = animation.effect.getComputedTiming().duration / 3;
          }
          return closedness(element);
        };
        const record = async (isDone) => {
          const values = [];
          while (find() && !isDone()) {
            values.push(closedness(find()));
            await frame();
          }
          return values;
        };
        const pressEscape = () => document.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );

        button.focus();
        button.click();
        await until(find);
        const panel = find();
        const opening = await holdMidway(panel);
        pressEscape();
        await until(() => panel.inert);
        // Reopened in the middle of the exit, and left open for longer than any
        // exit lasts, so a leftover unmount would show.
        const closing = await holdMidway(panel);
        // Closing also takes back a history entry; an overlay reopened before
        // that is done would be the one it closes.
        while (history.state?.__truepeakOverlay) await frame();
        button.click();
        await until(() => !panel.inert);
        const reopenedAt = performance.now();
        const reopened = await record(() => performance.now() - reopenedAt > 500);
        const samePanel = find() === panel;
        // Closed in the middle of the next entrance, to the end this time.
        pressEscape();
        await until(() => !find());
        button.click();
        await until(find);
        const lastOpening = await holdMidway(find());
        pressEscape();
        await until(() => find().inert);
        const closed = await record(() => false);
        return { opening, closing, reopened, samePanel, lastOpening, closed };
      }, role);

      const rises = (values) => values.every((value, index) => !index || value >= values[index - 1] - 0.5);
      expect(path.closing).toBeGreaterThan(path.opening);
      expect(rises([path.closing, ...path.reopened].reverse()), `reopening: ${path.reopened}`).toBe(true);
      expect(path.samePanel).toBe(true);
      expect(rises([path.lastOpening, ...path.closed]), `closing: ${path.lastOpening}, ${path.closed}`).toBe(true);
      expect(path.closed.at(-1)).toBeGreaterThan(path.lastOpening);

      // Nothing of the layer is left behind.
      await expect(panel).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await expect(page.locator("[inert]")).toHaveCount(0);
      expect(await page.evaluate(() => document.body.style.overflow)).toBe("");
    });
  }
}

for (const reducedMotion of ["no-preference", "reduce"]) {
  test(`a confirmation fades out, and a new one takes over the fade (motion: ${reducedMotion})`, async ({ page }) => {
    await open(page, { width: 1440, reducedMotion, files: [tone("track.wav")] });
    const confirmation = page.getByText("Added 1 file.");
    await expect(confirmation).toBeVisible();

    const result = await page.evaluate(async () => {
      const frame = () => new Promise(requestAnimationFrame);
      const text = [...document.querySelectorAll('[role="status"] span')].find((node) => node.textContent === "Added 1 file.");
      const region = text.closest('[role="status"]');
      const box = region.firstElementChild;
      const opacity = () => Number(getComputedStyle(box).opacity);
      const announced = [];
      new MutationObserver((records) => records.forEach(({ type, target, addedNodes }) => {
        for (const node of type === "characterData" ? [target] : addedNodes) {
          const element = node instanceof Element ? node : node.parentElement;
          if (!element?.closest('[aria-hidden="true"]')) announced.push(node.textContent);
        }
      })).observe(region, { subtree: true, childList: true, characterData: true });
      const pressEscape = () => document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      const exitMidway = async () => {
        pressEscape();
        while (box.isConnected) {
          await frame();
          const [fade] = box.getAnimations();
          if (fade && box.querySelector('span[aria-hidden="true"]')) {
            fade.pause();
            fade.currentTime = fade.effect.getComputedTiming().duration / 5;
            return opacity();
          }
        }
        return 0;
      };
      const record = async (isDone) => {
        const values = [];
        while (box.isConnected && !isDone(values.at(-1))) {
          await frame();
          if (box.isConnected) values.push(opacity());
        }
        return values;
      };
      while (box.getAnimations().length) await frame();

      // The same words again, in the middle of the fade.
      const held = await exitMidway();
      const input = document.querySelector('input[type="file"][accept^="audio/"]');
      const files = new DataTransfer();
      files.items.add(new File(["not audio"], "second.wav", { type: "audio/wav" }));
      input.files = files.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      const takenOver = await record((value) => value === 1);
      const sameBox = box.isConnected;
      const announcedOnTakeover = [...announced];

      pressEscape();
      const fading = await record(() => false);
      return { held, takenOver, sameBox, announcedOnTakeover, fading, announced };
    });

    expect(result.held).toBeGreaterThan(0);
    expect(result.held).toBeLessThan(1);
    expect(Math.min(...result.takenOver)).toBeGreaterThanOrEqual(result.held - 0.01);
    expect(result.sameBox).toBe(true);
    expect(result.announcedOnTakeover).toEqual(["Added 1 file."]);

    // Every frame of the exit is fainter than the last, and it ends unseen.
    expect(result.fading.every((value, index) => !index || value <= result.fading[index - 1])).toBe(true);
    expect(result.fading.some((value) => value > 0 && value < 1)).toBe(true);
    expect(result.fading.at(-1)).toBeLessThan(0.05);
    expect(result.announced).toEqual(["Added 1 file."]);
    await expect(confirmation).toHaveCount(0);
  });
}
