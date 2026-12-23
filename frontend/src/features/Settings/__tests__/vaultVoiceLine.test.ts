/* eslint-env jest */
/* global describe, test, expect */
import {
  passAction,
  passLine,
  passStageLabel,
  passStatusLabel,
  PRAXIS_STAGE,
  type PassSummary,
} from '../vaultDashboardCopy';
import {
  isLadderStage,
  passSummary,
  passTableRows,
  praxisPass,
  stageRunsShown,
} from '../vaultDashboardModel';

import { VAULT_PIPELINE_STAGES } from '@/api/schemas';
import { pipelineAnswer, stageRun } from '@/testing/vaultPipelineFixtures';

/**
 * The Voice line on "Your vault" (#3816): what the vault's voice pass did,
 * shown only when a voice pass is recorded. A vault that does not offer the
 * model-judged pass records none, so it has no Voice line -- never a
 * placeholder, never a stand-in.
 */

const SAMPLES_WRITTEN = 37;
const A_BIG_COUNT = 13144;
/** The status column's width at 360px, as the stage table holds every row to. */
const STATUS_MAX_CHARS = 13;
/** A finished row's status, with the button's column too, at 360px. */
const DONE_STATUS_MAX_CHARS = 22;
const A_LARGEST_COUNT = 999999;

const voiced = (outcome = 'completed', overrides = {}) =>
  stageRun({ stage: 'voice', outcome, emitted: SAMPLES_WRITTEN, ...overrides });

function row(state: PassSummary['state'], emitted = 0): PassSummary {
  return { stage: 'voice', state, emitted, failureCode: null };
}

describe('the Voice line', () => {
  test('reads what the pass wrote, in register samples', () => {
    expect(passLine(row('done', SAMPLES_WRITTEN))).toBe('Voice ✓ · 37 register samples');
    expect(passLine(row('done', 1))).toBe('Voice ✓ · 1 register sample');
    expect(passLine(row('done', 0))).toBe('Voice ✓');
  });

  test('says it in a few words in the status column', () => {
    expect(passStatusLabel(row('done', SAMPLES_WRITTEN))).toBe('Done · 37 samples');
    expect(passStatusLabel(row('done', 1))).toBe('Done · 1 sample');
    expect(passStatusLabel(row('done', A_LARGEST_COUNT)).length).toBeLessThanOrEqual(
      DONE_STATUS_MAX_CHARS,
    );
    expect(passStatusLabel(row('running', A_BIG_COUNT))).toBe('Running');
    expect(passStatusLabel(row('running')).length).toBeLessThanOrEqual(STATUS_MAX_CHARS);
  });

  test('is named in words, and is a rung its row’s button may run', () => {
    expect(passStageLabel('voice')).toBe('Voice');
    expect(isLadderStage('voice')).toBe(true);
    expect(VAULT_PIPELINE_STAGES).toContain('voice');
  });
});

describe('where the Voice line sits', () => {
  test('after Classified and what it read for praxis, ahead of the linkers', () => {
    const runs = [
      stageRun({ stage: 'eddies', outcome: 'completed' }),
      voiced(),
      stageRun({ stage: 'classify', outcome: 'completed', emitted: 412, praxis_marked: 9 }),
    ];

    const rows = passTableRows(passSummary(runs, []), praxisPass(runs));

    expect(rows.map((each) => [each.stage, each.state])).toEqual([
      ['classify', 'done'],
      [PRAXIS_STAGE, 'done'],
      ['voice', 'done'],
      ['embeddings', 'unrun'],
      ['eddies', 'done'],
      ['threads', 'unrun'],
    ]);
  });

  test('is no row at all while no voice pass is recorded: no placeholder, no stand-in', () => {
    const rows = passTableRows(
      passSummary([stageRun({ stage: 'classify', outcome: 'completed' })], []),
    );

    expect(rows.map((each) => each.stage)).toEqual(['classify', 'embeddings', 'eddies', 'threads']);
    expect(rows.some((each) => each.stage === 'voice')).toBe(false);
  });

  test('shows the newest voice pass, not an older one', () => {
    const [newest] = passSummary([voiced('queued'), voiced('completed')], []);

    expect(newest).toEqual(row('running', SAMPLES_WRITTEN));
  });
});

describe('a voice pass that did not land', () => {
  // The voice pass spends the owner's own key, as classification does (ADR
  // 0009, amendment 2026-12-22), so one no model could run asks for that key:
  // never "can't do this yet", never a stand-in.
  test('for want of a model asks for the owner’s AI key, with a Retry that can use it', () => {
    const [failed] = passSummary(
      [voiced('failed', { failure_code: 'inference_unavailable', emitted: 0 })],
      [],
    );

    expect(failed).toEqual({
      stage: 'voice',
      state: 'waitingForAi',
      emitted: 0,
      failureCode: 'inference_unavailable',
    });
    expect(passLine(failed as PassSummary)).toBe(
      'Voice — Waiting for AI: add your own AI key in Settings, or use it when you press Retry.',
    );
    expect(passStatusLabel(failed as PassSummary)).toBe('Awaiting AI');
    expect(passAction('waitingForAi')).toBe('retry');
  });

  test('with its key turned down says so and asks for a new one', () => {
    const [failed] = passSummary(
      [voiced('failed', { failure_code: 'request_key_rejected', emitted: 0 })],
      [],
    );

    expect(failed?.state).toBe('unfinished');
    expect(passLine(failed as PassSummary)).toBe(
      "Voice — didn't finish: your AI provider turned down your key, so add a new one in Settings.",
    );
    expect(passAction('unfinished')).toBe('retry');
  });

  test('for any other reason offers a Retry and says why', () => {
    const [failed] = passSummary([voiced('failed', { failure_code: 'busy', emitted: 0 })], []);

    expect(failed?.state).toBe('unfinished');
    expect(passAction('unfinished')).toBe('retry');
    expect(passLine(failed as PassSummary)).toBe(
      "Voice — didn't finish: your Corpus was busy, so it will try again.",
    );
  });
});

describe('a vault that no longer offers voice', () => {
  const runs = [voiced(), stageRun({ stage: 'classify', outcome: 'completed' })];

  test('has its recorded Voice line hidden', () => {
    const shown = stageRunsShown(pipelineAnswer({ stage_runs: runs, voice_offered: false }));

    expect(shown.map((run) => run.stage)).toEqual(['classify']);
    expect(passTableRows(passSummary(shown, [])).some((each) => each.stage === 'voice')).toBe(
      false,
    );
  });

  test('keeps it while the vault offers voice, or could not be heard', () => {
    for (const offered of [true, null]) {
      const shown = stageRunsShown(pipelineAnswer({ stage_runs: runs, voice_offered: offered }));

      expect(shown).toEqual(runs);
    }
  });
});
