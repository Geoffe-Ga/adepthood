import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  expect,
  test,
  type APIRequestContext,
  type Locator,
  type Page,
  type Route,
} from '@playwright/test';

import {
  askForResonance,
  backendUrl,
  bearer,
  frontendUrl,
  isoDaysAgo,
  openHabits,
  openJournal,
  openPrompts,
  readReturnState,
  reachReturnEligibility,
  signUp,
  tokenFor,
} from './journalHabitsBrowserSupport';

// A routed read can still be awaiting `route.fetch()` when the test ends, and
// that fetch then rejects with "Test ended" outside any test (#3481). Unroute
// first so a straggler's late error is dropped rather than failing the run.
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

/**
 * #3953: the habit triage asked on entering the Return -- Keep, Rest, Let go or
 * Re-weigh later for every unlocked habit -- in both places it lives.
 *
 * On the Journal shelf it follows beginning a Return and must survive a
 * same-account token renewal with the person's half-made choice (#3374).
 * `useReturnScope` mints a new staleness fence every time `AuthContext` rotates
 * the JWT; the triage's visibility is the server's word (`arc.triage`), so a
 * renewal re-reads it rather than closing the card. Jest pins the hook and the
 * mounted stack against controlled credentials
 * (`useMettaReturnOwnership.test.tsx`, `ReturnStackTokenRenewal.test.tsx`);
 * only the browser can show the real `AuthContext` renewal reaching the real
 * shelf.
 *
 * The renewal is the production proactive one, not a stub: the page clock
 * jumps past the token's sliding-renewal deadline, the app's own timer issues
 * `POST /auth/refresh`, and the live server rotates the token. The response is
 * held only while the page clock is set back to the present, so the fresh
 * token is not immediately judged due again by a clock still running two weeks
 * ahead of the server that minted it.
 *
 * On the Habits screen the same card opens in a sheet, "Not now" sets it aside
 * to a quiet notice, and once the Return has ended the habits marked
 * "Re-weigh later" open in the re-weigh sheet, whose save reaches the server.
 */

/** Past the sliding-renewal point of the backend's 30-day token: half, plus a margin. */
const PAST_RENEWAL_DEADLINE_MS = (15 * 24 * 60 + 5) * 60 * 1000;

/** Long enough ago that the quiet foundation names a contraction (the window is 14 days). */
const QUIET_FOUNDATION_DAYS = 30;

const OK = 200;
const CREATED = 201;
const RETURN_OFFER_TITLE = 'The Return is open to you';
const KEPT_HABIT = 'Morning sit';
const RESTED_HABIT = 'Evening stillness';
const REWEIGHED_COST = 3;

/**
 * The Journal shelf the person is looking at. Opening an entry and closing it
 * can leave an earlier shelf mounted behind the visible one, each with its own
 * Return surface, so every Return locator is scoped to what is on screen.
 */
function shown(page: Page, testId: string): Locator {
  return page.getByTestId(testId).filter({ visible: true });
}

/**
 * The Return's arc card on Prompts. The Journal landing carries the same card
 * as its hero while an arc runs (#3971), and the Journal stays mounted beneath
 * Prompts, so the card is read inside Prompts alone.
 */
function arcOnPrompts(page: Page, testId: string): Locator {
  return shown(page, 'journal-notification-center').getByTestId(testId);
}

async function seedRevealedHabit(
  request: APIRequestContext,
  token: string,
  name: string,
): Promise<number> {
  const response = await request.post(`${backendUrl()}/habits/`, {
    headers: bearer(token),
    data: {
      name,
      icon: '★',
      start_date: isoDaysAgo(QUIET_FOUNDATION_DAYS),
      energy_cost: 2,
      energy_return: 4,
      revealed: true,
    },
  });
  expect(response.status()).toBe(OK);
  return ((await response.json()) as { id: number }).id;
}

async function seedFinishedEntry(request: APIRequestContext, token: string): Promise<number> {
  const created = await request.post(`${backendUrl()}/journal/`, {
    headers: bearer(token),
    data: {
      title: 'A quiet fortnight',
      message: 'The willow bent all night and did not break. I slept badly and woke grateful.',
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

interface Arranged {
  token: string;
  restedId: number;
}

/** Raise the contraction through a real resonance pass, then begin the Return on the shelf. */
async function beginReturnOnShelf(page: Page, prefix: string): Promise<Arranged> {
  const email = await signUp(page, prefix);
  const token = await tokenFor(page.request, email);
  await reachReturnEligibility(page.request, token, email);
  await seedRevealedHabit(page.request, token, KEPT_HABIT);
  const restedId = await seedRevealedHabit(page.request, token, RESTED_HABIT);
  const entryId = await seedFinishedEntry(page.request, token);
  await page.goto(`${frontendUrl()}/journal`);
  await page.reload();
  await page.getByTestId(`journal-shelf-open-${String(entryId)}`).click();
  await askForResonance(page);
  await expect(page.getByTestId('contraction-reflection-title')).toHaveText(RETURN_OFFER_TITLE);
  await page.getByTestId('journal-close-entry').click();
  await openPrompts(page);
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/metta-return/arc',
  );
  await shown(page, 'return-offer-accept').click();
  expect((await started).status()).toBe(CREATED);
  await expect(shown(page, `return-triage-habit-${String(restedId)}`)).toBeVisible();
  return { token, restedId };
}

/**
 * Let the app's own proactive timer renew the session, and return the token the
 * live server minted for it.
 */
async function renewSameAccountToken(page: Page): Promise<string> {
  const present = await page.evaluate(() => Date.now());
  let release = (): void => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const minted: string[] = [];
  const reads: Promise<unknown> = page.waitForRequest(
    (request) =>
      request.method() === 'GET' &&
      new URL(request.url()).pathname === '/metta-return' &&
      minted.length === 1 &&
      request.headers().authorization === `Bearer ${minted[0]}`,
  );
  const held = new Promise<void>((arrived) => {
    void page.route('**/auth/refresh', async (route: Route) => {
      arrived();
      await released;
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      minted.push(((await response.json()) as { token: string }).token);
      await route.fulfill({ response });
    });
  });
  await page.clock.fastForward(PAST_RENEWAL_DEADLINE_MS);
  await held;
  await page.clock.setSystemTime(present);
  release();
  // The renewed credential is in use once the Return surface re-reads with it.
  await reads;
  await page.unroute('**/auth/refresh');
  return minted[0] ?? '';
}

const ARTIFACTS = join(process.cwd(), 'e2e/artifacts/return-habit-triage-3953');

/** Frame the screen with ``testId`` scrolled to the top, for the pixel check. */
async function capture(page: Page, testId: string, name: string): Promise<void> {
  mkdirSync(ARTIFACTS, { recursive: true });
  await shown(page, testId).evaluate((node) => node.scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: join(ARTIFACTS, `${name}.png`), animations: 'disabled' });
}

/** Double the card's own rendered text and prove no glyph leaves the card. */
async function enlargeTriageText(page: Page): Promise<void> {
  const card = shown(page, 'return-triage-card');
  const overflow = await card.evaluate((root) => {
    const texts = Array.from(root.querySelectorAll<HTMLElement>('[dir="auto"]')).filter((node) =>
      node.textContent?.trim(),
    );
    for (const node of texts) {
      const style = getComputedStyle(node);
      const line = Number.parseFloat(style.lineHeight);
      node.style.fontSize = `${Number.parseFloat(style.fontSize) * 2}px`;
      node.style.lineHeight = Number.isFinite(line) ? `${line * 2}px` : '1.5';
    }
    const bounds = root.getBoundingClientRect();
    return texts
      .flatMap((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return Array.from(range.getClientRects());
      })
      .filter((box) => box.left < bounds.left - 1 || box.right > bounds.right + 1)
      .map((box) => `${String(box.left)}..${String(box.right)}`);
  });
  expect(overflow).toEqual([]);
}

test.beforeEach(async ({ page }) => {
  await page.clock.install();
});

/** The triage the card sends, as the wire carries it. */
function triagePosted(page: Page) {
  return page.waitForRequest(
    (request) =>
      request.method() === 'POST' && new URL(request.url()).pathname === '/metta-return/arc/triage',
  );
}

async function listHabitIds(request: APIRequestContext, token: string): Promise<number[]> {
  const response = await request.get(`${backendUrl()}/habits/`, { headers: bearer(token) });
  expect(response.status()).toBe(OK);
  return ((await response.json()) as { id: number }[]).map((row) => row.id);
}

for (const width of [390, 1280]) {
  test(`a same-account renewal keeps the triage choice open and sends it with the renewed token at ${String(width)}`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width, height: 844 });
    const { token, restedId } = await beginReturnOnShelf(page, `return-triage-renewal-${width}`);
    const letGo = shown(page, `return-triage-${String(restedId)}-letGo`);
    // Keep is the default; the chosen chip is the card's own record of the
    // half-made choice, so a remount would put it back on Keep.
    await expect(shown(page, `return-triage-${String(restedId)}-keep`)).toBeChecked();
    await letGo.click();
    await expect(letGo).toBeChecked();
    await capture(page, 'return-triage-card', `shelf-${String(width)}-chosen`);

    const renewed = await renewSameAccountToken(page);
    expect(renewed).not.toBe('');
    expect(renewed).not.toBe(token);

    await expect(shown(page, 'return-triage-card')).toBeVisible();
    await expect(letGo).toBeChecked();
    // The triage is offered above the arc, never in its place: the sit stays reachable (#3949).
    await expect(arcOnPrompts(page, 'return-arc-begin-session')).toBeVisible();
    await capture(page, 'return-triage-card', `shelf-${String(width)}-after-renewal`);
    await enlargeTriageText(page);
    await capture(page, 'return-triage-card', `shelf-${String(width)}-after-renewal-200-text`);

    const posting = triagePosted(page);
    await shown(page, 'return-triage-done').click();
    const posted = await posting;
    expect(posted.headers().authorization).toBe(`Bearer ${renewed}`);
    expect(posted.postDataJSON()).toEqual({ lock: [], let_go: [restedId], rescore: [] });
    await expect(arcOnPrompts(page, 'return-arc-card')).toBeVisible();
    await expect(shown(page, 'return-triage-card')).toHaveCount(0);
    const after = await readReturnState(page.request, token);
    expect(after.arc?.triage).toBe('answered');
    // Let go is a soft archive: gone from the list, its history kept.
    expect(await listHabitIds(page.request, token)).not.toContain(restedId);
  });
}

test('"Not now" still sets the triage aside after a same-account renewal', async ({ page }) => {
  test.setTimeout(90_000);
  const triages: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/metta-return/arc/triage') {
      triages.push(request.url());
    }
  });
  const { token } = await beginReturnOnShelf(page, 'return-triage-renewal-defer');
  await renewSameAccountToken(page);
  await expect(shown(page, 'return-triage-card')).toBeVisible();
  await shown(page, 'return-triage-defer').click();
  await expect(arcOnPrompts(page, 'return-arc-card')).toBeVisible();
  await expect(shown(page, 'return-triage-card')).toHaveCount(0);
  expect(triages).toHaveLength(0);
  await expect
    .poll(async () => (await readReturnState(page.request, token)).arc?.triage)
    .toBe('deferred');
});

/** Begin a Return over the wire for an eligible account holding two unlocked habits. */
async function beginReturnWithHabits(
  page: Page,
  prefix: string,
): Promise<{ token: string; keptId: number; restedId: number }> {
  const email = await signUp(page, prefix);
  const token = await tokenFor(page.request, email);
  await reachReturnEligibility(page.request, token, email);
  const keptId = await seedRevealedHabit(page.request, token, KEPT_HABIT);
  const restedId = await seedRevealedHabit(page.request, token, RESTED_HABIT);
  const started = await page.request.post(`${backendUrl()}/metta-return/arc`, {
    headers: bearer(token),
  });
  expect(started.status()).toBe(CREATED);
  await page.goto(`${frontendUrl()}/journal`);
  await page.reload();
  await openHabits(page);
  return { token, keptId, restedId };
}

for (const width of [390, 1280]) {
  test(`the Habits screen asks the triage, sets it aside, and re-weighs once the Return ends at ${String(width)}`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: 844 });
    const { token, keptId, restedId } = await beginReturnWithHabits(
      page,
      `return-triage-habits-${width}`,
    );
    const sheet = shown(page, 'return-habits-triage-sheet');
    await expect(shown(page, `return-triage-habit-${String(restedId)}`)).toBeVisible();
    await capture(page, 'return-triage-card', `habits-${String(width)}-triage-sheet`);

    // Not now: closed on every device, offered back by a quiet notice only.
    await shown(page, 'return-triage-defer').click();
    await expect(sheet).toHaveCount(0);
    await expect(shown(page, 'return-habits-triage-notice')).toBeVisible();
    await capture(page, 'return-habits-triage-notice', `habits-${String(width)}-triage-notice`);
    await expect
      .poll(async () => (await readReturnState(page.request, token)).arc?.triage)
      .toBe('deferred');

    await shown(page, 'return-habits-triage-open').click();
    await shown(page, `return-triage-${String(keptId)}-rescore`).click();
    await shown(page, `return-triage-${String(restedId)}-lock`).click();
    const posting = triagePosted(page);
    await shown(page, 'return-triage-done').click();
    expect((await posting).postDataJSON()).toEqual({
      lock: [restedId],
      let_go: [],
      rescore: [keptId],
    });
    await expect(shown(page, 'return-triage-card')).toHaveCount(0);
    await expect(shown(page, 'return-habits-triage-notice')).toHaveCount(0);
    const answered = await readReturnState(page.request, token);
    expect(answered.rescore_habit_ids).toEqual([keptId]);
    expect(answered.released_habits.map((row) => row.habit_id)).toEqual([restedId]);
    // While the Return runs, the re-weigh waits.
    await expect(shown(page, 'return-rescore-sheet')).toHaveCount(0);

    const left = await page.request.post(`${backendUrl()}/metta-return/arc/leave`, {
      headers: bearer(token),
    });
    expect(left.status()).toBe(OK);
    // Coming back to the screen re-reads the Return and finds it ended.
    await openJournal(page);
    await openHabits(page);
    await expect(shown(page, `return-rescore-habit-${String(keptId)}`)).toBeVisible();
    await expect(shown(page, `return-rescore-habit-${String(restedId)}`)).toHaveCount(0);
    await capture(page, 'return-rescore-card', `habits-${String(width)}-rescore-sheet`);

    const cost = shown(page, `return-rescore-${String(keptId)}-cost`);
    await cost.fill(String(REWEIGHED_COST));
    await cost.blur();
    const settling = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/metta-return/rescore/settle',
    );
    await shown(page, 'return-rescore-save').click();
    const settled = await settling;
    expect(settled.status()).toBe(OK);
    expect(settled.request().postDataJSON()).toEqual({ habit_ids: [keptId] });
    await expect(shown(page, 'return-rescore-sheet')).toHaveCount(0);
    await expect(shown(page, 'return-habits-rescore-notice')).toHaveCount(0);
    expect((await readReturnState(page.request, token)).rescore_habit_ids).toEqual([]);
    await expect
      .poll(async () => {
        const habit = await page.request.get(`${backendUrl()}/habits/${String(keptId)}`, {
          headers: bearer(token),
        });
        return ((await habit.json()) as { energy_cost: number }).energy_cost;
      })
      .toBe(REWEIGHED_COST);
  });
}
