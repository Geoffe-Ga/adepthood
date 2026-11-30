/* eslint-env jest */
/* global describe, test, expect */
import {
  passAction,
  passActionAccessibilityLabel,
  passActionLabel,
  passLine,
  passStageLabel,
  passStatusLabel,
  STAGE_RUN_ALREADY_GOING,
  STAGE_RUN_CANNOT,
  STAGE_RUN_FAILED,
  STAGE_RUN_SEED_ACTIVE,
  STAGE_RUN_TOO_SOON,
  STAGE_RUN_UNREACHABLE,
  STAGE_RUN_WAITING,
  stageRunRefusalLine,
  type PassState,
  type PassSummary,
} from '../vaultDashboardCopy';
import { isLadderStage, passSummary, passTableRows } from '../vaultDashboardModel';

import { VAULT_PIPELINE_STAGES } from '@/api/schemas';
import { stageRun } from '@/testing/vaultPipelineFixtures';

/**
 * The words and rows of the stage table on the Corpus dashboard: one row per
 * stage, every string short enough for one line at phone width, a button only
 * where a stage is short of done, and one short line for each refusal.
 */

const STATES: readonly PassState[] = [
  'done',
  'partly',
  'running',
  'unfinished',
  'waitingForAi',
  'unconfirmed',
  'deferred',
  'unrun',
];

/** A snake_case wire token: nothing on the screen may look like one. */
const TOKEN_SHAPE = /[a-z]_[a-z]/u;
/** The longest a status may be and still sit beside its stage's name and button at 360px. */
const STATUS_MAX_CHARS = 13;
/** The longest a line under the table may be and still fit one line at 360px. */
const NOTE_MAX_CHARS = 50;
const A_BIG_COUNT = 13144;

function pass(state: PassState, emitted = 0, stage = 'embeddings'): PassSummary {
  return { stage, state, emitted, failureCode: null };
}

describe('a row’s status', () => {
  test.each(STATES)('%s is a word or two, never a sentence or a token', (state) => {
    const label = passStatusLabel(pass(state));

    expect(label.length).toBeGreaterThan(0);
    expect(label.length).toBeLessThanOrEqual(STATUS_MAX_CHARS);
    expect(label).not.toMatch(TOKEN_SHAPE);
    expect(label).not.toMatch(/[.—]/u);
  });

  test('each state reads in its own words', () => {
    expect(STATES.map((state) => passStatusLabel(pass(state)))).toEqual([
      'Done',
      'Partly done',
      'Running',
      "Didn't finish",
      'Awaiting AI',
      'Unknown',
      'Waiting',
      'Not run yet',
    ]);
  });

  test('a finished stage carries what it made, grouped', () => {
    expect(passStatusLabel(pass('done', A_BIG_COUNT))).toBe('Done · 13,144');
    expect(passStatusLabel(pass('done', 0))).toBe('Done');
  });

  test('only a finished stage shows a count: a running one is not a tally', () => {
    expect(passStatusLabel(pass('running', A_BIG_COUNT))).toBe('Running');
  });

  test('the whole sentence is still there to be spoken, for a stage that has not run too', () => {
    expect(passLine(pass('unrun', 0, 'threads'))).toBe("Threads — hasn't run yet");
    expect(passLine(pass('unconfirmed', 0, 'eddies'))).toBe(
      "Eddies — may have finished; your Corpus didn't say",
    );
  });
});

describe('a row’s button', () => {
  test.each([
    ['unfinished', 'retry'],
    ['partly', 'complete'],
    ['unconfirmed', 'complete'],
    ['deferred', 'complete'],
    ['unrun', 'complete'],
    ['done', null],
    ['running', null],
  ] as const)('%s offers %s', (state, action) => {
    expect(passAction(state)).toBe(action);
  });

  test('is one word, and its spoken name says which row it is on', () => {
    expect(passActionLabel('retry')).toBe('Retry');
    expect(passActionLabel('complete')).toBe('Complete');
    expect(passActionAccessibilityLabel('retry', 'embeddings')).toBe('Retry: Linked by meaning');
    expect(passActionAccessibilityLabel('complete', 'threads')).toBe('Complete: Threads');
  });
});

describe('a stage’s name', () => {
  test.each(VAULT_PIPELINE_STAGES)('%s is named in words', (stage) => {
    expect(passStageLabel(stage)).not.toMatch(TOKEN_SHAPE);
    expect(passStageLabel(stage)).not.toBe(stage);
  });

  test('a stage this app has no name for still reads as words', () => {
    expect(passStageLabel('brand_new')).toBe('Another pass');
  });
});

describe('a press the server refused', () => {
  test.each([
    [429, 'rate_limit_exceeded', STAGE_RUN_TOO_SOON],
    [409, 'pipeline_already_running', STAGE_RUN_ALREADY_GOING],
    [409, 'stage_waiting_on_earlier', STAGE_RUN_WAITING],
    [409, 'seed_run_active', STAGE_RUN_SEED_ACTIVE],
    [409, 'vault_not_connected', STAGE_RUN_CANNOT],
    [409, 'pipeline_unsupported', STAGE_RUN_CANNOT],
    [503, 'vault_unavailable', STAGE_RUN_UNREACHABLE],
    [500, 'internal_error', STAGE_RUN_FAILED],
    [409, 'something_new', STAGE_RUN_FAILED],
  ])('%i %s reads as one short line', (status, detail, line) => {
    const said = stageRunRefusalLine(status, detail);

    expect(said).toBe(line);
    expect(said.length).toBeLessThanOrEqual(NOTE_MAX_CHARS);
    expect(said).not.toMatch(TOKEN_SHAPE);
    expect(said).not.toContain(detail);
  });

  test('a stage that waits on an earlier one says so, not "try again"', () => {
    expect(STAGE_RUN_WAITING).toMatch(/earlier/u);
    expect(STAGE_RUN_WAITING).not.toMatch(/try again/iu);
  });
});

describe('a stage no model could run', () => {
  const noModel = stageRun({
    stage: 'classify',
    outcome: 'failed',
    failure_code: 'inference_unavailable',
    emitted: 0,
  });

  test.each(['classify', 'embeddings', 'eddies', 'threads'])(
    'reads as waiting for AI on the %s row, with a Retry and no promise',
    (stage) => {
      const [row] = passSummary([{ ...noModel, stage }], []);

      expect(row).toEqual({
        stage,
        state: 'waitingForAi',
        emitted: 0,
        failureCode: 'inference_unavailable',
      });
      expect(passStatusLabel({ state: 'waitingForAi', emitted: 0 })).toBe('Awaiting AI');
      expect(passAction('waitingForAi')).toBe('retry');
      expect(passLine({ ...pass('waitingForAi'), stage })).not.toMatch(/try again/iu);
    },
  );

  test('is not confused with a failure that carries another reason, or none', () => {
    const states = passSummary(
      [
        stageRun({ stage: 'classify', outcome: 'failed', failure_code: 'busy' }),
        stageRun({ stage: 'embeddings', outcome: 'failed', failure_code: null }),
        // The reason is only ever recorded on a failed pass.
        stageRun({ stage: 'eddies', outcome: 'completed', failure_code: 'inference_unavailable' }),
      ],
      [],
    ).map((row) => row.state);

    expect(states).toEqual(['unfinished', 'unfinished', 'done']);
  });
});

describe('what is never shown', () => {
  const job = {
    kind: 'link',
    state: 'running',
    failure_code: null,
    updated_at: '2026-11-20T17:05:02Z',
  } as const;

  test('a "temporal" pass an older server recorded has no row', () => {
    const rows = passTableRows(
      passSummary(
        [
          stageRun({ stage: 'temporal', outcome: 'completed', emitted: 12886 }),
          stageRun({ stage: 'temporal', outcome: 'attempted' }),
          stageRun({ stage: 'classify', outcome: 'completed' }),
        ],
        [],
      ),
    );

    expect(rows.map((row) => row.stage)).toEqual([...VAULT_PIPELINE_STAGES]);
    expect(VAULT_PIPELINE_STAGES).not.toContain('temporal');
    expect(isLadderStage('temporal')).toBe(false);
  });

  test('a going job for a method that is not a model’s judgment reads as nothing', () => {
    const passes = passSummary(
      [stageRun({ stage: 'classify', outcome: 'completed', emitted: 7 })],
      [
        { ...job, method: 'temporal' },
        { ...job, kind: 'classification', method: 'rules' },
      ],
    );

    expect(passes).toEqual([{ stage: 'classify', state: 'done', emitted: 7, failureCode: null }]);
  });

  test('a going job for a model’s own stage still reads as running', () => {
    const passes = passSummary([], [{ ...job, method: 'embeddings' }]);

    expect(passes.map((row) => [row.stage, row.state])).toEqual([['embeddings', 'running']]);
  });
});

describe('the table’s rows', () => {
  test('are every stage of the ladder, in pipeline order, once any pass is recorded', () => {
    const rows = passTableRows(
      passSummary(
        [
          stageRun({ stage: 'eddies', outcome: 'ambiguous' }),
          stageRun({ stage: 'classify', outcome: 'completed', emitted: 7 }),
        ],
        [],
      ),
    );

    expect(rows.map((row) => [row.stage, row.state])).toEqual([
      ['classify', 'done'],
      ['embeddings', 'unrun'],
      ['eddies', 'unconfirmed'],
      ['threads', 'unrun'],
    ]);
    expect(rows.map((row) => row.stage)).toEqual([...VAULT_PIPELINE_STAGES]);
  });

  test('are none at all while no pass is recorded, so the screen says so in a sentence', () => {
    expect(passTableRows([])).toEqual([]);
  });

  test('keep a stage this app has no name for, after the ladder', () => {
    const rows = passTableRows(passSummary([stageRun({ stage: 'brand_new' })], []));

    expect(rows.map((row) => row.stage)).toEqual([...VAULT_PIPELINE_STAGES, 'brand_new']);
    expect(isLadderStage('brand_new')).toBe(false);
    expect(isLadderStage('threads')).toBe(true);
  });
});
