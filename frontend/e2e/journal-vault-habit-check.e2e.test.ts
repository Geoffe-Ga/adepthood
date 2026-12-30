import { describe, afterAll, beforeAll, expect, it } from '@jest/globals';

import { readLaneState } from './laneState';

import {
  auth,
  completionSuggestions,
  habits,
  journal,
  resonance,
  setTokenGetter,
  type CompletionSuggestion,
} from '@/api';

/**
 * A vault-bound writer's page marks off a habit, across real sockets (#4159).
 *
 * The lane's vault owner may have their writing read by their own vault and by
 * nothing else (#3061), so before this the page below was never checked: no
 * offer, and no word that nothing had looked. Creek's `completion-checks`
 * (contract 0.66) lets the vault do the checking. The isolated Creek contract
 * process is opt-in for it, as an updated vault is, and answers Creek's own
 * published cell: "I drank 64 oz of water yesterday".
 *
 * What only this lane can show: the production `HttpCreekVaultClient` negotiates
 * 0.66 and sends the published body, the vault's hit survives anchoring against
 * the stored page, the production client's schema admits the offer, and one tap
 * logs 64 oz on yesterday's page of the habit rather than the goal's target today.
 */

const HTTP_OK = 200;
const MS_PER_DAY = 86_400_000;
const ISO_DATE_LENGTH = 10;
const DAYS_TRACKED = 7;
const OUNCES = 64;
const COMPLETION_CHECKS_PATH = '/v1/completion-checks';
const WATER_QUOTE = 'I drank 64 oz of water yesterday';
const PAGE = `The cedar held the rain all night. ${WATER_QUOTE}, and slept well for it.`;

const lane = readLaneState();

function daysBefore(moment: string | number, days: number): string {
  const at = new Date(moment).getTime() - days * MS_PER_DAY;
  return new Date(at).toISOString().slice(0, ISO_DATE_LENGTH);
}

async function vaultLane(method: 'GET' | 'POST', path: string): Promise<unknown> {
  if (lane === null) throw new Error('globalSetup recorded no lane state');
  const response = await fetch(`${lane.vaultUrl}/__lane/${path}`, {
    method,
    headers: { Authorization: `Bearer ${lane.vaultApiKey}` },
  });
  if (response.status !== HTTP_OK) {
    throw new Error(`the lane's vault answered ${path} with ${response.status}`);
  }
  return response.json();
}

async function checksReceived(): Promise<number> {
  const { received } = (await vaultLane('GET', 'uploads')) as { received: { path: string }[] };
  return received.filter((call) => call.path === COMPLETION_CHECKS_PATH).length;
}

describe("a page's completed habit, found by the writer's own vault", () => {
  let habitId = 0;
  let entryId = 0;
  let yesterday = '';
  let offer: CompletionSuggestion | undefined;

  beforeAll(async () => {
    if (lane === null) throw new Error('globalSetup recorded no lane state');
    const session = await auth.login({
      email: lane.vaultOwnerEmail,
      password: lane.vaultOwnerPassword,
    });
    setTokenGetter(() => session.token);
    const water = await habits.create({
      name: 'Water',
      icon: '\u{1F4A7}',
      start_date: daysBefore(Date.now(), DAYS_TRACKED),
      energy_cost: 1,
      energy_return: 2,
      stage: 'Beige',
      sort_order: 0,
      revealed: true,
    });
    habitId = water.id;
    // Counted in ounces the way the writer sets it, by editing the goal's unit.
    await habits.updateGoalUnits(habitId, {
      target_unit: 'oz',
      frequency: 1,
      frequency_unit: 'per_day',
    });
    const entry = await journal.create({ message: PAGE, classification: 'personal' });
    entryId = entry.id;
    // Read off the page itself, so a run that crosses midnight means the same day.
    yesterday = daysBefore(entry.timestamp, 1);
  });

  afterAll(async () => {
    // The owner is shared, so neither the habit nor the opt-in may outlive this journey.
    await vaultLane('POST', 'withdraw-completion-checks');
    if (habitId !== 0) await habits.delete(habitId);
    setTokenGetter(null);
  });

  it('says nothing was checked while the vault is too old to check', async () => {
    const before = await checksReceived();

    expect(await completionSuggestions.detect(entryId)).toEqual({ items: [], checked: false });

    expect(await checksReceived()).toBe(before);
  });

  it('offers the habit, the amount and the day once the vault can check', async () => {
    await vaultLane('POST', 'advertise-completion-checks');
    const before = await checksReceived();

    const pass = await resonance.generate(entryId);

    expect(await checksReceived()).toBe(before + 1);
    expect(pass.suggestions).toHaveLength(1);
    offer = pass.suggestions[0];
    expect(offer?.label).toBe(WATER_QUOTE);
    expect(offer?.completed_units).toBe(OUNCES);
    expect(offer?.completed_on).toBe(yesterday);
  });

  it('logs that amount on that day when the writer accepts', async () => {
    if (offer === undefined) throw new Error('the vault offered nothing to accept');

    await completionSuggestions.accept(offer.id);

    const water = (await habits.listAll()).find((habit) => habit.id === habitId);
    const logged = (water?.goals ?? []).flatMap((goal) => goal.completions ?? []);
    expect(logged.map((completion) => completion.completed_units)).toEqual([OUNCES]);
    const [settled] = (await completionSuggestions.list(entryId)).items;
    expect(settled?.status).toBe('accepted');
    expect(settled?.logged_on).toBe(yesterday);
  });
});
