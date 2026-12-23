import { expect, test, type Page } from '@playwright/test';

import { frontendUrl, signUp } from './journalHabitsBrowserSupport';

/**
 * The app ships one palette, so a dark system must not reskin half of it (#3834).
 *
 * The navigation header used to follow the browser's `prefers-color-scheme`
 * while every screen body kept the light tokens, which put the header's dark
 * title on a dark bar. The colours are read as painted: a header is only right
 * if its title reads against the bar actually behind it.
 */
const AA_NORMAL = 4.5;
/** One light theme: every ground is on the light side of middle grey. */
const LIGHT_GROUND_MIN_LUMINANCE = 0.5;

interface HeaderPaint {
  contrast: number;
  barLuminance: number;
  bodyLuminance: number;
}

/** The painted title, the first opaque ground behind it, and the page's own ground. */
async function headerPaint(page: Page, title: string, bodyTestId: string): Promise<HeaderPaint> {
  const heading = page.getByRole('heading', { name: title, exact: true }).filter({ visible: true });
  await expect(heading).toBeVisible();
  const body = page.getByTestId(bodyTestId);
  await expect(body).toBeVisible();
  const handle = await body.elementHandle();
  return heading.evaluate((node, bodyNode) => {
    const channels = (css: string): number[] => {
      const parts = css.match(/[\d.]+/gu)?.map(Number) ?? [];
      return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 1];
    };
    const luminance = (css: string): number => {
      const [r, g, b] = channels(css).map((channel) => {
        const c = channel / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const ground = (start: Element | null): string => {
      for (let at = start; at !== null; at = at.parentElement) {
        const { backgroundColor } = getComputedStyle(at);
        if (channels(backgroundColor)[3] === 1) return backgroundColor;
      }
      return 'rgb(255, 255, 255)';
    };
    // A native-stack web header paints its ground on a sibling layer, so ask
    // the browser what is behind the title rather than walking its parents.
    const box = node.getBoundingClientRect();
    const behind = document
      .elementsFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      .map((element) => getComputedStyle(element).backgroundColor)
      .find((color) => channels(color)[3] === 1);
    const bar = luminance(behind ?? ground(node));
    const ink = luminance(getComputedStyle(node).color);
    return {
      contrast: (Math.max(bar, ink) + 0.05) / (Math.min(bar, ink) + 0.05),
      barLuminance: bar,
      bodyLuminance: luminance(ground(bodyNode as Element)),
    };
  }, handle);
}

function expectOneLightTheme(paint: HeaderPaint, where: string): void {
  expect(paint.contrast, `${where}: the title must read against its bar`).toBeGreaterThanOrEqual(
    AA_NORMAL,
  );
  expect(paint.barLuminance, `${where}: the header bar`).toBeGreaterThan(
    LIGHT_GROUND_MIN_LUMINANCE,
  );
  expect(paint.bodyLuminance, `${where}: the page under it`).toBeGreaterThan(
    LIGHT_GROUND_MIN_LUMINANCE,
  );
}

test.use({ colorScheme: 'dark' });

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1280, height: 720 },
]) {
  test(`headers keep the page's theme under a dark system at ${viewport.width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    await signUp(page, `dark-header-${viewport.width}`);

    await page.getByTestId('journal-new-entry').click();
    expectOneLightTheme(await headerPaint(page, 'Journal', 'journal-screen'), 'the entry page');
    await page.screenshot({ path: testInfo.outputPath(`entry-dark-${viewport.width}.png`) });

    // Another stack screen takes its header from the same options.
    await page.goto(`${frontendUrl()}/settings`);
    expectOneLightTheme(
      await headerPaint(page, 'Settings', 'settings-group-journal'),
      'the Settings screen',
    );
    await page.screenshot({ path: testInfo.outputPath(`settings-dark-${viewport.width}.png`) });
  });
}
