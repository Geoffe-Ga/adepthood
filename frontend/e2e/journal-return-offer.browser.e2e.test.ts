import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type APIRequestContext, type Page, type Request } from '@playwright/test';

import {
  askForResonance,
  backendUrl,
  bearer,
  isoDaysAgo,
  frontendUrl,
  logIn,
  setProgramAnchorDaysAgo,
  readReturnState,
  reachReturnEligibility,
  signUp,
  tokenFor,
} from './journalHabitsBrowserSupport';

/**
 * Beginning -- or declining -- a Return from inside the journal entry.
 *
 * The `return_offer` contraction reflection is the one card that names the
 * Return, so it is the one card that can begin one. Every half of that is
 * already green on its own: `ContractionReflectionNote.test.tsx` pins the offer
 * gate, the confirmation's contents, the double-tap latch and both failure
 * lines against a mocked `useMettaReturn`, and the backend's own suites pin
 * `POST /metta-return/arc` and `POST /metta-return/offer/dismiss`. Neither
 * proves the entry's button reaches those routes, which is the seam this spec
 * exists for.
 *
 * It runs in the browser lane and not the API lane because the journey *is* the
 * card: the offer surfaces only when a resonance pass has just raised the
 * in-memory contraction signal (`src/store/useContractionSignalStore.ts`) that
 * `useMettaReturn` reads, and that store is fed by the screen's own pass. The
 * API lane runs on the node environment with `node_modules` untransformed and
 * cannot mount a React Native screen at all, so a spec there could only call
 * the two routes by hand -- proving the server works and nothing about the
 * button.
 *
 * Reaching the offer takes two arrangements, and only the first is out of band.
 * The Return is offered from Orange onward, and `program_started_at` is only
 * ever written as "now" -- the model default and the begin-again reset, which
 * only ever retains the displaced value for a past cycle, and no request schema
 * accepts it -- so the account's anchor is moved back through
 * `tests.e2e.program_anchor` and then *read* through `GET /stages`, which is
 * what records that the person entered the
 * window the calendar opened. The contraction itself is arranged entirely over
 * the wire: a habit whose foundation has been quiet longer than the detection
 * window, and a finished page asked for its resonance.
 */

/** The `return_offer` card's title -- proof the server chose the deeper variant. */
const RETURN_OFFER_TITLE = 'The Return is open to you';

/**
 * How long the seeded habit's foundation has been quiet.
 *
 * `domain.contraction.FOUNDATION_UNCHECKED_CONSECUTIVE_DAYS` is 14, so a habit
 * that started this long ago with no completion logged against any of its goals
 * crosses the window with room to spare and flags a contraction.
 */
const QUIET_FOUNDATION_DAYS = 30;

/** Weeks in the arc, as `domain.metta_return.RETURN_SEQUENCE` declares it. */
const RETURN_WEEK_COUNT = 5;

/** The week a fresh arc lands on, and the focus that week carries. */
const FIRST_RETURN_WEEK = 1;
const FIRST_RETURN_FOCUS = 'self';

/** Exactly one arc start may leave the browser, however the confirm is pressed. */
const ONE_START = 1;

const OK = 200;
const CREATED = 201;

/** Seed a habit whose foundation has been quiet long enough to name a contraction. */
async function seedQuietHabit(request: APIRequestContext, token: string): Promise<void> {
  const response = await request.post(`${backendUrl()}/habits/`, {
    headers: bearer(token),
    data: {
      name: 'Morning sit',
      icon: '★',
      start_date: isoDaysAgo(QUIET_FOUNDATION_DAYS),
      energy_cost: 2,
      energy_return: 4,
    },
  });
  expect(response.status()).toBe(OK);
}

/** Write a page and finish it: the state a resonance pass can be asked for from. */
async function seedFinishedEntry(request: APIRequestContext, token: string): Promise<number> {
  const created = await request.post(`${backendUrl()}/journal/`, {
    headers: bearer(token),
    data: {
      title: 'A quiet fortnight',
      message:
        'The willow bent all night and did not break. I slept badly and woke grateful, ' +
        'which is not the trade I would have chosen.',
    },
  });
  expect(created.status()).toBe(CREATED);
  const entryId = ((await created.json()) as { id: number }).id;
  const finished = await request.patch(`${backendUrl()}/journal/${String(entryId)}`, {
    headers: bearer(token),
    data: { status: 'finished' },
  });
  expect(finished.status()).toBe(OK);
  return entryId;
}

/**
 * Sign up, arrange the two preconditions, and ask the finished page for its
 * resonance until the entry is showing the Return offer.
 *
 * The title assertion is the gate on the whole arrange: `simple_ease_off` reads
 * "Tend your foundation" and carries no accept affordance, so an account that
 * never reached Orange fails here rather than further down on a missing button.
 */
async function offerTheReturnInTheEntry(page: Page, prefix: string): Promise<string> {
  const email = await signUp(page, prefix);
  const token = await tokenFor(page.request, email);
  await reachReturnEligibility(page.request, token, email);
  await seedQuietHabit(page.request, token);
  await openFreshResonance(page, token);
  await expect(page.getByTestId('contraction-reflection-title')).toHaveText(RETURN_OFFER_TITLE);
  return token;
}

/** The Return state every mounted `useMettaReturn` fetches for itself. */
function isReturnRead(request: Request): boolean {
  return request.method() === 'GET' && new URL(request.url()).pathname === '/metta-return';
}

/** Open a newly finished entry on a newly loaded page, ready to be asked for its resonance. */
async function openFreshFinishedEntry(page: Page, token: string): Promise<void> {
  const entryId = await seedFinishedEntry(page.request, token);
  await page.goto(`${frontendUrl()}/journal`);
  await page.reload();
  await page.getByTestId(`journal-shelf-open-${String(entryId)}`).click();
}

/**
 * A fresh real page/pass remounts the Return consumer without altering stores.
 *
 * It returns as soon as the card is on screen, deliberately NOT once the card's
 * own Return read has landed: "Not now" tapped before that read lands is held
 * and sent once it does (#4049), so no decline here needs to wait for it.
 */
async function openFreshResonance(page: Page, token: string): Promise<void> {
  await openFreshFinishedEntry(page, token);
  await askForResonance(page);
  await expect(page.getByTestId('contraction-reflection')).toBeVisible();
}

async function logOutOfReturnAccount(page: Page): Promise<void> {
  await page.goto(`${frontendUrl()}/settings`);
  await page.getByTestId('settings-row-logout').click();
  await expect(page.getByRole('link', { name: 'Go to log-in screen' })).toBeVisible();
}

/** Every arc start the browser actually issued, recorded as it goes. */
function recordArcStarts(page: Page): string[] {
  const starts: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/metta-return/arc') {
      starts.push(request.url());
    }
  });
  return starts;
}

/** Observe the browser's credential; tokenFor's separate verification login is not it. */
function recordReturnCredentials(page: Page): string[] {
  const credentials: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/metta-return') {
      credentials.push(request.headers().authorization ?? '');
    }
  });
  return credentials;
}

test('the entry begins the Return it offers, on the weeks the server named', async ({ page }) => {
  const starts = recordArcStarts(page);
  const token = await offerTheReturnInTheEntry(page, 'return-offer-accept');

  const before = await readReturnState(page.request, token);
  expect(before.arc).toBeNull();
  expect(before.weeks).toHaveLength(RETURN_WEEK_COUNT);

  await page.getByTestId('contraction-return-accept').click();
  await expect(page.getByTestId('contraction-return-confirm-card')).toBeVisible();

  // The confirmation says materially what accepting is, in the server's own
  // words: each line is checked against the sequence read back over the wire
  // above rather than against anything this spec made up.
  await expect(page.getByTestId(/^contraction-return-week-\d+$/u)).toHaveCount(RETURN_WEEK_COUNT);
  for (const week of before.weeks) {
    await expect(
      page.getByTestId(`contraction-return-week-${String(week.week_number)}`),
    ).toHaveText(`${String(week.week_number)}. ${week.title}`);
  }

  const started = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/metta-return/arc',
  );
  await page.getByTestId('contraction-return-confirm-accept').click();
  expect((await started).status()).toBe(CREATED);

  // The card gives its accept affordance up once a Return is running: there is
  // no second one to begin.
  await expect(page.getByTestId('contraction-return-accept')).toHaveCount(0);
  await expect(page.getByTestId('contraction-return-notice')).toHaveCount(0);

  const after = await readReturnState(page.request, token);
  expect(after.arc).not.toBeNull();
  expect(after.arc).toMatchObject({
    week: FIRST_RETURN_WEEK,
    focus: FIRST_RETURN_FOCUS,
    paused: false,
    complete: false,
  });
  expect(starts).toHaveLength(ONE_START);
});

test('"Not now" in the entry persists the decline the Journal shelf reads', async ({ page }) => {
  const starts = recordArcStarts(page);
  const credentials = recordReturnCredentials(page);
  const token = await offerTheReturnInTheEntry(page, 'return-offer-decline');

  const before = await readReturnState(page.request, token);
  expect(before.offer_dismissed).toBe(false);

  const dismissed = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/metta-return/offer/dismiss',
  );
  await page.getByTestId('contraction-dismiss').click();
  const confirmation = await dismissed;
  expect(confirmation.status()).toBe(OK);
  expect(confirmation.request().postDataJSON()).toEqual({
    expected_offer_episode: before.offer_episode,
  });
  expect(Boolean(credentials.at(-1)?.startsWith('Bearer '))).toBe(true);
  expect(confirmation.request().headers().authorization === credentials.at(-1)).toBe(true);

  await expect(page.getByTestId('contraction-return-accept')).toHaveCount(0);
  await expect(page.getByTestId('contraction-return-notice')).toHaveCount(0);

  // The shelf's offer card reads exactly this flag, so a decline recorded here
  // is a decline honoured there -- and declining is not a quiet way to start.
  const after = await readReturnState(page.request, token);
  expect(after.offer_dismissed).toBe(true);
  expect(after.arc).toBeNull();
  expect(starts).toHaveLength(0);
});

test('"Not now" tapped while the Return read is held is persisted once it lands (#4049)', async ({
  page,
}) => {
  const starts = recordArcStarts(page);
  const email = await signUp(page, 'return-offer-held-read');
  const token = await tokenFor(page.request, email);
  await reachReturnEligibility(page.request, token, email);
  await seedQuietHabit(page.request, token);
  const before = await readReturnState(page.request, token);
  expect(before.offer_dismissed).toBe(false);

  // Hold every browser Return read from here on, so the card's own read cannot
  // have landed when "Not now" is pressed. The spec's own API reads go through
  // `page.request` and are never routed.
  let release = (): void => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const heldReads: Request[] = [];
  const landedReads: Request[] = [];
  page.on('requestfinished', (request) => {
    if (isReturnRead(request)) landedReads.push(request);
  });
  await page.route('**/metta-return', async (route) => {
    if (!isReturnRead(route.request())) return route.continue();
    heldReads.push(route.request());
    await released;
    await route.continue();
  });
  const declines: unknown[] = [];
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      new URL(request.url()).pathname === '/metta-return/offer/dismiss'
    ) {
      declines.push(request.postDataJSON());
    }
  });

  await openFreshResonance(page, token);
  await expect(page.getByTestId('contraction-reflection-title')).toHaveText(RETURN_OFFER_TITLE);
  await expect.poll(() => heldReads.length).toBeGreaterThan(0);
  expect(landedReads).toHaveLength(0);
  await page.getByTestId('contraction-dismiss').click();
  await expect(page.getByTestId('contraction-reflection')).toHaveCount(0);
  // Nothing can be sent yet: the episode to decline is still in the held read.
  expect(declines).toHaveLength(0);

  const dismissed = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/metta-return/offer/dismiss',
  );
  release();
  const confirmation = await dismissed;
  expect(confirmation.status()).toBe(OK);
  expect(confirmation.request().postDataJSON()).toEqual({
    expected_offer_episode: before.offer_episode,
  });
  await page.unroute('**/metta-return');
  // The other mounted Return consumers' reads were held too. Landing after the
  // card's decline, they find this device's unconfirmed choice and confirm it
  // again -- the durable retry path, idempotent on the server. Every decline
  // sent names the one episode the held read observed, and no other.
  expect(declines.length).toBeGreaterThan(0);
  expect(declines).toEqual(
    Array.from({ length: declines.length }, () => ({
      expected_offer_episode: before.offer_episode,
    })),
  );

  const after = await readReturnState(page.request, token);
  expect(after.offer_episode).toBe(before.offer_episode);
  expect(after.offer_dismissed).toBe(true);
  expect(after.arc).toBeNull();
  expect(starts).toHaveLength(0);
});

test('a past "Not now" never takes the door away: the next offer can still begin a Return (#3949)', async ({
  page,
}) => {
  const starts = recordArcStarts(page);
  const token = await offerTheReturnInTheEntry(page, 'return-offer-after-decline');

  const dismissed = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/metta-return/offer/dismiss',
  );
  await page.getByTestId('contraction-dismiss').click();
  expect((await dismissed).status()).toBe(OK);
  expect((await readReturnState(page.request, token)).offer_dismissed).toBe(true);

  // A later pass names the Return again. Before #3949 its card kept the title
  // and lost the button, because the decline hid every way in.
  await openFreshResonance(page, token);
  await expect(page.getByTestId('contraction-reflection-title')).toHaveText(RETURN_OFFER_TITLE);
  const reoffered = page.getByTestId('contraction-reflection');
  await reoffered.scrollIntoViewIfNeeded();
  mkdirSync(join(process.cwd(), 'e2e/artifacts/return-3949'), { recursive: true });
  await reoffered.screenshot({
    path: join(process.cwd(), 'e2e/artifacts/return-3949/return-reoffered-1280.png'),
    animations: 'disabled',
  });
  await page.getByTestId('contraction-return-accept').click();
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/metta-return/arc',
  );
  await page.getByTestId('contraction-return-confirm-accept').click();
  expect((await started).status()).toBe(CREATED);

  // Inside the Return, the card says so rather than calling it open.
  await expect(page.getByTestId('contraction-reflection-title')).toHaveText(
    'Your Return is underway',
  );
  await expect(page.getByTestId('contraction-return-accept')).toHaveCount(0);
  const card = page.getByTestId('contraction-reflection');
  await card.scrollIntoViewIfNeeded();
  const artifacts = join(process.cwd(), 'e2e/artifacts/return-3949');
  mkdirSync(artifacts, { recursive: true });
  await card.screenshot({
    path: join(artifacts, 'return-underway-1280.png'),
    animations: 'disabled',
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await card.scrollIntoViewIfNeeded();
  await card.screenshot({
    path: join(artifacts, 'return-underway-390.png'),
    animations: 'disabled',
  });
  const close = await page.getByTestId('contraction-dismiss').boundingBox();
  if (close === null) throw new Error('The underway card lost its corner X');
  // The title's glyphs (not its padded box) never run under the corner X.
  const titleTextRight = await page.getByTestId('contraction-reflection-title').evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return Math.max(...Array.from(range.getClientRects(), (rect) => rect.right));
  });
  expect(titleTextRight).toBeLessThanOrEqual(close.x + 1);
  expect((await readReturnState(page.request, token)).arc).not.toBeNull();
  expect(starts).toHaveLength(ONE_START);
});

/** Target only this card's rendered text; this is not OS-wide font scaling. */
async function captureReturnPixels(page: Page, width: number): Promise<void> {
  const card = page.getByTestId('contraction-reflection');
  const enlarged = await card.evaluate((root) => {
    const texts = Array.from(root.querySelectorAll<HTMLElement>('[dir="auto"]')).filter((node) =>
      node.textContent?.trim(),
    );
    return texts.map((node) => {
      const before = getComputedStyle(node);
      const font = Number.parseFloat(before.fontSize);
      const line = Number.parseFloat(before.lineHeight);
      node.style.fontSize = `${font * 2}px`;
      node.style.lineHeight = Number.isFinite(line) ? `${line * 2}px` : '1.5';
      return Math.abs(Number.parseFloat(getComputedStyle(node).fontSize) - font * 2) < 0.1;
    });
  });
  expect(enlarged.length).toBeGreaterThan(0);
  expect(enlarged.every(Boolean)).toBe(true);
  const glyphs = await card.evaluate((root) => {
    const cardBounds = root.getBoundingClientRect();
    const ranges = Array.from(root.querySelectorAll<HTMLElement>('[dir="auto"]'))
      .filter((node) => node.textContent?.trim())
      .flatMap((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return Array.from(range.getClientRects());
      });
    return {
      checked: ranges.length,
      overflow: ranges.filter(
        (box) =>
          box.left < cardBounds.left - 1 ||
          box.right > cardBounds.right + 1 ||
          box.left < -1 ||
          box.right > innerWidth + 1,
      ).length,
    };
  });
  expect(glyphs.checked).toBeGreaterThan(0);
  expect(glyphs.overflow).toBe(0);
  await card.evaluate((node) => node.scrollIntoView({ block: 'start' }));
  await expect(page.getByTestId('contraction-reflection-title')).toBeInViewport({ ratio: 1 });
  const artifacts = join(process.cwd(), 'e2e/artifacts/return-episode-3299');
  mkdirSync(artifacts, { recursive: true });
  await page.screenshot({
    path: join(artifacts, `return-${width}-200-text-heading.png`),
    animations: 'disabled',
  });
  const dismiss = page.getByTestId('contraction-dismiss');
  await dismiss.scrollIntoViewIfNeeded();
  await expect(dismiss).toBeInViewport({ ratio: 1 });
  const target = await dismiss.boundingBox();
  if (target === null) throw new Error('The real decline target is absent');
  expect(target.width).toBeGreaterThanOrEqual(44);
  expect(target.height).toBeGreaterThanOrEqual(44);
  const bounds = await card.boundingBox();
  if (bounds === null) throw new Error('The real Return card is absent');
  expect(target.x).toBeGreaterThanOrEqual(bounds.x - 1);
  expect(target.x + target.width).toBeLessThanOrEqual(bounds.x + bounds.width + 1);
  await page.screenshot({
    path: join(artifacts, `return-${width}-200-text-decline.png`),
    animations: 'disabled',
  });
}

for (const width of [390, 1280]) {
  test(`an uncertain Return decline retries only its observed episode on shelf return and reload at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const credentials = recordReturnCredentials(page);
    const token = await offerTheReturnInTheEntry(page, 'return-pending-episode');
    await captureReturnPixels(page, width);
    const before = await readReturnState(page.request, token);
    expect(before.offer_episode).toEqual(expect.any(String));
    expect(before.offer_dismissed).toBe(false);
    const episode = before.offer_episode;
    const refused: unknown[] = [];
    const endpoint = '**/metta-return/offer/dismiss';
    await page.route(endpoint, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      refused.push(route.request().postDataJSON());
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'browser_controlled_unavailable' }),
      });
    });
    await page.getByTestId('contraction-dismiss').focus();
    await expect(page.getByTestId('contraction-dismiss')).toBeFocused();
    await page.keyboard.press('Enter');
    // The normal idempotent transport has one first attempt and two retries.
    // Refuse all three; removing the interceptor earlier would manufacture a
    // success before the durable pending-choice path had been exercised.
    await expect.poll(() => refused.length).toBe(3);
    expect(refused).toEqual(Array.from({ length: 3 }, () => ({ expected_offer_episode: episode })));
    expect((await readReturnState(page.request, token)).offer_dismissed).toBe(false);
    const cached = await page.evaluate((observedEpisode) => {
      const owner = localStorage.getItem('@adepthood/device_owner');
      if (owner === null || observedEpisode === null)
        throw new Error('Missing observed owner or episode');
      return localStorage.getItem(
        `@adepthood/return_offer_dismissed#u${owner}#e${encodeURIComponent(observedEpisode)}`,
      );
    }, episode);
    expect(cached).toBe('true');
    // Returning to the shelf can remount its Return hook and retry before
    // click resolves. Observe that real request before removing the refusal.
    const retried = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/metta-return/offer/dismiss',
    );
    await page.unroute(endpoint);
    await page.getByTestId('journal-close-entry').click();
    // Let the actual retry settle before reload can cancel its fetch. The
    // following cold mount must then honor this server-confirmed choice.
    const confirmation = await retried;
    expect(confirmation.status()).toBe(OK);
    expect(confirmation.request().postDataJSON()).toEqual({ expected_offer_episode: episode });
    expect(Boolean(credentials.at(-1)?.startsWith('Bearer '))).toBe(true);
    expect(confirmation.request().headers().authorization === credentials.at(-1)).toBe(true);
    await page.reload();
    await expect(page.getByTestId('return-offer-card')).toHaveCount(0);
    const after = await readReturnState(page.request, token);
    expect(after.offer_episode).toBe(episode);
    expect(after.offer_dismissed).toBe(true);
    expect(after.arc).toBeNull();
  });
}

/** A genuinely late request reaches the normal endpoint after the calendar advances. */
test('a held decline cannot set aside the later eligible Return episode', async ({ page }) => {
  const email = await signUp(page, 'return-stale-episode');
  const token = await tokenFor(page.request, email);
  await reachReturnEligibility(page.request, token, email);
  await seedQuietHabit(page.request, token);
  await openFreshResonance(page, token);
  await expect(page.getByTestId('contraction-return-accept')).toBeVisible();
  const before = await readReturnState(page.request, token);
  const heldBodies: unknown[] = [];
  let release = (): void => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/metta-return/offer/dismiss', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    heldBodies.push(route.request().postDataJSON());
    await released;
    await route.continue();
  });
  await page.getByTestId('contraction-dismiss').click();
  await expect.poll(() => heldBodies.length).toBe(1);
  expect(heldBodies).toEqual([{ expected_offer_episode: before.offer_episode }]);
  setProgramAnchorDaysAgo(email, 105);
  const stage = await page.request.get(`${backendUrl()}/stages`, { headers: bearer(token) });
  expect(stage.status()).toBe(OK);
  const advanced = await readReturnState(page.request, token);
  expect(advanced.offer_episode).toEqual(expect.any(String));
  expect(advanced.offer_episode).not.toBe(before.offer_episode);
  expect(advanced.offer_dismissed).toBe(false);
  const rejected = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/metta-return/offer/dismiss',
  );
  release();
  expect((await rejected).status()).toBe(409);
  await page.unroute('**/metta-return/offer/dismiss');
  // Declining the entry synchronously unmounts its Return hook. Its late
  // request must stay fenced; the next real mount observes the fresh offer.
  // The read is awaited only once the page has finished loading: the shelf reads
  // the Return too, and the reload throws away the body of any earlier answer.
  await openFreshFinishedEntry(page, token);
  const refreshed = page.waitForResponse((response) => isReturnRead(response.request()));
  await askForResonance(page);
  expect(await (await refreshed).json()).toMatchObject({
    offer_episode: advanced.offer_episode,
    offer_dismissed: false,
  });
  await expect(page.getByTestId('contraction-return-accept')).toBeVisible();
  expect(await readReturnState(page.request, token)).toMatchObject({
    offer_episode: advanced.offer_episode,
    offer_dismissed: false,
    arc: null,
  });
});

test('confirmed Return choices survive sign-in without assigning them to another account', async ({
  page,
}) => {
  // Four real authentication transitions took 57 seconds before the final B check.
  test.setTimeout(90_000);
  const a = await signUp(page, 'return-episode-owner-a');
  const tokenA = await tokenFor(page.request, a);
  await reachReturnEligibility(page.request, tokenA, a);
  await seedQuietHabit(page.request, tokenA);
  await openFreshResonance(page, tokenA);
  await expect(page.getByTestId('contraction-return-accept')).toBeVisible();
  const beforeA = await readReturnState(page.request, tokenA);
  const dismissed = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/metta-return/offer/dismiss',
  );
  await page.getByTestId('contraction-dismiss').click();
  expect((await dismissed).status()).toBe(OK);
  expect(await readReturnState(page.request, tokenA)).toMatchObject({
    offer_episode: beforeA.offer_episode,
    offer_dismissed: true,
    arc: null,
  });
  await logOutOfReturnAccount(page);
  const b = await signUp(page, 'return-episode-owner-b');
  const tokenB = await tokenFor(page.request, b);
  await reachReturnEligibility(page.request, tokenB, b);
  await seedQuietHabit(page.request, tokenB);
  await openFreshResonance(page, tokenB);
  await expect(page.getByTestId('contraction-return-accept')).toBeVisible();
  const beforeB = await readReturnState(page.request, tokenB);
  expect(beforeB.offer_episode).not.toBe(beforeA.offer_episode);
  expect(beforeB.offer_dismissed).toBe(false);
  await logOutOfReturnAccount(page);
  await logIn(page, a);
  await openFreshResonance(page, tokenA);
  await expect(page.getByTestId('contraction-reflection-title')).toBeVisible();
  // A decline quiets reminders but never takes the door away (#3949): A can
  // still begin, while A's restored choice means "Not now" has nothing left to
  // persist -- the card sends no second decline.
  await expect(page.getByTestId('contraction-return-accept')).toBeVisible();
  const repeatDeclines: string[] = [];
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      new URL(request.url()).pathname === '/metta-return/offer/dismiss'
    ) {
      repeatDeclines.push(request.url());
    }
  });
  await page.getByTestId('contraction-dismiss').click();
  await expect(page.getByTestId('contraction-reflection')).toHaveCount(0);
  await readReturnState(page.request, tokenA);
  expect(repeatDeclines).toHaveLength(0);
  expect(await readReturnState(page.request, tokenA)).toMatchObject({
    offer_episode: beforeA.offer_episode,
    offer_dismissed: true,
    arc: null,
  });
  await logOutOfReturnAccount(page);
  await logIn(page, b);
  await openFreshResonance(page, tokenB);
  await expect(page.getByTestId('contraction-return-accept')).toBeVisible();
  expect(await readReturnState(page.request, tokenB)).toMatchObject({
    offer_episode: beforeB.offer_episode,
    offer_dismissed: false,
    arc: null,
  });
});
