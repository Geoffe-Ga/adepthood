/**
 * Adaptive backpressure for a Seed run: ease off a vault that is struggling,
 * pause when it stops answering, and come back gradually (#3853).
 *
 * The pacer in `seedUploadPacing.ts` keeps a run under the upload endpoint's
 * rate limit, and nothing more. On 2026-11-29 that was the whole of it: a run
 * kept sending at full pace into a vault that a whole-corpus classification had
 * starved of CPU, until the vault ran out of memory. So every answer the run
 * gets is also read as a word about the vault's health:
 *
 *  - **healthy**: a prompt answer. The gap between sends halves, back to none.
 *  - **slow**: an answer that took longer than {@link SLOW_VAULT_ANSWER_MS}.
 *    The gap widens, doubling up to {@link MAX_VAULT_GAP_MS}.
 *  - **strained**: the vault never answered (`vault_unresponsive`). The gap
 *    widens the same way, and after {@link PAUSE_AFTER_STRAINED_ANSWERS} of
 *    these in a row the run **pauses**. Any answer that comes, healthy or
 *    slow, breaks the streak (#3858).
 *
 * A busy answer (`vault_busy`, #3770) is deliberately not read here. It is the
 * vault answering at once, cheaply, with the wait it wants, and the run already
 * waits exactly that long. Its handshake does not take the content lock, so the
 * recovery check would find it healthy at once. A pause would add only delay,
 * and widening the gap would stack a second wait on top of the one the vault
 * named.
 *
 * While paused the run sends nothing. It asks a cheap question instead (one
 * vault handshake, `POST /vault/connection/check`) every
 * {@link VAULT_RECOVERY_PROBE_INTERVAL_MS}. It resumes, at the widest gap, as
 * soon as the check comes back reachable inside {@link HEALTHY_PROBE_MS}. A
 * pause that outlasts {@link MAX_VAULT_PAUSE_MS} stops the run for now. What
 * is left settles as `vault_unresponsive`, ready for "Try again".
 *
 * A pass going over the vault (#3855) sets a floor under the gap,
 * {@link PASS_RUNNING_GAP_MS}, for as long as the server keeps saying so. So a
 * run that starts beside a whole-corpus pass starts slow.
 *
 * Deterministic: every decision is a pure function of the answers seen and the
 * injected clock, so tests drive it with fake timers.
 */

const MS_PER_SECOND = 1_000;

/** An answer slower than this reads as the vault struggling. */
export const SLOW_VAULT_ANSWER_MS = 8 * MS_PER_SECOND;

/** The first widened gap between sends. */
export const BASE_VAULT_GAP_MS = 5 * MS_PER_SECOND;

/** The widest gap between sends: one a minute. */
export const MAX_VAULT_GAP_MS = 60 * MS_PER_SECOND;

/** The least gap while the server says a pass is going over the vault. */
export const PASS_RUNNING_GAP_MS = 10 * MS_PER_SECOND;

/** How many strained answers in a row pause the run. */
export const PAUSE_AFTER_STRAINED_ANSWERS = 3;

/**
 * How often a paused run checks on its vault. Twice a minute: inside the
 * check's own budget of five a minute, and quick enough that a vault that has
 * caught up is not left idle long.
 */
export const VAULT_RECOVERY_PROBE_INTERVAL_MS = 30 * MS_PER_SECOND;

/** A check that answers reachable this quickly says the vault has caught up. */
export const HEALTHY_PROBE_MS = 3 * MS_PER_SECOND;

/** How long a run stays paused before it stops for now. */
export const MAX_VAULT_PAUSE_MS = 15 * 60 * MS_PER_SECOND;

/** What one answer said about the vault's health. */
export type VaultSignal = 'healthy' | 'slow' | 'strained';

/** Where the run stands with its vault. */
export type VaultPhase = 'flowing' | 'paused' | 'stopped';

/** One run's reading of its vault, and the spacing it asks for. */
export interface VaultBackpressure {
  /** Read one answer: how it went, and whether a pass is going. */
  observe: (_signal: VaultSignal, _passRunning: boolean) => void;
  /** How long to wait before the next send; 0 to go now. */
  delayMs: () => number;
  /** Where the run stands: sending, paused for the vault, or stopped for now. */
  phase: () => VaultPhase;
  /** A check found the vault answering again: resume, at the widest gap. */
  resume: () => void;
  /** The pause outlasted {@link MAX_VAULT_PAUSE_MS}: stop for now. */
  stop: () => void;
  /** A new run begins: forget everything the last one learned. */
  reset: () => void;
}

/** The current gap, widened one step. */
function widened(gapMs: number): number {
  return Math.min(MAX_VAULT_GAP_MS, Math.max(BASE_VAULT_GAP_MS, gapMs * 2));
}

/** The current gap, recovered one step: halved, and nothing once it is small. */
function recovered(gapMs: number): number {
  const half = Math.floor(gapMs / 2);
  return half < BASE_VAULT_GAP_MS ? 0 : half;
}

/** A backpressure reading over `clock`, starting with nothing learned. */
export function createVaultBackpressure(clock: () => number = Date.now): VaultBackpressure {
  let gapMs = 0;
  let floorMs = 0;
  let strainedInARow = 0;
  let phase: VaultPhase = 'flowing';
  let lastAnswerAt: number | null = null;
  return {
    observe: (signal, passRunning) => {
      lastAnswerAt = clock();
      floorMs = passRunning ? PASS_RUNNING_GAP_MS : 0;
      if (signal === 'healthy') {
        strainedInARow = 0;
        gapMs = recovered(gapMs);
        return;
      }
      gapMs = widened(gapMs);
      if (signal === 'slow') {
        // Slow, but it answered: the streak is of answers that never came
        // (#3858). A split part that took minutes to land must not count
        // toward a pause.
        strainedInARow = 0;
        return;
      }
      strainedInARow += 1;
      if (strainedInARow >= PAUSE_AFTER_STRAINED_ANSWERS && phase === 'flowing') {
        phase = 'paused';
      }
    },
    delayMs: () => {
      if (lastAnswerAt === null) return 0;
      const gap = Math.max(gapMs, floorMs);
      return Math.max(0, lastAnswerAt + gap - clock());
    },
    phase: () => phase,
    resume: () => {
      phase = 'flowing';
      strainedInARow = 0;
      gapMs = MAX_VAULT_GAP_MS;
      lastAnswerAt = clock();
    },
    stop: () => {
      phase = 'stopped';
    },
    reset: () => {
      gapMs = 0;
      floorMs = 0;
      strainedInARow = 0;
      phase = 'flowing';
      lastAnswerAt = null;
    },
  };
}

/** Answers that say nothing about the vault's health: their own wait already paces them. */
const UNREAD_STATUSES: ReadonlySet<string> = new Set(['vault_busy', 'rate_limited']);

/**
 * What one answer reads as, or null for an answer that is not read: strained
 * when the vault never answered, slow past the threshold, healthy otherwise.
 */
export function vaultSignalFor(status: string, elapsedMs: number): VaultSignal | null {
  if (UNREAD_STATUSES.has(status)) return null;
  if (status === 'vault_unresponsive') return 'strained';
  return elapsedMs > SLOW_VAULT_ANSWER_MS ? 'slow' : 'healthy';
}
