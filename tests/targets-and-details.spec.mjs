import { expect, test } from "@playwright/test";
import { encodeWav } from "../scripts/dsp/lib/fixtures.mjs";

// Choosing a target, and what File details and the timeline say about it.

const SAMPLE_RATE = 48_000;

/** A stereo tone. `level` gives the amplitude at a time in seconds. */
function wav(name, seconds, level, sampleRate = SAMPLE_RATE) {
  const samples = Float64Array.from({ length: Math.round(sampleRate * seconds) }, (_, index) =>
    level(index / sampleRate) * Math.sin((2 * Math.PI * 997 * index) / sampleRate),
  );
  return {
    name,
    mimeType: "audio/wav",
    buffer: Buffer.from(encodeWav({ channels: [samples, samples], sampleRate })),
  };
}

// About -14 LUFS. In the 30 s file one 50 ms burst near 12.35 s sets the true
// peak, over the -1 dBTP limit. The data table shows every second sample of a
// file this long, so a row that is a single sample can miss it.
const steady = wav("steady.wav", 4, () => 0.2);
const burst = wav("burst.wav", 30, (t) => (t > 12.32 && t < 12.37 ? 0.98 : 0.2));

// The same programme with digital silence at both ends, and one 50 ms burst
// 1.35 dB over the limit.
const silentEnds = wav("silent ends.wav", 24, (t) =>
  t < 3 || t > 20 ? 0 : t > 12.32 && t < 12.37 ? 1.041 : 0.2,
);
// Ten minutes at a low sample rate, where one pixel holds about five readings.
const long = wav("long.wav", 600, (t) => (t > 400.02 && t < 400.06 ? 1.041 : 0.2), 8000);

async function openHome(page, query = "") {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(`/${query}`);
  await expect(page.locator("#truepeak-main")).toHaveAttribute("data-hydrated", "true");
}

async function analyze(page, files) {
  await page.locator('input[type="file"][accept^="audio/"]').setInputFiles(files);
  await expect(page.getByText(new RegExp(`^All ${files.length} files? finished`))).toBeAttached();
}

const presetDrawer = (page) => page.getByRole("dialog", { name: "Presets" });
const announced = (page, text) => page.getByRole("status").filter({ hasText: text });

// The file name and the row's Inspect button share this name.
const inspect = (page, name) => page.getByRole("button", { name: `Inspect ${name}` }).first().click();

async function openTimeline(page, name) {
  await inspect(page, name);
  await page.getByRole("tab", { name: "Timeline" }).click();
  await expect(page.locator(".uplot canvas")).toHaveCount(2);
}

test("choosing a preset says what is active now and how many results it updated", async ({ page }) => {
  await openHome(page, "?ui=advanced");
  await analyze(page, [steady, burst]);
  await page.getByRole("button", { name: /^Presets/ }).click();
  const drawer = presetDrawer(page);
  await expect(drawer).toContainText("Choosing a preset applies it right away.");

  await drawer.getByRole("radio", { name: /Broadcast EBU R128/ }).click();
  await expect(announced(page, "Now using Broadcast EBU R128. 2 results updated.")).toBeAttached();
  await expect(drawer.getByText("Now using Broadcast EBU R128. 2 results updated.")).toBeVisible();
});

test("arrowing through presets announces only the one it stops on", async ({ page }) => {
  await openHome(page, "?ui=advanced&drawer=presets");
  const drawer = presetDrawer(page);
  await page.evaluate(() => {
    window.__announced = [];
    new MutationObserver(() => {
      for (const region of document.querySelectorAll('[role="status"]')) {
        const text = region.textContent;
        if (text?.startsWith("Now using") && window.__announced.at(-1) !== text) {
          window.__announced.push(text);
        }
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  await expect(drawer.getByRole("radio").nth(2)).toBeVisible();
  // In one task, so no pause between the steps can count as settling.
  await drawer.getByRole("radio").evaluateAll((radios) => {
    for (const radio of radios.slice(0, 3)) {
      radio.click();
    }
  });
  const last = await drawer.getByRole("radio").nth(2).evaluate((radio) =>
    radio.closest("label").querySelector(".font-semibold").textContent);
  await expect(announced(page, `Now using ${last}.`)).toBeAttached();
  expect(await page.evaluate(() => window.__announced)).toEqual([`Now using ${last}.`]);
});

test("Custom gets its own tolerance back after a look at a published preset", async ({ page }) => {
  await openHome(page, "?drawer=presets");
  const drawer = presetDrawer(page);
  const tolerance = drawer.getByRole("spinbutton", { name: "Target tolerance LU" });
  await drawer.getByRole("radio", { name: /Custom target/ }).click();
  await tolerance.fill("0.3");
  const apply = drawer.getByRole("button", { name: /^Apply/ });
  await apply.click();
  await expect(apply).toHaveAttribute("aria-disabled", "true");

  await drawer.getByRole("radio", { name: /Broadcast EBU R128/ }).click();
  await expect(tolerance).toHaveValue("0.5");
  // Kept across a reload too, while another preset is the active one.
  await page.reload();
  await drawer.getByRole("radio", { name: /Custom target/ }).click();
  await expect(tolerance).toHaveValue("0.3");
});

for (const [name, viewport] of [["desktop", { width: 1280, height: 600 }], ["phone", { width: 390, height: 844 }]]) {
  test(`the preset drawer opens on the active preset on a ${name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openHome(page);
    await page.getByRole("button", { name: "Presets" }).click();
    const active = presetDrawer(page).locator("label", { has: page.getByRole("radio", { checked: true }) });
    await expect(active).toContainText("Streaming standard");
    await expect(active).toBeInViewport({ ratio: 1 });
  });
}

test("File details says what to do and marks a true peak over the limit", async ({ page }) => {
  await openHome(page, "?ui=advanced");
  await analyze(page, [steady, burst]);
  await inspect(page, "burst.wav");
  const details = page.locator("[data-inspector-panel]");
  await expect(details.locator("[data-next-step]")).toContainText("true peak is over the -1 dBTP limit");
  await expect(details.getByText("Over the -1 dBTP limit").first()).toBeVisible();

  await inspect(page, "steady.wav");
  await expect(details.locator("[data-next-step]")).toHaveText(/^No change needed\./);
  await expect(details.getByText("Over the -1 dBTP limit")).toHaveCount(0);
});

test("the timeline draws the target and the limit, and follows a new target", async ({ page }) => {
  await openHome(page, "?ui=advanced");
  await analyze(page, [steady, burst]);
  await openTimeline(page, "burst.wav");
  const lines = page.locator(".tp-chart-reference");
  await expect(lines).toHaveCount(2);
  await expect(lines.nth(0)).toBeVisible();
  await expect(lines.nth(1)).toBeVisible();
  await expect(page.locator("[data-chart-reference]")).toHaveText(["Target -14 LUFS", "True peak limit -1 dBTP"]);

  await page.getByRole("button", { name: /^Presets/ }).click();
  await presetDrawer(page).getByRole("radio", { name: /Spotify Loud/ }).click();
  await expect(page.locator("[data-chart-reference]")).toHaveText(["Target -11 LUFS", "True peak limit -2 dBTP"]);
});

test("Measure only draws no target on the timeline", async ({ page }) => {
  await openHome(page, "?ui=advanced&analysis=measure-only");
  await analyze(page, [steady, burst]);
  await openTimeline(page, "burst.wav");
  await expect(page.getByRole("img", { name: /True peak chart/ })).toBeVisible();
  await expect(page.locator(".tp-chart-reference, [data-chart-reference]")).toHaveCount(0);
  await expect(page.locator("[data-next-step]")).toHaveCount(0);
});

test("a zoomed timeline moves by button and by keyboard", async ({ page }) => {
  await openHome(page, "?ui=advanced");
  await analyze(page, [steady, burst]);
  await openTimeline(page, "burst.wav");
  const earlier = page.getByRole("button", { name: "Earlier" });
  const later = page.getByRole("button", { name: "Later" });
  const view = announced(page, /^Showing /);
  await expect(earlier).toHaveAttribute("aria-disabled", "true");
  await expect(later).toHaveAttribute("aria-disabled", "true");
  // The readings under each chart are for a moment inside the view. No pointer
  // has been near the chart, so they start on the burst.
  const times = page.locator("[data-timeline-readout] dd:first-of-type").filter({ hasText: /^\d+:\d\d\.\d$/ });
  await expect(times).toHaveText([/^0:12\.[4-8]$/, "0:12.4"]);
  const expectTimesWithin = (from, to) => expect.poll(async () => {
    const seconds = (await times.allTextContents()).map((text) => Number(text.split(":")[1]));
    return seconds.length === 2 && seconds.every((value) => value >= from && value <= to);
  }).toBe(true);

  // 18 s of 30, then 10.8 s, around the middle.
  await page.getByRole("button", { name: "Zoom in" }).click();
  await page.getByRole("button", { name: "Zoom in" }).click();
  await expect(view).toHaveText("Showing 0:10 to 0:20.");
  await expectTimesWithin(10, 20);
  await later.click();
  await expect(view).toHaveText("Showing 0:15 to 0:26.");
  await expectTimesWithin(15, 26);
  // By key: a click does not focus a button in Safari.
  await later.press("Enter");
  await expect(later).toHaveAttribute("aria-disabled", "true");
  await expect(later).toBeFocused();

  await page.getByRole("group", { name: "Timeline charts" }).focus();
  await page.keyboard.press("Home");
  await expect(view).toHaveText("Showing 0:00 to 0:11.");
  await expectTimesWithin(0, 11);
  await page.keyboard.press("ArrowRight");
  await expect(view).toHaveText("Showing 0:05 to 0:16.");
  // Read from the page, not spoken: only the view is announced.
  await expect(announced(page, /^(Loudness|True peak) at /)).toHaveCount(0);
  await page.keyboard.press("ArrowLeft");
  await expect(earlier).toHaveAttribute("aria-disabled", "true");
});

test("silence at the ends leaves a peak over the limit visible", async ({ page }) => {
  await openHome(page, "?ui=advanced");
  await analyze(page, [steady, silentEnds]);
  await openTimeline(page, "silent ends.wav");
  // From the drawing itself: the topmost pixel in the line's color, half the 2 px
  // line below it, against the middle of the limit line.
  const height = () => page.locator(".uplot").nth(1).evaluate((plot) => {
    const color = getComputedStyle(document.documentElement).getPropertyValue("--chart-truepeak").trim();
    const wanted = [1, 3, 5].map((start) => Number.parseInt(color.slice(start, start + 2), 16));
    const canvas = plot.querySelector("canvas");
    const scale = canvas.height / canvas.getBoundingClientRect().height;
    const { data, width } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
    const top = data.findIndex((_, index) => index % 4 === 0 && data[index + 3] > 200 &&
      wanted.every((channel, offset) => Math.abs(data[index + offset] - channel) < 24));
    const line = plot.querySelector(".tp-chart-reference").getBoundingClientRect();
    return line.top + line.height / 2 - canvas.getBoundingClientRect().top - (Math.floor(top / 4 / width) / scale + 1);
  });
  await expect.poll(height).toBeGreaterThanOrEqual(3);
});

test("the readouts give the highest reading under the pointer on a long file", async ({ page }) => {
  await openHome(page, "?ui=advanced");
  await analyze(page, [steady, long]);
  await openTimeline(page, "long.wav");
  for (const [index, kind, value] of [[0, "loudness", "Momentary"], [1, "peak", "True peak"]]) {
    const readout = page.locator(`[data-timeline-readout="${kind}"]`);
    const highest = await readout.innerText();
    const plot = page.locator(".uplot .u-over").nth(index);
    await plot.scrollIntoViewIfNeeded();
    const box = await plot.boundingBox();
    const left = box.x + ((400.1 - 0.1) / (600 - 0.1)) * box.width;
    await page.mouse.move(box.x + 20, box.y + 40);
    await expect(readout).not.toHaveText(highest, { useInnerText: true });
    // The two whole pixels around the burst. It is in one or two of the five
    // readings each holds, so a readout that takes a single one misses it.
    for (const x of [Math.floor(left), Math.ceil(left)]) {
      await page.mouse.move(x, box.y + 40);
      await expect(readout, `${value} at pixel ${x}`).toHaveText(highest, { useInnerText: true });
    }
  }
  await expect(page.locator('[data-timeline-readout="peak"]')).toContainText(/6:40\.1.*Over limit/s);
});

test("the timeline opens on the highest true peak and says when it is", async ({ page }) => {
  await openHome(page, "?ui=advanced");
  await analyze(page, [steady, burst]);
  await openTimeline(page, "burst.wav");
  const headline = await page.locator("[data-inspector-panel]")
    .getByText("True peak", { exact: true }).first().locator("..").getByText(/dBTP$/).first().textContent();
  const readout = page.locator('[data-timeline-readout="peak"]');
  await expect(readout.locator("dd").nth(0)).toHaveText("0:12.4");
  await expect(readout.locator("dd").nth(1)).toHaveText(headline);
});

for (const [mode, marked] of [["targeted", 1], ["measure-only", 0]]) {
  test(`the summary strip ${marked ? "marks" : "does not mark"} the hottest peak over the limit in ${mode} mode`, async ({ page }) => {
    await openHome(page, `?ui=advanced&analysis=${mode}`);
    await analyze(page, [steady, burst]);
    const tile = page.getByText("Hottest peak", { exact: true }).first().locator("..");
    await expect(tile).toContainText(/-0\.\d\d dBTP/);
    await expect(tile.getByText("Over limit")).toHaveCount(marked);
  });
}

test("the highest true peak in the data table is the file's true peak", async ({ page }) => {
  await openHome(page, "?ui=advanced");
  await analyze(page, [steady, burst]);
  await openTimeline(page, "burst.wav");
  await page.getByText("View timeline data table").click();
  const headline = await page.locator("[data-inspector-panel]")
    .getByText("True peak", { exact: true }).first().locator("..").getByText(/dBTP$/).first().textContent();
  const peaks = await page.locator("[data-inspector-panel] tbody tr td:last-child").allTextContents();
  expect(peaks.length).toBeLessThan(300);
  expect(Math.max(...peaks.map(Number.parseFloat))).toBe(Number.parseFloat(headline));
});

test("a file too short for any loudness value says so instead of drawing an empty chart", async ({ page }) => {
  await openHome(page, "?ui=advanced");
  await analyze(page, [steady, wav("blip.wav", 0.2, () => 0.2)]);
  await openTimeline(page, "blip.wav");
  await expect(page.getByText("No timeline data for this file.")).toBeVisible();
  await expect(page.locator(".uplot").first()).toBeHidden();
});

for (const { width, height, hasTouch } of [
  { width: 1366, height: 768, hasTouch: false },
  { width: 390, height: 844, hasTouch: true },
]) {
  test.describe(`home at ${width}x${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch });

    test("the file button is in view without scrolling", async ({ page }) => {
      await openHome(page);
      await expect(page.getByRole("button", { name: "Select audio files" })).toBeInViewport({ ratio: 1 });
      await expect(page.getByText(/^Drop files/)).toBeVisible({ visible: !hasTouch });
    });
  });
}
