/* eslint-env jest */
/* global describe, test, expect */
import type { StageRun, VaultPipeline } from '@/api';
import {
  FIX_NOW_ALREADY_GOING,
  FIX_NOW_CANNOT,
  FIX_NOW_FAILED,
  FIX_NOW_SEED_RUN_ACTIVE,
  FIX_NOW_TOO_SOON,
  FIX_NOW_UNREACHABLE,
  fixNowRefusalLine,
  passLine,
  resendUnconfirmedLine,
} from '@/features/Settings/vaultDashboardCopy';
import {
  canTryToFix,
  passesNeedFixing,
  passSummary,
  stageTotalsNeedFixing,
} from '@/features/Settings/vaultDashboardModel';
import {
  pipelineAnswer,
  STAGE_TOTALS,
  stageRun,
  VAULT_SNAPSHOT,
} from '@/testing/vaultPipelineFixtures';

/**
 * "Try to fix now" (the 13k-vault fixes): when the dashboard offers another
 * pass, how a held-back stage reads, and the sentence each refusal comes back
 * as -- in the dashboard's own voice, never a token.
 */

type StageTotals = NonNullable<NonNullable<VaultPipeline['vault']>['stage_totals']>;

const EVERY_STAGE_DONE: StageTotals = {
  documents: STAGE_TOTALS.documents,
  stages: STAGE_TOTALS.stages.map((row) => ({ ...row, partial: 0, failed: 0 })),
};

function runs(...outcomes: [string, string][]): StageRun[] {
  return outcomes.map(([stage, outcome]) => stageRun({ stage, outcome }));
}

describe('a held-back stage', () => {
  test('reads as waiting on the steps before it, never as a token', () => {
    const [pass] = passSummary(runs(['eddies', 'deferred']), []);

    expect(pass?.state).toBe('deferred');
    expect(passLine(pass!)).toBe('Eddies — waiting on the steps before it to finish');
  });
});

describe('passesNeedFixing', () => {
  test.each([
    ['incomplete', true],
    ['failed', true],
    ['ambiguous', true],
    ['deferred', true],
    ['completed', false],
    ['attempted', false],
    ['queued', false],
  ])('a newest pass that is %s needs fixing: %s', (outcome, expected) => {
    expect(passesNeedFixing(passSummary(runs(['threads', outcome]), []))).toBe(expected);
  });

  test('only the newest pass of each stage counts', () => {
    const newestFirst = runs(['eddies', 'completed'], ['eddies', 'failed']);

    expect(passesNeedFixing(passSummary(newestFirst, []))).toBe(false);
  });
});

describe('stageTotalsNeedFixing', () => {
  test('any stage that left files partly done or unfinished needs fixing', () => {
    expect(stageTotalsNeedFixing(STAGE_TOTALS)).toBe(true);
  });

  test('a corpus with nothing left, or no counts at all, does not', () => {
    expect(stageTotalsNeedFixing(EVERY_STAGE_DONE)).toBe(false);
    expect(stageTotalsNeedFixing(null)).toBe(false);
    expect(stageTotalsNeedFixing(undefined)).toBe(false);
  });
});

describe('canTryToFix', () => {
  const unfinished = runs(['classify', 'completed'], ['embeddings', 'failed']);

  // #3813: another pass cannot give the vault the model it lacks, and the
  // clustering stages held back behind it wait on that, not on a press.
  test('offers no pass when all that is short is a linking stage the Corpus cannot do yet', () => {
    const noModel = [
      stageRun({ stage: 'threads', outcome: 'deferred' }),
      stageRun({ stage: 'eddies', outcome: 'deferred' }),
      stageRun({
        stage: 'embeddings',
        outcome: 'failed',
        failure_code: 'inference_unavailable',
      }),
      stageRun({ stage: 'classify', outcome: 'completed' }),
    ];
    const answer = pipelineAnswer({ stage_runs: noModel });
    const counts = { ...answer, vault: { ...VAULT_SNAPSHOT, stage_totals: EVERY_STAGE_DONE } };

    expect(canTryToFix(counts)).toBe(false);
  });

  test('still offers one for a classification waiting for AI, which a key can run', () => {
    const waiting = [
      stageRun({ stage: 'classify', outcome: 'failed', failure_code: 'inference_unavailable' }),
    ];
    const answer = pipelineAnswer({ stage_runs: waiting });
    const counts = { ...answer, vault: { ...VAULT_SNAPSHOT, stage_totals: EVERY_STAGE_DONE } };

    expect(canTryToFix(counts)).toBe(true);
  });

  test('offers another pass when one did not finish and nothing is going', () => {
    expect(canTryToFix(pipelineAnswer({ stage_runs: unfinished }))).toBe(true);
  });

  test('offers it when only the whole-corpus counts leave files short', () => {
    const answer = pipelineAnswer({
      stage_runs: runs(['classify', 'completed']),
      vault: { ...VAULT_SNAPSHOT, stage_totals: STAGE_TOTALS },
    });

    expect(canTryToFix(answer)).toBe(true);
  });

  test('stays quiet when everything finished', () => {
    const answer = pipelineAnswer({
      stage_runs: runs(['classify', 'completed'], ['eddies', 'completed']),
      vault: { ...VAULT_SNAPSHOT, stage_totals: EVERY_STAGE_DONE },
    });

    expect(canTryToFix(answer)).toBe(false);
  });

  test('is hidden while a pass of ours is going', () => {
    const going = [stageRun({ stage: 'embeddings', outcome: 'attempted' }), ...unfinished];

    expect(canTryToFix(pipelineAnswer({ stage_runs: going }))).toBe(false);
  });

  test('is hidden while the vault reports a job of its own going', () => {
    const answer = pipelineAnswer({
      stage_runs: unfinished,
      vault: {
        ...VAULT_SNAPSHOT,
        jobs: [
          {
            kind: 'classification',
            method: 'llm',
            state: 'running',
            failure_code: null,
            updated_at: '2026-11-28T09:00:00Z',
          },
        ],
      },
    });

    expect(canTryToFix(answer)).toBe(false);
  });

  test('is never offered to an account with no vault connected', () => {
    const answer = pipelineAnswer({
      stage_runs: unfinished,
      vault: null,
      vault_status: 'not_connected',
    });

    expect(canTryToFix(answer)).toBe(false);
  });
});

describe('fixNowRefusalLine', () => {
  test.each([
    [429, 'rate_limit_exceeded', FIX_NOW_TOO_SOON],
    [409, 'pipeline_already_running', FIX_NOW_ALREADY_GOING],
    // #3855: a Seed run still sending defers the whole-corpus pass.
    [409, 'seed_run_active', FIX_NOW_SEED_RUN_ACTIVE],
    [503, 'vault_unavailable', FIX_NOW_UNREACHABLE],
    [409, 'vault_not_connected', FIX_NOW_CANNOT],
    [409, 'pipeline_unsupported', FIX_NOW_CANNOT],
    [500, 'internal_error', FIX_NOW_FAILED],
  ])('a %i %s reads as its own sentence', (status, detail, expected) => {
    expect(fixNowRefusalLine(status, detail)).toBe(expected);
  });

  test('every sentence speaks of "your Corpus" or the press, never a token', () => {
    for (const line of [
      FIX_NOW_TOO_SOON,
      FIX_NOW_ALREADY_GOING,
      FIX_NOW_UNREACHABLE,
      FIX_NOW_SEED_RUN_ACTIVE,
    ]) {
      expect(line).toMatch(/your Corpus/iu);
      expect(line).not.toMatch(/_/u);
    }
  });
});

describe('resendUnconfirmedLine', () => {
  test('counts the files and says sending again is safe', () => {
    expect(resendUnconfirmedLine(1)).toBe(
      "1 file couldn't be confirmed. Sending it again is safe: a file sent twice is kept once.",
    );
    expect(resendUnconfirmedLine(1240)).toBe(
      "1,240 files couldn't be confirmed. Sending them again is safe: a file sent twice is kept once.",
    );
  });
});
