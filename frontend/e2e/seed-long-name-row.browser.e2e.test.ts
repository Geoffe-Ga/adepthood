import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import { frontendUrl } from './journalHabitsBrowserSupport';
import {
  chooseFolder,
  expectLanded,
  loginVaultOwner,
  openSeedScreen,
  registerSeedSpec,
  runRow,
  startImport,
} from './seedBrowserSupport';

/**
 * A long filename stays on one line in its run row, at a phone's width and a
 * desktop's, in both themes (#3931).
 *
 * #3882 moved the run rows into a virtualised list and dropped the window-width
 * cap the old row put on the name. On react-native-web a single-line ellipsis
 * needs a bounded width, so this pins what the row has to do without the cap:
 * the name is cut to one line with an ellipsis, inside its row, and neither the
 * row nor the page grows sideways to fit it. The note goes through Chromium's
 * own directory input and lands in the lane's real vault, so the row measured
 * is the row a person sees once their file is in.
 *
 * Both colour schemes are emulated, as the issue asks. The app has no dark
 * palette yet, so today the dark pass paints the light one; it still holds the
 * layout under `prefers-color-scheme: dark`, ready for when one lands.
 */

const SHOTS_DIR = join(__dirname, 'artifacts', 'seed-long-name-row');
const PHONE = { width: 390, height: 844 } as const;
const DESKTOP = { width: 1280, height: 720 } as const;
const VIEWPORTS = [PHONE, DESKTOP] as const;
const COLOR_SCHEMES = ['light', 'dark'] as const;
/** Long enough to overrun the row at either width, which the issue sets at 120 or more. */
const NAME_STEM_LENGTH = 130;

type ColorScheme = (typeof COLOR_SCHEMES)[number];

/** One unbroken run of characters: nothing for the browser to wrap on. */
function longName(scheme: ColorScheme): string {
  const stem = `long-name-3931-${scheme}-`;
  return `${stem}${'x'.repeat(NAME_STEM_LENGTH - stem.length)}.md`;
}

/** How a row and its name sit, as the browser laid them out. */
interface RowLayout {
  rowScroll: number;
  rowClient: number;
  rowRight: number;
  nameScroll: number;
  nameClient: number;
  nameRight: number;
  nameHeight: number;
  nameFontSize: number;
  nameOverflow: string;
  nameWhiteSpace: string;
  statusRight: number;
  pageScroll: number;
  pageWidth: number;
}

/** The row's name is its first child, its status line the second. */
function measure(row: Locator): Promise<RowLayout> {
  return row.evaluate((element) => {
    const [name, status] = [...element.children] as HTMLElement[];
    if (name === undefined || status === undefined) throw new Error('the row has no name line');
    const style = getComputedStyle(name);
    return {
      rowScroll: element.scrollWidth,
      rowClient: element.clientWidth,
      rowRight: element.getBoundingClientRect().right,
      nameScroll: name.scrollWidth,
      nameClient: name.clientWidth,
      nameRight: name.getBoundingClientRect().right,
      nameHeight: name.getBoundingClientRect().height,
      nameFontSize: Number.parseFloat(style.fontSize),
      nameOverflow: style.textOverflow,
      nameWhiteSpace: style.whiteSpace,
      statusRight: status.getBoundingClientRect().right,
      pageScroll: document.documentElement.scrollWidth,
      pageWidth: document.documentElement.clientWidth,
    };
  });
}

async function expectOneLineInsideItsRow(row: Locator): Promise<void> {
  const layout = await measure(row);
  // The name is being cut, with an ellipsis, on one line...
  expect(layout.nameOverflow).toBe('ellipsis');
  expect(layout.nameWhiteSpace).toBe('nowrap');
  expect(layout.nameScroll).toBeGreaterThan(layout.nameClient);
  // Line height is "normal" on web, so one line is held to under two font sizes.
  expect(layout.nameHeight).toBeLessThan(2 * layout.nameFontSize);
  // ...inside its row, which does not grow sideways to fit it...
  expect(layout.rowScroll).toBeLessThanOrEqual(layout.rowClient);
  expect(layout.nameRight).toBeLessThanOrEqual(layout.rowRight);
  expect(layout.statusRight).toBeLessThanOrEqual(layout.rowRight);
  // ...and neither does the page.
  expect(layout.pageScroll).toBeLessThanOrEqual(layout.pageWidth);
}

async function shoot(page: Page, row: Locator, name: string): Promise<void> {
  mkdirSync(SHOTS_DIR, { recursive: true });
  await row.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(SHOTS_DIR, `${name}.png`) });
}

const { writeFolder } = registerSeedSpec('adepthood-seed-long-name-');

test('a long filename is cut to one line inside its run row at every width and theme (#3931)', async ({
  page,
}) => {
  test.setTimeout(150_000);
  await page.setViewportSize(PHONE);
  await loginVaultOwner(page);
  // The app takes its scheme from the system when it starts, so each is a fresh load.
  for (const colorScheme of COLOR_SCHEMES) {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize(PHONE);
    await page.goto(frontendUrl());
    await openSeedScreen(page);
    const name = longName(colorScheme);
    const folder = writeFolder(`Long name 3931 ${colorScheme}`, {
      [name]: `long name sentinel 3931 (${colorScheme}).\n`,
    });
    await chooseFolder(page, folder);
    await startImport(page);
    await expectLanded(page, name);
    const row = runRow(page, name);
    for (const viewport of VIEWPORTS) {
      await page.setViewportSize(viewport);
      await expect(row).toBeVisible();
      await expectOneLineInsideItsRow(row);
      await shoot(page, row, `row-${viewport.width}-${colorScheme}`);
    }
  }
});
