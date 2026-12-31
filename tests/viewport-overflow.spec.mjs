import { expect, test } from "@playwright/test";
import { encodeWav } from "../scripts/dsp/lib/fixtures.mjs";

// Layout bugs a viewport audit fixed: each width below used to push the page
// sideways, cut a value off or draw it outside its own box. File names are
// user data, so one of the loaded files has a long name with nowhere to break.

const SAMPLE_RATE = 48_000;
const LONG_NAME = `mastered_for_streaming_${"x".repeat(90)}.wav`;

function tone(seconds, amplitude) {
  const samples = Float64Array.from({ length: SAMPLE_RATE * seconds }, (_, index) =>
    amplitude * Math.sin((2 * Math.PI * 997 * index) / SAMPLE_RATE),
  );
  return [samples, samples];
}

const files = [
  { name: LONG_NAME, channels: tone(4, 0.05) },
  { name: "tone.wav", channels: tone(4, 0.2) },
  { name: "silence.wav", channels: tone(4, 0) },
].map(({ name, channels }) => ({
  name,
  mimeType: "audio/wav",
  buffer: Buffer.from(encodeWav({ channels, sampleRate: SAMPLE_RATE })),
}));

async function openSession(page, { width, height = 900, query }) {
  await page.addInitScript(() => window.localStorage.setItem("truepeak-history-enabled", "true"));
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width, height });
  await page.goto(`/?${query}`);
  await expect(page.locator("#truepeak-main")).toHaveAttribute("data-hydrated", "true");
  await page.locator('input[type="file"][accept^="audio/"]').setInputFiles(files);
  await expect(page.getByText(/^All 3 files finished/)).toBeAttached();
  await page.evaluate(() => document.fonts.ready);
}

// Content past the viewport edge, or cut off by a box that hides its overflow.
async function expectFits(page, locator) {
  await locator.first().scrollIntoViewIfNeeded();
  const problems = await locator.evaluateAll((elements) => {
    const edge = document.documentElement.clientWidth;
    const list = [];
    if (document.documentElement.scrollWidth > edge) {
      list.push(`page scrolls ${document.documentElement.scrollWidth - edge}px sideways`);
    }
    for (const element of elements) {
      const rect = element.getBoundingClientRect();
      const box = element.parentElement.getBoundingClientRect();
      if (rect.left < Math.max(0, box.left) - 0.5 || rect.right > Math.min(edge, box.right) + 0.5) {
        list.push(`${element.className} spans ${rect.left} to ${rect.right}`);
      }
      if (element.scrollWidth > element.clientWidth + 1) {
        list.push(`"${element.textContent}" needs ${element.scrollWidth}px of ${element.clientWidth}px`);
      }
    }
    return list;
  });
  expect(problems).toEqual([]);
}

for (const width of [320, 390, 640, 1023, 1024]) {
  test(`a long file name fits the compare and insights views at ${width}px`, async ({ page }) => {
    await openSession(page, { width, query: "ui=advanced" });
    await page.getByRole("tab", { name: /Compare/ }).click();
    await page.getByRole("button", { name: "Reference delta" }).click();
    await page.getByLabel("Choose a reference file").selectOption({ label: LONG_NAME });
    await expectFits(page, page.locator("#compare-reference"));

    await page.getByText("Batch statistics").click();
    await expectFits(page, page.getByText(/Closest to target/).first().locator(".."));

    await page.getByRole("tab", { name: /Insights/ }).click();
    await expectFits(page, page.getByText("Largest suggested gain", { exact: true }).locator(".."));
  });

  test(`a long file name fits saved history at ${width}px`, async ({ page }) => {
    await openSession(page, { width, query: "ui=simple" });
    await page.getByRole("button", { name: "More session actions" }).click();
    await page.getByRole("menuitem", { name: "Open history" }).click();
    const drawer = page.getByRole("dialog", { name: "Saved history" });
    await expectFits(page, drawer.getByText(LONG_NAME).locator(".."));
    await drawer.getByRole("button", { name: "Close" }).click();

    await page.getByRole("button", { name: "Home", exact: true }).click();
    await expectFits(page, page.locator("#truepeak-main").getByText(LONG_NAME).locator(".."));
  });
}

for (const width of [320, 390, 767]) {
  test(`one long file name does not cut off the result cards at ${width}px`, async ({ page }) => {
    await openSession(page, { width, query: "ui=simple" });
    const cards = page.getByRole("region", { name: "Files", exact: true }).locator("article");
    // Off-screen cards are not laid out, so bring the long name in first.
    await cards.filter({ hasText: LONG_NAME }).scrollIntoViewIfNeeded();
    await expectFits(page, cards);
  });
}

for (const width of [768, 1024, 1280, 1536]) {
  test(`result table readings stay in their cells at ${width}px`, async ({ page }) => {
    await openSession(page, { width, query: "ui=simple" });
    const overlaps = await page.locator("tbody tr").evaluateAll((rows) => rows.flatMap((row) =>
      Array.from(row.cells).slice(1, -1).filter((cell) => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        const text = range.getBoundingClientRect();
        return text.width > 0 && text.right > cell.getBoundingClientRect().right;
      }).map((cell) => cell.textContent),
    ));
    expect(overlaps).toEqual([]);
  });
}

for (const width of [1024, 1279, 1280, 1536, 1920]) {
  test(`ranked card readings stay in their tiles at ${width}px`, async ({ page }) => {
    await openSession(page, { width, query: "ui=advanced" });
    await page.getByRole("tab", { name: /Compare/ }).click();
    const card = page.locator(".tp-selected-row", { hasText: "Max short-term" });
    await expect(card).toHaveCount(3);
    await expectFits(page, card.locator("div:has(> .uppercase)"));
    // Two to a row at every one of these widths.
    const [first, second] = await Promise.all([card.nth(0).boundingBox(), card.nth(1).boundingBox()]);
    expect(second.y).toBe(first.y);
  });
}

for (const width of [768, 860]) {
  test(`every file in the comparison table can be inspected at ${width}px`, async ({ page }) => {
    await openSession(page, { width, query: "ui=advanced" });
    await page.getByRole("tab", { name: /Compare/ }).click();
    await page.getByRole("button", { name: "Comparison table" }).click();
    await page.getByLabel("Choose a reference file").selectOption({ label: "tone.wav" });
    const inspect = page.getByRole("button", { name: /^Inspect / });
    await expect(inspect).toHaveCount(3);
    for (const button of await inspect.all()) {
      await button.evaluate((element) => element.scrollIntoView({ block: "center", inline: "nearest" }));
      await expect(button).toBeInViewport({ ratio: 1 });
    }
    expect(await page.evaluate(() => [...document.querySelectorAll("#workspace-panel-compare .overflow-x-auto")]
      .every((box) => box.scrollWidth <= box.clientWidth))).toBe(true);
  });
}

for (const width of [768, 1280]) {
  test(`the toolbar badges stay on one line at ${width}px`, async ({ page }) => {
    await openSession(page, { width, query: "ui=advanced" });
    const badges = ["Streaming standard", "Advanced view", "Auto decode"]
      .map((text) => page.locator("header").getByText(text, { exact: true }));
    const tops = await Promise.all(badges.map(async (badge) => (await badge.boundingBox()).y));
    expect(new Set(tops).size).toBe(1);
  });
}

for (const [width, scrolls] of [[320, true], [1024, false]]) {
  test(`the timeline data table ${scrolls ? "shows" : "has no need to show"} that it scrolls at ${width}px`, async ({ page }) => {
    await openSession(page, { width, query: "ui=advanced" });
    await page.getByRole("button", { name: "Inspect tone.wav" }).first().click();
    await page.getByRole("tab", { name: "Timeline" }).click();
    await page.getByText("View timeline data table").click();
    const box = page.locator(".tp-scroll-cue");
    await expect(box).toBeVisible();
    expect(await box.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(scrolls);
    // How far the shade at the right edge differs from the plain fill beside it.
    const shade = async () => {
      await box.evaluate((element) => element.scrollIntoView({ block: "center" }));
      const { x, y, width: boxWidth, height } = await box.boundingBox();
      const png = await page.screenshot({
        clip: { x: x + boxWidth - 40, y: Math.max(y, 200) + Math.min(height, 300) / 2, width: 38, height: 60 },
      });
      return page.evaluate(async (source) => {
        const image = new Image();
        image.src = `data:image/png;base64,${source}`;
        await image.decode();
        const canvas = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height });
        const context = canvas.getContext("2d");
        context.drawImage(image, 0, 0);
        const column = (left) => {
          const { data } = context.getImageData(left, 0, 1, image.height);
          const values = Array.from({ length: image.height }, (_, row) => data[row * 4 + 1]).sort((a, b) => a - b);
          return values[Math.floor(values.length / 2)];
        };
        return Math.abs(column(image.width - 2) - column(0));
      }, png.toString("base64"));
    };
    if (scrolls) {
      expect(await shade()).toBeGreaterThan(25);
      await box.evaluate((element) => element.scrollTo(element.scrollWidth, 0));
    }
    await expect.poll(shade).toBeLessThan(5);
  });
}

for (const width of [1023, 1024, 1279, 1280]) {
  test(`advanced queue readings stay in their tiles at ${width}px`, async ({ page }) => {
    await openSession(page, { width, query: "ui=advanced" });
    const row = page.locator("article", { hasText: "tone.wav" });
    await expectFits(page, row.locator("div:has(> .uppercase) > div"));
    const reading = row.getByText(/LUFS$/);
    expect((await reading.boundingBox()).height).toBeLessThan(24);
  });
}

for (const width of [320, 390, 461, 462]) {
  test(`session tab names are not shortened at ${width}px`, async ({ page }) => {
    await openSession(page, { width, query: "ui=advanced" });
    await expectFits(page, page.getByRole("tablist", { name: "Session views" }).locator(".truncate"));
  });
}

for (const width of [320, 390, 430, 440, 639]) {
  test(`every file filter is on screen at ${width}px`, async ({ page }) => {
    for (const ui of ["simple", "advanced"]) {
      await openSession(page, { width, query: `ui=${ui}` });
      const filters = page.getByRole("group", { name: "Filter files" }).getByRole("button");
      await expect(filters).toHaveCount(5);
      await expectFits(page, filters);
      for (const filter of await filters.all()) {
        await expect(filter).toBeInViewport({ ratio: 1 });
      }
    }
  });
}

test("the preset drawer keeps its list usable on a phone held either way", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?drawer=presets");
  const drawer = page.getByRole("dialog", { name: "Presets" });
  const footer = drawer.getByRole("button", { name: "Discard changes" }).locator("..");
  await expect(footer).toBeInViewport();
  const bottom = await footer.evaluate((element) => element.getBoundingClientRect().bottom);
  expect(bottom).toBeGreaterThanOrEqual(843);

  await page.setViewportSize({ width: 844, height: 390 });
  const pane = drawer.getByRole("radiogroup").or(drawer.locator("fieldset")).first().locator("..");
  await expect.poll(() => pane.evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThan(200);
});
