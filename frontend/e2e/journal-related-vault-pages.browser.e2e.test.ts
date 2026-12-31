import { expect, test, type APIResponse, type Page } from '@playwright/test';

import { backendUrl, bearer, frontendUrl } from './journalHabitsBrowserSupport';
import { readLaneState } from './laneState';
import { giveBackOwnerSpending } from './ownerWallet';
import { vaultLedger } from './seedBrowserSupport';

giveBackOwnerSpending();

/**
 * The writer's own related vault pages, beside the page, after a reflection
 * (#2408).
 *
 * The lane's one vault-bound account is bound by the deployment-wide
 * `CREEK_VAULT_OWNER_USER_ID`, so its resonance pass is answered by the lane's
 * Creek vault over the real `/v1/reflections` wire and by nothing else. That
 * vault is armed, through its authenticated lane control, to publish beside its
 * one anchored note the `related_praxis` and `related_eddies` of Creek's own
 * vendored `reflections` success cell -- one compiled praxis page and one
 * recurring eddy. Everything between that answer and the pixels is production:
 * the adapter's projection, the route's response, the Zod schema, the hook and
 * the band. Nothing is routed or rewritten at the browser: the journal screen
 * never reads `GET /vault/connection`, so the band has no gate for the lane to
 * fake.
 *
 * The band is collapsed: one toggle, page titles with their lifecycle and
 * fragment context and excerpts once expanded, and no control that would turn a
 * pattern into a task. A Corpus that cannot list its praxis pages (below 0.49,
 * the lane's default) leaves a named page as words, and leaves no band after a
 * reflection that names none. One that can keeps them with the entry: they are
 * there when it is opened again, and each opens to the page itself (#4210).
 */

// A routed read can still be awaiting `route.fetch()` when the test ends (#3481).
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

const BAND = 'from-your-creek';
/** The toggle's accessible name says which way it will move the band. */
const COLLAPSED_LABEL = 'Expand related pages from your Corpus';
const EXPANDED_LABEL = 'Collapse related pages from your Corpus';
const HTTP_OK = 200;
const HTTP_CREATED = 201;
/** Long enough for a completed pass's response to have rendered whatever it carries. */
const QUIET_PERIOD_MS = 1_500;
/** The lane vault's published page whose source is the newest journal entry it holds. */
const ENTRY_PRAXIS_ID = 'praxis-frag-abc';
const REOPEN_VIEWPORTS = [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
];
const FIRST_BODY =
  'I said yes again to a week I knew would empty me. The pattern is older than this job.';
const SECOND_BODY =
  'The garden needed nothing from me today. I sat with the beans and let them climb.';

interface RelatedPraxisPage {
  title: string;
  praxis_type: string;
  status: string;
  excerpt: string;
}

interface RelatedEddyPage {
  title: string;
  description: string;
  fragment_count: number;
  formed: string;
}

interface RelatedPages {
  related_praxis: RelatedPraxisPage[];
  related_eddies: RelatedEddyPage[];
}

interface ReflectionCall {
  method: string;
  path: string;
  related?: boolean;
}

function lane() {
  const state = readLaneState();
  if (!state || state.vaultOwnerEmail === '') throw new Error('the lane recorded no vault owner');
  return state;
}

async function vaultControl(
  page: Page,
  method: 'GET' | 'POST',
  path: string,
): Promise<APIResponse> {
  const url = `${lane().vaultUrl}${path}`;
  const headers = bearer(lane().vaultApiKey);
  const response = await (method === 'GET'
    ? page.request.get(url, { headers })
    : page.request.post(url, { headers }));
  expect(response.status()).toBe(HTTP_OK);
  return response;
}

/** The pages the lane vault publishes when armed, as Creek's own cell has them. */
async function relatedPages(page: Page): Promise<RelatedPages> {
  return (await (await vaultControl(page, 'GET', '/__lane/related-pages')).json()) as RelatedPages;
}

/** Every reflection the lane vault has answered, in order. */
async function reflections(page: Page): Promise<ReflectionCall[]> {
  const ledger = (await (await vaultControl(page, 'GET', '/__lane/uploads')).json()) as {
    received: ReflectionCall[];
  };
  return ledger.received.filter((call) => call.path === '/v1/reflections');
}

/** Sign the bound owner in through the real log-in screen; returns a token for out-of-band writes. */
async function loginVaultOwner(page: Page): Promise<string> {
  const state = lane();
  const response = await page.request.post(`${backendUrl()}/auth/login`, {
    data: { email: state.vaultOwnerEmail, password: state.vaultOwnerPassword },
  });
  expect(response.status()).toBe(HTTP_OK);
  const token = ((await response.json()) as { token: string }).token;
  const flags = await page.request.patch(`${backendUrl()}/ui-flags`, {
    headers: bearer(token),
    data: { has_seen_welcome: true },
  });
  expect(flags.status()).toBe(HTTP_OK);
  await page.goto(`${frontendUrl()}/login`);
  await page.getByRole('textbox', { name: 'Email' }).fill(state.vaultOwnerEmail);
  await page.getByRole('textbox', { name: 'Password', exact: true }).fill(state.vaultOwnerPassword);
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('button', { name: 'Open Journal menu' })).toBeVisible();
  return token;
}

/** A finished Personal page, written through the server's own journal routes. */
async function finishedPage(page: Page, token: string, message: string): Promise<number> {
  const created = await page.request.post(`${backendUrl()}/journal/`, {
    headers: bearer(token),
    data: { title: message.slice(0, 24), message, classification: 'personal' },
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

async function openEntry(page: Page, entryId: number): Promise<void> {
  await page.goto(`${frontendUrl()}/journal`);
  await page.getByTestId(`journal-shelf-open-${String(entryId)}`).click();
  await expect(page.getByTestId('journal-body-read')).toBeVisible();
}

/**
 * Ask the open page for a pass, through the spend disclosure when it is shown,
 * and answer the pass's response body once it has landed.
 */
async function askForPass(page: Page, entryId: number): Promise<RelatedPages> {
  const passed = page.waitForResponse(
    (r) =>
      r.request().method() === 'POST' &&
      new URL(r.url()).pathname === `/journal/${String(entryId)}/resonance`,
  );
  await page.getByRole('button', { name: 'Get resonance' }).click();
  const explainer = page.getByTestId('resonance-explainer-continue');
  const first = await Promise.race([
    passed.then(() => 'passed' as const),
    explainer.waitFor().then(() => 'explainer' as const),
  ]);
  if (first === 'explainer') await explainer.click();
  const response = await passed;
  expect(response.status()).toBe(HTTP_OK);
  const body = (await response.json()) as RelatedPages & { marginalia: { id: number }[] };
  // The vault's anchored note is what the pages sit beside: a pass that kept
  // no notes reports no pages, by design.
  expect(body.marginalia.length).toBeGreaterThan(0);
  // Rendered in the margin. A second pass on the same page may keep a note the
  // margin already shows, so any note card answers.
  await expect(
    page.getByTestId('journal-margin-column').locator('[data-testid^="margin-note-"]').first(),
  ).toBeVisible();
  return body;
}

/** Wait out the render a pass set off, then the band must still be absent. */
async function expectNoBand(page: Page): Promise<void> {
  await page.waitForTimeout(QUIET_PERIOD_MS);
  await expect(page.getByTestId(BAND)).toHaveCount(0);
}

/** "Practice · Active": a page's stored kind and stage as the band words them. */
function praxisWords(praxis: RelatedPraxisPage): string {
  return [praxis.praxis_type, praxis.status]
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' · ');
}

function overlaps(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

test('a vault reflection that names a praxis page and an eddy shows them in a collapsed band beside the page', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const token = await loginVaultOwner(page);
  const entryId = await finishedPage(page, token, FIRST_BODY);
  const pages = await relatedPages(page);
  const [praxis] = pages.related_praxis;
  const [eddy] = pages.related_eddies;
  if (praxis === undefined || eddy === undefined) throw new Error('the lane vault armed no pages');

  await openEntry(page, entryId);
  // Opening a page shows nothing of the vault: the pages ride on a reflection.
  await expect(page.getByTestId(BAND)).toHaveCount(0);

  const asked = (await reflections(page)).length;
  await vaultControl(page, 'POST', '/__lane/relate-next-reflection');
  const answer = await askForPass(page, entryId);
  // The vault answered this pass, with the pages, and the server passed them on.
  const served = (await reflections(page)).slice(asked);
  expect(served).toHaveLength(1);
  expect(served[0]?.related).toBe(true);
  expect(answer.related_praxis).toEqual(pages.related_praxis);
  expect(answer.related_eddies).toEqual(pages.related_eddies);

  // Collapsed: a titled toggle and a count, nothing of the pages themselves.
  const band = page.getByTestId(BAND);
  await expect(band).toBeVisible();
  const toggle = page.getByTestId(`${BAND}-toggle`);
  await expect(toggle).toHaveAttribute('aria-label', COLLAPSED_LABEL);
  await expect(page.getByTestId(`${BAND}-title`)).toHaveText('From your Corpus');
  await expect(toggle).toContainText('2 pages');
  await expect(page.getByTestId(`${BAND}-body`)).toHaveCount(0);
  await expect(band.getByText(praxis.title)).toHaveCount(0);

  // Beside the page: on the screen, never in the margin column or the sheet,
  // and never drawn over the page's own text.
  await expect(page.getByTestId('journal-screen').getByTestId(BAND)).toHaveCount(1);
  await expect(page.getByTestId('journal-margin-column').getByTestId(BAND)).toHaveCount(0);
  await expect(page.getByTestId('journal-sheet').getByTestId(BAND)).toHaveCount(0);
  const bandBox = await band.boundingBox();
  const bodyBox = await page.getByTestId('journal-body-read').boundingBox();
  expect(bandBox).not.toBeNull();
  expect(bodyBox).not.toBeNull();
  if (bandBox && bodyBox) expect(overlaps(bandBox, bodyBox)).toBe(false);

  // Expanded: each page's title, its quiet context, and its own words.
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-label', EXPANDED_LABEL);
  const body = page.getByTestId(`${BAND}-body`);
  await expect(body).toBeVisible();
  const praxisSection = page.getByTestId(`${BAND}-praxis`);
  await expect(praxisSection.getByText(praxis.title, { exact: true })).toBeVisible();
  await expect(praxisSection.getByText(praxisWords(praxis), { exact: true })).toBeVisible();
  await expect(praxisSection.getByText(praxis.excerpt, { exact: true })).toBeVisible();
  const eddySection = page.getByTestId(`${BAND}-eddies`);
  await expect(eddySection.getByText(eddy.title, { exact: true })).toBeVisible();
  await expect(eddySection.getByText(eddy.description, { exact: true })).toBeVisible();
  await expect(
    eddySection.getByText(
      new RegExp(`^${String(eddy.fragment_count)} pieces of your writing`, 'u'),
    ),
  ).toBeVisible();
  // Below 0.49 there is no page to open: the one control is the band's own toggle.
  await expect(band.getByRole('button')).toHaveCount(1);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-label', COLLAPSED_LABEL);
  await expect(page.getByTestId(`${BAND}-body`)).toHaveCount(0);
});

test('a reflection that names no pages leaves no band, even after one that did', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const token = await loginVaultOwner(page);
  const related = await finishedPage(page, token, FIRST_BODY);
  const plain = await finishedPage(page, token, SECOND_BODY);

  // An unarmed vault answers with its note and no pages: no band at all.
  await openEntry(page, plain);
  const asked = (await reflections(page)).length;
  const empty = await askForPass(page, plain);
  expect(empty.related_praxis).toEqual([]);
  expect(empty.related_eddies).toEqual([]);
  expect((await reflections(page)).slice(asked).map((call) => call.related)).toEqual([false]);
  await expectNoBand(page);

  // A pass that named pages, then one that names none on the same page: this
  // Corpus cannot list what the entry was shown, so the band goes.
  await openEntry(page, related);
  await vaultControl(page, 'POST', '/__lane/relate-next-reflection');
  await askForPass(page, related);
  await expect(page.getByTestId(BAND)).toBeVisible();
  const again = await askForPass(page, related);
  expect(again.related_praxis).toEqual([]);
  expect(again.related_eddies).toEqual([]);
  await expectNoBand(page);
});

test('the praxis pages stay with the entry: opened again it still has them, and one opens', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const token = await loginVaultOwner(page);
  const entryId = await finishedPage(page, token, FIRST_BODY);
  await expect
    .poll(async () =>
      (await vaultLedger(page)).fragments.some(
        (fragment) => fragment.kind === 'journal' && fragment.externalId === String(entryId),
      ),
    )
    .toBe(true);
  await vaultControl(page, 'POST', '/__lane/advertise-praxis');
  try {
    await openEntry(page, entryId);
    await vaultControl(page, 'POST', '/__lane/relate-next-reflection');
    await askForPass(page, entryId);
    await expect(page.getByTestId(BAND)).toBeVisible();

    // Opened again, with no new reflection: the entry's own page is there.
    const asked = (await reflections(page)).length;
    for (const viewport of REOPEN_VIEWPORTS) {
      await page.setViewportSize(viewport);
      const read = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === '/vault/praxis' &&
          new URL(response.url()).searchParams.get('entry_id') === String(entryId),
      );
      await openEntry(page, entryId);
      expect((await read).status()).toBe(HTTP_OK);
      await page.getByTestId(`${BAND}-toggle`).click();
      const row = page.getByTestId(`${BAND}-praxis-${ENTRY_PRAXIS_ID}`);
      await expect(row).toBeVisible();
      // In plain words: none of the sentence Creek's older pages open on.
      const words = await page.getByTestId(BAND).innerText();
      for (const token of ['as_needed', 'proposed', 'review', 'Creek', 'praxis-frag']) {
        expect(words).not.toContain(token);
      }

      await row.click();
      await expect(page.getByTestId('praxis-page-screen')).toBeVisible();
      await expect(page.getByTestId('praxis-page-markdown')).not.toBeEmpty();
    }
    expect(await reflections(page)).toHaveLength(asked);
  } finally {
    await vaultControl(page, 'POST', '/__lane/withdraw-praxis');
  }
});
