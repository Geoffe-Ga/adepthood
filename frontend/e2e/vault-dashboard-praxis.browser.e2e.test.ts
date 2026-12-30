import { expect, test, type Page, type Response } from '@playwright/test';

import { backendUrl, bearer, frontendUrl, pressEnter } from './journalHabitsBrowserSupport';
import { lane, loginVaultOwner, vaultLedger } from './seedBrowserSupport';

/**
 * Praxis in your Corpus (#3908): the writer lists their Corpus's Praxis pages,
 * grouped by cadence, opens one to its markdown, and follows its source back
 * to their own journal entry.
 *
 * Nothing on adepthood's side is stubbed. The lane's Creek vault -- the process
 * the server's production `CREEK_VAULT_URL` names -- is armed with
 * `POST /__lane/advertise-praxis`, which names `praxis` and lists contract
 * 0.49, and serves Creek's published `praxis` success cell: one model-made
 * Daily page and one keyword-made Situational page. The model-made page's
 * source is re-addressed to the newest journal entry the vault holds, which
 * this spec writes through the server's own journal routes, so the link the
 * screen offers is the server's check that the id is the writer's own. The
 * dashboard reads the real `GET /vault/praxis`; the page reads the real
 * `GET /vault/praxis/{praxis_id}`.
 *
 * Disarmed after each test: the lane vault is shared, and every other journey
 * expects a vault that predates 0.49.
 */

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NOT_FOUND = 404;
const KEYWORD_LABEL = 'Found by keyword matching, not by the model';
const MODEL_PAGE = 'praxis-frag-abc';
const KEYWORD_PAGE = 'praxis-frag-def';
const ENTRY_BODY = 'Praxis lane 3908: I sat for ten minutes before reaching for the phone.';
/** The lane vault's sentinel markdown, as the page renders it. */
const LANE_MARKDOWN_LINE = 'The lane vault keeps this practice.';
/** The smallest box a row may be, so a finger can land on it. */
const TOUCH_TARGET_PX = 44;
/** The widths a link is followed from the keyboard at. */
const KEYBOARD_WIDTHS = [1280, 390] as const;

interface PraxisListAnswer {
  vault_status: string;
  keyword_derived: number;
  pages: {
    praxis_id: string;
    cadence: string;
    sources: { title: string; journal_entry_id: number | null }[];
    derivation: { potential: string; cadence: string };
  }[];
}

interface LedgerCall {
  method: string;
  path: string;
  declared?: string | null;
  ceiling?: string | null;
}

async function laneControl(page: Page, control: 'advertise-praxis' | 'withdraw-praxis') {
  const response = await page.request.post(`${lane().vaultUrl}/__lane/${control}`, {
    headers: bearer(lane().vaultApiKey),
  });
  expect(response.status()).toBe(HTTP_OK);
}

test.afterEach(async ({ page }) => {
  await laneControl(page, 'withdraw-praxis');
});

async function ownerToken(page: Page): Promise<string> {
  const state = lane();
  const response = await page.request.post(`${backendUrl()}/auth/login`, {
    data: { email: state.vaultOwnerEmail, password: state.vaultOwnerPassword },
  });
  expect(response.status()).toBe(HTTP_OK);
  return ((await response.json()) as { token: string }).token;
}

/** A finished Personal entry, written through the server's own journal routes; its id. */
async function finishedEntry(page: Page, token: string): Promise<number> {
  const created = await page.request.post(`${backendUrl()}/journal/`, {
    headers: bearer(token),
    data: { title: 'Praxis lane 3908', message: ENTRY_BODY, classification: 'personal' },
  });
  expect(created.status()).toBe(HTTP_CREATED);
  const entryId = ((await created.json()) as { id: number }).id;
  const finished = await page.request.patch(`${backendUrl()}/journal/${String(entryId)}`, {
    headers: bearer(token),
    data: { status: 'finished' },
  });
  expect(finished.status()).toBe(HTTP_OK);
  return entryId;
}

/** Wait until the lane vault holds this entry, so it is the newest journal source it names. */
async function expectReplicated(page: Page, entryId: number): Promise<void> {
  await expect
    .poll(async () =>
      (await vaultLedger(page)).fragments.some(
        (fragment) => fragment.kind === 'journal' && fragment.externalId === String(entryId),
      ),
    )
    .toBe(true);
}

function praxisRead(page: Page): Promise<Response> {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/vault/praxis' && response.request().method() === 'GET',
  );
}

async function openDashboard(page: Page): Promise<Response> {
  await page.goto(`${frontendUrl()}/settings`);
  await page.getByTestId('settings-row-vault').click();
  const read = praxisRead(page);
  await page.getByTestId('vault-open-dashboard').click();
  await expect(page.getByTestId('vault-dashboard-screen')).toBeVisible();
  return read;
}

async function praxisCalls(page: Page): Promise<LedgerCall[]> {
  const received: LedgerCall[] = (await vaultLedger(page)).received;
  return received.filter((call) => call.path.startsWith('/v1/praxis'));
}

test('Your Corpus lists its Praxis pages by cadence and opens one to its markdown and source', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await loginVaultOwner(page);
  const token = await ownerToken(page);
  const entryId = await finishedEntry(page, token);
  await expectReplicated(page, entryId);
  await laneControl(page, 'advertise-praxis');

  const answer = (await (await openDashboard(page)).json()) as PraxisListAnswer;

  // The server's answer: both published pages, their derivation, the
  // keyword count, and a link only to the writer's own entry.
  expect(answer.vault_status).toBe('ok');
  expect(answer.keyword_derived).toBe(1);
  expect(answer.pages.map((p) => [p.praxis_id, p.cadence])).toEqual([
    [MODEL_PAGE, 'Daily'],
    [KEYWORD_PAGE, 'Situational'],
  ]);
  expect(answer.pages[0]?.sources[0]?.journal_entry_id).toBe(entryId);
  expect(answer.pages[1]?.sources[0]?.journal_entry_id).toBeNull();

  // The screen: grouped by cadence, the keyword page labelled and counted.
  const section = page.getByTestId('vault-praxis');
  await expect(section).toBeVisible();
  await expect(page.getByTestId('vault-praxis-summary')).toHaveText(
    `2 pages · 1 found by keyword matching, not by the model`,
  );
  await expect(page.getByTestId('vault-praxis-group-Daily')).toContainText('Daily');
  await expect(page.getByTestId('vault-praxis-group-Situational')).toContainText('Situational');
  await expect(page.getByTestId(`vault-praxis-keyword-${KEYWORD_PAGE}`)).toHaveText(KEYWORD_LABEL);
  await expect(page.getByTestId(`vault-praxis-keyword-${MODEL_PAGE}`)).toHaveCount(0);
  const words = await section.innerText();
  for (const token of ['Creek', 'vault', 'keyword_derived', 'praxis-frag']) {
    expect(words).not.toContain(token);
  }
  for (const id of [MODEL_PAGE, KEYWORD_PAGE]) {
    const box = await page.getByTestId(`vault-praxis-page-${id}`).boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(TOUCH_TARGET_PX);
  }

  // The listing went out declared at 0.49 and the personal ceiling.
  const [listed] = await praxisCalls(page);
  expect(listed).toMatchObject({ path: '/v1/praxis', declared: '0.49', ceiling: 'personal' });

  // Opening the model-made page reads it, and renders its markdown.
  const opened = page.waitForResponse(
    (response) => new URL(response.url()).pathname === `/vault/praxis/${MODEL_PAGE}`,
  );
  await page.getByTestId(`vault-praxis-page-${MODEL_PAGE}`).click();
  expect((await opened).status()).toBe(HTTP_OK);
  await expect(page.getByTestId('praxis-page-screen')).toBeVisible();
  await expect(page.getByTestId('praxis-page-markdown')).toContainText(LANE_MARKDOWN_LINE);
  await expect(page.getByTestId('praxis-page-meta')).toHaveText('Habit · Proposed');
  await expect(page.getByTestId('praxis-page-keyword')).toHaveCount(0);

  // Its source is the writer's own entry, and opens it: with a pointer, and
  // with Enter at a desk and on a phone (#3477).
  await page.getByTestId('praxis-source-link-0').click();
  await expect(page.getByText(ENTRY_BODY).first()).toBeVisible();
  for (const width of KEYBOARD_WIDTHS) {
    await page.setViewportSize({ width, height: 844 });
    await openDashboard(page);
    await page.getByTestId(`vault-praxis-page-${MODEL_PAGE}`).click();
    await pressEnter(page.getByTestId('praxis-source-link-0'));
    await expect(page.getByText(ENTRY_BODY).first()).toBeVisible();
  }

  // An id the Corpus will not serve is "not available", never gone.
  const refused = await page.request.get(`${backendUrl()}/vault/praxis/praxis-somebody-else`, {
    headers: bearer(token),
  });
  expect(refused.status()).toBe(HTTP_NOT_FOUND);
  expect(((await refused.json()) as { detail: string }).detail).toBe('praxis_not_available');
});

test('a Corpus without the 0.49 read shows no Praxis list and is never asked', async ({ page }) => {
  await loginVaultOwner(page);
  await laneControl(page, 'withdraw-praxis');
  const before = (await praxisCalls(page)).length;

  const answer = (await (await openDashboard(page)).json()) as PraxisListAnswer;

  expect(answer.vault_status).toBe('update_needed');
  expect(answer.pages).toEqual([]);
  await expect(page.getByTestId('vault-dashboard-creek')).toBeVisible();
  await expect(page.getByTestId('vault-praxis')).toHaveCount(0);
  expect((await praxisCalls(page)).length).toBe(before);
});
