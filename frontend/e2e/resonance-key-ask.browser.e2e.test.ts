import { expect, test, type Page } from '@playwright/test';

import { backendUrl, signUp, tokenFor } from './journalHabitsBrowserSupport';

// A routed read can still be awaiting `route.fetch()` when the test ends, and
// that fetch then rejects with "Test ended" outside any test (#3481). Unroute
// first so a straggler's late error is dropped rather than failing the run.
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

/**
 * The one ask a writer with no vault and no AI key meets (#4001), in a real
 * browser.
 *
 * The owner chose key only (2026-12-22, option (c)): a reflection needs AI, so
 * the press ends at "add your AI key" and offers nothing in its place -- no
 * token pack, no Gumroad link, no no-AI stand-in. The claim spans the server's
 * route read, the rendered press, and the Settings screen the action opens, so
 * it has to be the browser lane.
 *
 * "No vault" is what the server says: this account is not the lane's vault
 * owner, so `GET /user/usage` really reads `resonance_route: app_provider`. The
 * lane permits keyless demos, so the spec controls only that advertised
 * capability to false, exactly as `resonance-explainer` does; the route and the
 * wallet fields stay server-derived. Counted requests and server state keep the
 * journey non-vacuous: an ask that charged or read a reflection behind the
 * dialog would still render the same words.
 */

const DRAFT_TITLE = 'The heron at dusk';
const DRAFT_BODY =
  'The heron stood in the shallows long after the light went. I stood with it, ' +
  'not sure which of us was waiting for the other.';

interface Sent {
  /** Every pass that a model could answer or a payer be charged for. */
  passes: readonly string[];
  /** Every ask for the server's free answers alone (#3427), which never can be. */
  freeAsks: readonly string[];
  /** Every request to a token-pack seller, which this ask must never make. */
  purchases: readonly string[];
}

/** What this browser sends to the resonance route for `entryId`, and to Gumroad. */
function recordRequests(page: Page, entryId: number): Sent {
  const passes: string[] = [];
  const freeAsks: string[] = [];
  const purchases: string[] = [];
  const route = `/journal/${String(entryId)}/resonance`;
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (/gumroad/iu.test(url.hostname)) purchases.push(request.url());
    if (request.method() !== 'POST' || url.pathname !== route) return;
    (url.searchParams.get('free_only') === 'true' ? freeAsks : passes).push(request.url());
  });
  return { passes, freeAsks, purchases };
}

/** The wallet and route the server is actually holding for this writer. */
async function usage(page: Page, token: string): Promise<Record<string, unknown>> {
  const response = await page.request.get(`${backendUrl()}/user/usage`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(response.ok()).toBe(true);
  return (await response.json()) as Record<string, unknown>;
}

/** The margin notes the server is holding for `entryId`. */
async function keptNotes(page: Page, token: string, entryId: number): Promise<unknown[]> {
  const response = await page.request.get(`${backendUrl()}/journal/${String(entryId)}/marginalia`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { items: unknown[] }).items;
}

/** A finished page owned by `token`'s writer, made through the production API. */
async function finishedEntry(page: Page, token: string): Promise<number> {
  const headers = { Authorization: `Bearer ${token}` };
  const created = await page.request.post(`${backendUrl()}/journal/`, {
    headers,
    data: { title: DRAFT_TITLE, message: DRAFT_BODY },
  });
  expect(created.ok()).toBe(true);
  const entryId = ((await created.json()) as { id: number }).id;
  const finished = await page.request.patch(`${backendUrl()}/journal/${String(entryId)}`, {
    headers,
    data: { status: 'finished' },
  });
  expect(finished.ok()).toBe(true);
  return entryId;
}

test('a writer with no vault and no key is asked for an AI key, which opens key Settings', async ({
  page,
}) => {
  const email = await signUp(page, 'resonance-key-ask');
  const token = await tokenFor(page.request, email);
  const entryId = await finishedEntry(page, token);

  const before = await usage(page, token);
  expect(before.resonance_route).toBe('app_provider');
  await page.route('**/user/usage', async (route) => {
    const actual = await route.fetch();
    const served = (await actual.json()) as Record<string, unknown>;
    expect(served.resonance_route).toBe('app_provider');
    await route.fulfill({ response: actual, json: { ...served, resonance_demo_available: false } });
  });
  const sent = recordRequests(page, entryId);
  await page.reload();
  await page.getByTestId(`journal-shelf-open-${String(entryId)}`).click();

  // 1. Nothing is asked of the writer until they press.
  await expect(page.getByTestId('resonance-explainer')).toHaveCount(0);
  await page.getByRole('button', { name: 'Get resonance' }).click();

  // 2. The press ends at one ask for a key, and nothing in its place: no
  //    disclosure of a pass that cannot run, no purchase, no stand-in.
  const ask = page.getByTestId('resonance-explainer');
  await expect(ask).toBeVisible();
  await expect(page.getByTestId('resonance-key-ask')).toHaveText(
    'A reflection needs AI. Add your own AI key to get one.',
  );
  await expect(ask).not.toContainText(/BotMason|token pack|buy|purchase|own passages/iu);
  for (const disclosure of [
    'resonance-explainer-what',
    'resonance-explainer-cost',
    'resonance-explainer-choice',
    'resonance-explainer-dont-show',
    'resonance-explainer-continue',
  ]) {
    await expect(page.getByTestId(disclosure)).toHaveCount(0);
  }
  await expect(ask.getByRole('link')).toHaveCount(0);
  const addKey = ask.getByRole('button', { name: 'Add your AI key in Settings' });
  await expect(addKey).toHaveText('Add your AI key');
  await expect(ask.getByRole('button', { name: /^Not now/u })).toHaveText('Not now');
  expect(sent.freeAsks.length).toBe(1);
  expect(sent.passes).toEqual([]);

  // 3. "Not now" is a one-tap decline that sends nothing and keeps nothing.
  await ask.getByRole('button', { name: /^Not now/u }).click();
  await expect(ask).toHaveCount(0);
  expect(sent.passes).toEqual([]);

  // 4. Asked again, the one action opens the Settings key entry, and the page
  //    writer comes back to the same page.
  await page.getByRole('button', { name: 'Get resonance' }).click();
  await ask.getByRole('button', { name: 'Add your AI key in Settings' }).click();
  await expect(page.getByTestId('api-key-settings-screen')).toBeVisible();
  await expect(page.getByTestId('api-key-input')).toBeVisible();
  await expect(page.getByTestId('save-key-button')).toBeVisible();
  await page.getByRole('link', { name: 'Go back' }).click();
  await expect(page.getByRole('button', { name: 'Get resonance' })).toBeVisible();

  // 5. Across the whole journey no pass left the browser, no seller was dialled,
  //    and the server holds what it held before: no notes, an unmoved wallet.
  expect(sent.passes).toEqual([]);
  expect(sent.purchases).toEqual([]);
  expect(await keptNotes(page, token, entryId)).toEqual([]);
  expect(await usage(page, token)).toEqual(before);
});
