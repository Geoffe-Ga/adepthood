import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Page, type Response } from '@playwright/test';

import { frontendUrl } from './journalHabitsBrowserSupport';
import { runBackendModule } from './laneDatabase';
import { lane, loginVaultOwner } from './seedBrowserSupport';

/**
 * "Your Corpus" counts documents, not attempts, and reaches every receipt (#3883).
 *
 * An account that brings in its digital life holds thousands of receipts, and
 * re-imports are normal, so a receipt is a log of attempts. The lane cannot
 * import a folder of more than a hundred notes twice in the time a journey has,
 * so `tests.e2e.upload_receipt_pages` arranges what such an account holds in
 * the lane database: sixty documents each sent twice, and one that went
 * unconfirmed and was then sent again and landed -- more receipts than one
 * page. Everything after is the real wire: the screen's own `GET
 * /vault/pipeline`, whose totals are held to a second count worked out in
 * Python from every row, and "Show earlier files" asking for each older page
 * by its cursor until every arranged receipt is on the screen.
 */

const RECEIPT_PAGES_HELPER = 'tests.e2e.upload_receipt_pages';
const SHOTS_DIR = join(__dirname, 'artifacts', 'vault-dashboard-every-receipt');
const PHONE = { width: 390, height: 844 } as const;
const DESKTOP = { width: 1280, height: 720 } as const;
const COLOR_SCHEMES = ['light', 'dark'] as const;
const HTTP_OK = 200;
const TOUCH_TARGET_MIN = 44;
/** The newest page the server answers when asked for no limit. */
const RECEIPT_PAGE = 100;
/** What the arrange writes: sixty documents twice, and one sent twice. */
const ARRANGED_RECEIPTS = 122;
const ARRANGED_NAME = /^paging-e2e-/u;
const RESENT_NAME = 'paging-e2e-resent.md';
const GROUPED = new Intl.NumberFormat('en-US');

interface PipelineAnswer {
  recent_uploads: { filename: string }[];
  next_before: number | null;
  totals: { sent: Record<string, number> };
}

function receiptPages(command: 'arrange' | 'count' | 'clear'): unknown {
  return JSON.parse(
    runBackendModule(RECEIPT_PAGES_HELPER, [command, '--email', lane().vaultOwnerEmail]),
  );
}

function pipelineRead(page: Page, older: boolean): Promise<Response> {
  return page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === '/vault/pipeline' &&
      response.request().method() === 'GET' &&
      url.searchParams.has('before') === older
    );
  });
}

type ColorScheme = (typeof COLOR_SCHEMES)[number];

async function shoot(page: Page, name: string, colorScheme: ColorScheme): Promise<void> {
  mkdirSync(SHOTS_DIR, { recursive: true });
  await page.screenshot({ path: join(SHOTS_DIR, `${name}-${colorScheme}.png`) });
}

let arranged = false;

test.afterEach(() => {
  if (arranged) {
    receiptPages('clear');
    arranged = false;
  }
});

test('the dashboard counts each document once and pages back to its first receipt', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize(PHONE);
  await loginVaultOwner(page);
  receiptPages('arrange');
  arranged = true;
  const counted = (receiptPages('count') as { sent: Record<string, number> }).sent;
  // The app takes its scheme from the system when it starts, so each is a fresh load.
  for (const colorScheme of COLOR_SCHEMES) {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize(PHONE);
    await walkTheDashboard(page, counted, colorScheme);
  }
});

async function walkTheDashboard(
  page: Page,
  counted: Record<string, number>,
  colorScheme: ColorScheme,
): Promise<void> {
  const firstRead = pipelineRead(page, false);
  await page.goto(`${frontendUrl()}/settings`);
  await page.getByTestId('settings-row-vault').click();
  await page.getByTestId('vault-open-dashboard').click();

  // The server counts each document once, by its newest receipt: Python's count of every row agrees.
  const read = await firstRead;
  expect(read.status()).toBe(HTTP_OK);
  const answer = (await read.json()) as PipelineAnswer;
  expect(answer.totals.sent).toEqual(counted);
  expect(counted.accepted).toBeGreaterThan(0);
  const total = Object.values(counted).reduce((sum, count) => sum + count, 0);
  await expect(page.getByTestId('corpus-totals-sent')).toHaveText(
    `${GROUPED.format(counted.accepted ?? 0)} of ${GROUPED.format(total)} files landed`,
  );
  // The resent document's first, unconfirmed attempt stands nowhere.
  await expect(page.getByTestId('vault-resend-unconfirmed')).toHaveCount(
    (counted.degraded ?? 0) > 0 ? 1 : 0,
  );

  // The newest page is a hundred receipts, and the way to the rest is offered.
  expect(answer.recent_uploads).toHaveLength(RECEIPT_PAGE);
  expect(answer.next_before).not.toBeNull();
  const uploads = page.getByTestId('vault-dashboard-uploads');
  await expect(uploads.getByText(RESENT_NAME)).toHaveCount(2);
  const more = page.getByTestId('vault-uploads-show-earlier');
  await more.scrollIntoViewIfNeeded();
  await expect(more).toHaveText('Show earlier files');
  const target = await more.boundingBox();
  expect(target?.height).toBeGreaterThanOrEqual(TOUCH_TARGET_MIN);
  expect((target?.x ?? 0) + (target?.width ?? 0)).toBeLessThanOrEqual(PHONE.width);
  await shoot(page, 'show-earlier-390', colorScheme);
  await page.setViewportSize(DESKTOP);
  await more.scrollIntoViewIfNeeded();
  await shoot(page, 'show-earlier-1280', colorScheme);
  await page.setViewportSize(PHONE);

  // Each press asks for the page past the oldest held, until none are left.
  let cursor = answer.next_before;
  while (cursor !== null) {
    const older = pipelineRead(page, true);
    await page.getByTestId('vault-uploads-show-earlier').click();
    const response = await older;
    expect(new URL(response.url()).searchParams.get('before')).toBe(String(cursor));
    cursor = ((await response.json()) as PipelineAnswer).next_before;
  }
  await expect(page.getByTestId('vault-uploads-show-earlier')).toHaveCount(0);
  await expect(uploads.getByText(ARRANGED_NAME)).toHaveCount(ARRANGED_RECEIPTS);
  await uploads.getByText(ARRANGED_NAME).last().scrollIntoViewIfNeeded();
  await shoot(page, 'every-receipt-390', colorScheme);
  await page.setViewportSize(DESKTOP);
  await uploads.getByText(ARRANGED_NAME).last().scrollIntoViewIfNeeded();
  await shoot(page, 'every-receipt-1280', colorScheme);
}
