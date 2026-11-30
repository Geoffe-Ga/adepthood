/* eslint-env jest */
/* global describe, test, expect */
import {
  BASE_VAULT_GAP_MS,
  MAX_VAULT_GAP_MS,
  PASS_RUNNING_GAP_MS,
  PAUSE_AFTER_STRAINED_ANSWERS,
  SLOW_VAULT_ANSWER_MS,
  createVaultBackpressure,
  vaultSignalFor,
} from '../seedBackpressure';

/**
 * #3853: the run's reading of its vault, driven by a hand-held clock. Every
 * decision is a pure function of the answers seen, so nothing here waits.
 */

function clocked(): { now: { at: number }; clock: () => number } {
  const now = { at: 0 };
  return { now, clock: () => now.at };
}

describe('the gap between sends', () => {
  test('is nothing while every answer is prompt', () => {
    const { clock } = clocked();
    const bp = createVaultBackpressure(clock);
    expect(bp.delayMs()).toBe(0);
    bp.observe('healthy', false);
    expect(bp.delayMs()).toBe(0);
  });

  test('widens on a slow answer, doubling up to the cap', () => {
    const { clock } = clocked();
    const bp = createVaultBackpressure(clock);
    bp.observe('slow', false);
    expect(bp.delayMs()).toBe(BASE_VAULT_GAP_MS);
    bp.observe('slow', false);
    expect(bp.delayMs()).toBe(2 * BASE_VAULT_GAP_MS);
    for (let step = 0; step < 10; step += 1) bp.observe('slow', false);
    expect(bp.delayMs()).toBe(MAX_VAULT_GAP_MS);
    expect(bp.phase()).toBe('flowing');
  });

  test('is measured from the last answer, so time already passed counts', () => {
    const { now, clock } = clocked();
    const bp = createVaultBackpressure(clock);
    bp.observe('slow', false);
    now.at = BASE_VAULT_GAP_MS - 1;
    expect(bp.delayMs()).toBe(1);
    now.at = BASE_VAULT_GAP_MS;
    expect(bp.delayMs()).toBe(0);
  });

  test('recovers gradually: halving per prompt answer, then nothing', () => {
    const { clock } = clocked();
    const bp = createVaultBackpressure(clock);
    for (let step = 0; step < 10; step += 1) bp.observe('slow', false);
    const seen: number[] = [];
    for (let step = 0; step < 4; step += 1) {
      bp.observe('healthy', false);
      seen.push(bp.delayMs());
    }
    expect(seen).toEqual([MAX_VAULT_GAP_MS / 2, MAX_VAULT_GAP_MS / 4, MAX_VAULT_GAP_MS / 8, 0]);
  });

  test('never drops below the floor while a pass is going over the vault', () => {
    const { clock } = clocked();
    const bp = createVaultBackpressure(clock);
    bp.observe('healthy', true);
    expect(bp.delayMs()).toBe(PASS_RUNNING_GAP_MS);
    bp.observe('healthy', false);
    expect(bp.delayMs()).toBe(0);
  });
});

describe('the pause', () => {
  test('comes only after strained answers in a row, and a prompt one breaks the streak', () => {
    const { clock } = clocked();
    const bp = createVaultBackpressure(clock);
    for (let step = 1; step < PAUSE_AFTER_STRAINED_ANSWERS; step += 1)
      bp.observe('strained', false);
    bp.observe('healthy', false);
    for (let step = 1; step < PAUSE_AFTER_STRAINED_ANSWERS; step += 1)
      bp.observe('strained', false);
    expect(bp.phase()).toBe('flowing');
    bp.observe('strained', false);
    expect(bp.phase()).toBe('paused');
  });

  test('a slow answer that came breaks the streak too, so a long upload never pauses it (#3858)', () => {
    const { clock } = clocked();
    const bp = createVaultBackpressure(clock);
    for (let step = 1; step < PAUSE_AFTER_STRAINED_ANSWERS; step += 1)
      bp.observe('strained', false);
    // A split part that took minutes to ingest, and landed.
    const longLanding = vaultSignalFor('ingested', 4 * 60 * 1_000);
    expect(longLanding).toBe('slow');
    bp.observe('slow', false);
    for (let step = 1; step < PAUSE_AFTER_STRAINED_ANSWERS; step += 1)
      bp.observe('strained', false);
    expect(bp.phase()).toBe('flowing');
  });

  test('resumes at the widest gap, so the pace comes back gradually', () => {
    const { clock } = clocked();
    const bp = createVaultBackpressure(clock);
    for (let step = 0; step < PAUSE_AFTER_STRAINED_ANSWERS; step += 1)
      bp.observe('strained', false);
    bp.resume();
    expect(bp.phase()).toBe('flowing');
    expect(bp.delayMs()).toBe(MAX_VAULT_GAP_MS);
  });

  test('stops for now when told, and a new run forgets all of it', () => {
    const { clock } = clocked();
    const bp = createVaultBackpressure(clock);
    for (let step = 0; step < PAUSE_AFTER_STRAINED_ANSWERS; step += 1)
      bp.observe('strained', false);
    bp.stop();
    expect(bp.phase()).toBe('stopped');
    bp.reset();
    expect(bp.phase()).toBe('flowing');
    expect(bp.delayMs()).toBe(0);
  });
});

describe('what an answer says about the vault', () => {
  test.each([
    ['vault_unresponsive', 0, 'strained'],
    ['ingested', SLOW_VAULT_ANSWER_MS + 1, 'slow'],
    ['ingested', SLOW_VAULT_ANSWER_MS, 'healthy'],
    ['degraded', 0, 'healthy'],
  ])('%s after %ims reads as %s', (status, elapsed, signal) => {
    expect(vaultSignalFor(status, elapsed)).toBe(signal);
  });

  test.each(['vault_busy', 'rate_limited'])(
    '%s is not read: its own named wait already paces it',
    (status) => {
      expect(vaultSignalFor(status, SLOW_VAULT_ANSWER_MS + 1)).toBeNull();
    },
  );
});
