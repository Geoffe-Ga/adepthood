/* eslint-env jest */
/* global describe, test, expect */
import {
  passAction,
  passActionAccessibilityLabel,
  passActionLabel,
  passLine,
  passStageLabel,
  passStatusLabel,
  PRAXIS_STAGE,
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
import { isLadderStage, passSummary, passTableRows, praxisPass } from '../vaultDashboardModel';

import { VAULT_PIPELINE_STAGES } from '@/api/schemas';
import { stageRun } from '@/testing/vaultPipelineFixtures';

/**
 * The words and rows of the stage table on the Corpus dashboard: one row per
 * stage, every string short enough for one line at phone width, a button only
 * where a stage is short of done, and one short line for each refusal.
 */

/**
 * The rows a ladder shows before any voice pass is recorded: every rung but
 * voice, which is a row only once it ran (#3816).
 */
const ROWS_WITHOUT_VOICE = VAULT_PIPELINE_STAGES.filter((stage) => stage !== 'voice');

const STATES: readonly PassState[] = [
  'done',
  'partly',
  'running',
  'unfinished',
  'waitingForAi',
  'cannotYet',
  'unconfirmed',
  'deferred',
  'waitingOnLinks',
  'unrun',
];

/** A snake_case wire token: nothing on the screen may look like one. */
const TOKEN_SHAPE = /[a-z]_[a-z]/u;
/** The longest a status may be and still sit beside its stage's name and button at 360px. */
const STATUS_MAX_CHARS = 13;
/** The longest a line under the table may be and still fit one line at 360px. */
const NOTE_MAX_CHARS = 50;
const A_BIG_COUNT = 13144;
/**
 * A finished row has no button, so its status has the button's column too:
 * the status column, the gap and the button's, about 22 caption characters at
 * 360px. Measured on the widest unit with a six-digit count.
 */
const DONE_STATUS_MAX_CHARS = 22;
const A_LARGEST_COUNT = 999999;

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
      "Can't yet",
      'Unknown',
      'Waiting',
      'Waiting',
      'Not run yet',
    ]);
  });

  test('a finished stage carries what it made, grouped and named by its unit', () => {
    expect(passStatusLabel(pass('done', A_BIG_COUNT))).toBe('Done · 13,144 links');
    expect(passStatusLabel(pass('done', 0))).toBe('Done');
  });

  test.each([
    ['classify', 20, 'Done · 20 sorted'],
    ['embeddings', 1, 'Done · 1 link'],
    ['eddies', 9, 'Done · 9 eddies'],
    ['eddies', 1, 'Done · 1 eddy'],
    ['threads', A_BIG_COUNT, 'Done · 13,144 threads'],
    ['threads', 1, 'Done · 1 thread'],
    ['mystery', A_BIG_COUNT, 'Done · 13,144'],
  ])('a finished %s row of %i says what its count counts', (stage, emitted, label) => {
    expect(passStatusLabel(pass('done', emitted, stage))).toBe(label);
  });

  test.each(['classify', 'embeddings', 'eddies', 'threads'])(
    'a finished %s row fits the room a row without a button keeps',
    (stage) => {
      const label = passStatusLabel(pass('done', A_LARGEST_COUNT, stage));

      expect(label.length).toBeLessThanOrEqual(DONE_STATUS_MAX_CHARS);
    },
  );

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

  test('reads as waiting for AI on the classification row, with a Retry and no promise', () => {
    const [row] = passSummary([noModel], []);

    expect(row).toEqual({
      stage: 'classify',
      state: 'waitingForAi',
      emitted: 0,
      failureCode: 'inference_unavailable',
    });
    expect(passStatusLabel({ state: 'waitingForAi', emitted: 0 })).toBe('Awaiting AI');
    expect(passAction('waitingForAi')).toBe('retry');
    expect(passLine({ ...pass('waitingForAi'), stage: 'classify' })).not.toMatch(/try again/iu);
  });

  // A linking stage spends no key of the owner's (#3813): no press or key can
  // give the vault the model it lacks, so the row says so and offers nothing.
  test.each([
    ['embeddings', "Linked by meaning — your Corpus can't do this yet"],
    ['eddies', "Eddies — your Corpus can't do this yet"],
    ['threads', "Threads — your Corpus can't do this yet"],
  ])('reads as something the Corpus cannot do yet on the %s row, with no button', (stage, line) => {
    const cannotYet: PassSummary = {
      stage,
      state: 'cannotYet',
      emitted: 0,
      failureCode: 'inference_unavailable',
    };

    expect(passSummary([{ ...noModel, stage }], [])).toEqual([cannotYet]);
    expect(passStatusLabel(cannotYet)).toBe("Can't yet");
    expect(passAction('cannotYet')).toBeNull();
    expect(passLine(cannotYet)).toBe(line);
    expect(passLine(cannotYet)).not.toMatch(/try again|key/iu);
  });

  test.each(['deferred', 'unconfirmed', 'failed'] as const)(
    'holds eddies and threads %s behind it as waiting on Linked by meaning, with no button',
    (outcome) => {
      const rows = passTableRows(
        passSummary(
          [
            stageRun({ stage: 'threads', outcome, emitted: 0 }),
            stageRun({ stage: 'eddies', outcome, emitted: 0 }),
            { ...noModel, stage: 'embeddings' },
            stageRun({ stage: 'classify', outcome: 'completed', emitted: 4 }),
          ],
          [],
        ),
      );

      expect(rows.map((row) => [row.stage, row.state])).toEqual([
        ['classify', 'done'],
        ['embeddings', 'cannotYet'],
        ['eddies', 'waitingOnLinks'],
        ['threads', 'waitingOnLinks'],
      ]);
      expect(rows.slice(2).map(passLine)).toEqual([
        'Eddies — waiting on Linked by meaning',
        'Threads — waiting on Linked by meaning',
      ]);
      expect(passAction('waitingOnLinks')).toBeNull();
    },
  );

  test('leaves a stage behind it that already finished as it is, and holds one that never ran', () => {
    const rows = passTableRows(
      passSummary(
        [
          stageRun({ stage: 'eddies', outcome: 'completed', emitted: 9 }),
          { ...noModel, stage: 'embeddings' },
          stageRun({ stage: 'classify', outcome: 'completed', emitted: 4 }),
        ],
        [],
      ),
    );

    expect(rows.map((row) => [row.stage, row.state])).toEqual([
      ['classify', 'done'],
      ['embeddings', 'cannotYet'],
      ['eddies', 'done'],
      ['threads', 'waitingOnLinks'],
    ]);
  });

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

    expect(rows.map((row) => row.stage)).toEqual(ROWS_WITHOUT_VOICE);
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
  test('are every stage of the ladder but an unrun voice, in order, once any pass is recorded', () => {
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
    expect(rows.map((row) => row.stage)).toEqual(ROWS_WITHOUT_VOICE);
  });

  test('are none at all while no pass is recorded, so the screen says so in a sentence', () => {
    expect(passTableRows([])).toEqual([]);
  });

  test('keep a stage this app has no name for, after the ladder', () => {
    const rows = passTableRows(passSummary([stageRun({ stage: 'brand_new' })], []));

    expect(rows.map((row) => row.stage)).toEqual([...ROWS_WITHOUT_VOICE, 'brand_new']);
    expect(isLadderStage('brand_new')).toBe(false);
    expect(isLadderStage('threads')).toBe(true);
  });
});

describe('what the model read for praxis (#3814)', () => {
  const classified = (praxis_marked: number | null, outcome = 'completed') =>
    stageRun({ stage: 'classify', outcome, emitted: 412, praxis_marked });

  test('is a row when the newest classification kept its count', () => {
    expect(praxisPass([classified(9), stageRun({ stage: 'eddies' })])).toEqual({
      stage: PRAXIS_STAGE,
      state: 'done',
      emitted: 9,
      failureCode: null,
    });
  });

  test('is a row for zero too: the model read the writing and marked nothing new', () => {
    expect(praxisPass([classified(0)])?.emitted).toBe(0);
  });

  test('is no row when the newest classification kept no count, whatever an older one did', () => {
    // No count: a pass whose count may have come from keywords, or one still going.
    expect(praxisPass([classified(null), classified(9)])).toBeNull();
    expect(praxisPass([classified(null, 'attempted'), classified(9)])).toBeNull();
    expect(praxisPass([stageRun({ stage: 'eddies', praxis_marked: null })])).toBeNull();
    expect(praxisPass([])).toBeNull();
  });

  test('follows Classified, ahead of the linkers', () => {
    const runs = [stageRun({ stage: 'eddies', outcome: 'completed' }), classified(9)];
    const rows = passTableRows(passSummary(runs, []), praxisPass(runs));

    expect(rows.map((row) => row.stage)).toEqual([
      'classify',
      PRAXIS_STAGE,
      'embeddings',
      'eddies',
      'threads',
    ]);
  });

  test('is named in words, and is never a stage a button may run', () => {
    expect(passStageLabel(PRAXIS_STAGE)).toBe('Read for praxis');
    expect(isLadderStage(PRAXIS_STAGE)).toBe(false);
    expect(passAction('done')).toBeNull();
  });

  test('reads how many fragments it marked, short enough for the status column', () => {
    const marked = (count: number) => passStatusLabel(pass('done', count, PRAXIS_STAGE));

    expect(marked(9)).toBe('9 marked');
    expect(marked(0)).toBe('Nothing new');
    expect(marked(A_BIG_COUNT)).toBe('13,144 marked');
    for (const label of [marked(9), marked(0), marked(A_BIG_COUNT)]) {
      expect(label.length).toBeLessThanOrEqual(STATUS_MAX_CHARS);
      expect(label).not.toMatch(TOKEN_SHAPE);
    }
  });

  test('keeps the whole sentence as its spoken name', () => {
    expect(passLine(pass('done', 9, PRAXIS_STAGE))).toBe('Read for praxis ✓ · 9 marked');
    expect(passLine(pass('done', 0, PRAXIS_STAGE))).toBe('Read for praxis ✓ · nothing new');
  });
});
