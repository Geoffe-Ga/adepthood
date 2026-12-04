/**
 * Stage service — orchestrates API calls for stages and writes the result into
 * `useStageStore`. This keeps API access out of the Zustand store, which is a
 * pure state container.
 *
 * Consumers should call `stageService.loadStages()` from hooks / effects and
 * read state via `useStageStore` selectors.
 */

import { stages as stagesApi } from '../../../api';
import type { Stage } from '../../../api';
import { formatApiError } from '../../../api/errorMessages';
import { resolveStageColor } from '../../../design/tokens';
import { FULLY_COMPLETE } from '../../../domain/stageProgression';
import { stageColorName } from '../../../store/stageColorName';
import { useStageStore } from '../../../store/useStageStore';
import { adoptProgramCalendar } from '../../Program/adoptProgramCalendar';
import { STAGE_COUNT } from '../stageData';
import type { StageData } from '../stageData';

import { reportDiagnostic } from '@/observability/diagnostics';

/**
 * What the Map says when the stages did not arrive and the error carries
 * nothing more specific. The raw error text goes to the console, never to
 * the screen — a person reading the Map should meet a sentence, not a
 * status line.
 */
export const MAP_LOAD_FAILED_MESSAGE = "The map didn't come through this time.";

/** The same, for a fresh cycle that could not be opened. */
export const BEGIN_AGAIN_FAILED_MESSAGE = "Beginning again didn't go through this time.";

const HTTP_CONFLICT = 409;

/**
 * The server's 409 ``cycle_not_complete`` to a begin-again: read structurally
 * off ``status`` and ``detail``, the shape ``formatApiError`` reads too.
 */
const isPassAlreadyBegun = (err: unknown): boolean => {
  const { status, detail } = (err ?? {}) as { status?: unknown; detail?: unknown };
  return status === HTTP_CONFLICT && detail === 'cycle_not_complete';
};

/**
 * Clamp a backend-supplied progress fraction into ``[0, 1]`` (BUG-FE-MAP-003).
 * NaN / Infinity / missing values resolve to 0; values above 1 are
 * pinned to 1 so the progress bar never overflows its container.
 */
export const clampProgress = (raw: number | null | undefined): number => {
  if (raw === null || raw === undefined || !Number.isFinite(raw)) return 0;
  if (raw < 0) return 0;
  if (raw > 1) return 1;
  return raw;
};

/** Convert a backend Stage response into a frontend StageData with layout. */
export const toStageData = (apiStage: Stage): StageData => {
  // #2666: the served row's own colour, its position's offline name only
  // when the row leaves it blank; an unknown name lands on the neutral token.
  const colorName = stageColorName(apiStage.stage_number, apiStage.spiral_dynamics_color);
  return {
    id: apiStage.id,
    title: apiStage.title,
    subtitle: apiStage.subtitle,
    stageNumber: apiStage.stage_number,
    // BUG-FE-MAP-003: clamp progress into ``[0, 1]`` and coerce NaN /
    // missing values to 0.  Without this guard a bad payload renders
    // as "NaN%" or overflows the progress bar (width: 110%).
    progress: clampProgress(apiStage.progress),
    color: resolveStageColor(colorName),
    isUnlocked: apiStage.is_unlocked,
    category: apiStage.category,
    aspect: apiStage.aspect,
    spiralDynamicsColor: apiStage.spiral_dynamics_color,
    growingUpStage: apiStage.growing_up_stage,
    divineGenderPolarity: apiStage.divine_gender_polarity,
    relationshipToFreeWill: apiStage.relationship_to_free_will,
    freeWillDescription: apiStage.free_will_description,
    overviewUrl: apiStage.overview_url,
    manifestations: apiStage.manifestations ?? [],
    mode: apiStage.mode ?? null,
    chord: apiStage.chord ?? [],
  };
};

/** Unlocked on the map when the server `is_unlocked` flag is set OR the server's current stage has reached it, so the padlock matches the Practice/Course stage. */
export const isStageUnlocked = (
  stage: Pick<StageData, 'isUnlocked' | 'stageNumber'>,
  currentStage: number | null,
): boolean => stage.isUnlocked || (currentStage !== null && stage.stageNumber <= currentStage);

/** Highest stage number whose progress has reached 100%, or 0 when none is complete — the baseline the completion celebration watches for a rise. */
export const highestCompletedStage = (
  stages: readonly Pick<StageData, 'progress' | 'stageNumber'>[],
): number =>
  stages.reduce((max, s) => (s.progress >= FULLY_COMPLETE ? Math.max(max, s.stageNumber) : max), 0);

/** True only on the final stage with its progress complete — the gate for the declinable "begin again" affordance. */
export const isEndOfCycle = (
  stagesByNumber: Record<number, { progress: number } | undefined>,
  currentStage: number,
): boolean =>
  currentStage === STAGE_COUNT && (stagesByNumber[STAGE_COUNT]?.progress ?? 0) >= FULLY_COMPLETE;

/**
 * Whether the request that quoted ``generation`` has since been superseded.
 *
 * A request in flight outlives whatever happened while it was away: a sign-out
 * that emptied the store, or a newer load started before it settled. Both move
 * the store's generation on, and a response that no longer quotes the current
 * one is dropped rather than written -- otherwise the previous account's stages
 * repopulate a signed-out store, and an overtaken retry paints progress older
 * than what is already on screen.
 */
const isStale = (generation: number): boolean =>
  useStageStore.getState().loadGeneration !== generation;

/**
 * Seed the current stage and the cycle indicator from the program calendar.
 *
 * ``current_stage`` is the server's one answer to which stage this person is
 * in: the union of the stage its calendar has opened and the stage its record
 * says they have entered, already reconciled server-side before the response
 * is written. The client takes it rather than recomputing anything from the
 * stage list, because a completion count is a different quantity from both --
 * someone who has been away for two months has several stages open and nothing
 * newly complete, and counting completions would report the stage they last
 * finished.
 *
 * A failure here must never break the stage list, so it is swallowed and the
 * values already in the store stand.
 *
 * ``tz`` is the account zone to count the anchor's day in, or null to leave the
 * day alone. Only begin-again passes one (#3702): it is the one load that
 * follows the server resetting ``program_started_at``, and no reconcile runs
 * again this session to bring the new day. Every other load passes null, so an
 * ordinary Map visit never overwrites a first pick still held offline -- the
 * day comes from the session reconcile and the PUT echo (#3097).
 */
const seedFromProgramCalendar = async (
  token: string | undefined,
  generation: number,
  tz: string | null,
): Promise<void> => {
  try {
    const calendar = await stagesApi.programCalendar(token);
    if (isStale(generation)) return;
    // Through the one adopter, so the start-date picker's window and lock stay
    // in step with the stage this seed writes.
    adoptProgramCalendar(calendar, tz);
  } catch {
    // Non-fatal: cold-start seeding is best-effort; keep the current values.
  }
};

export const stageService = {
  /**
   * Fetch the stage list, map to StageData, and write it into the store. On
   * failure, leaves existing state in place and records an error message.
   * ``tz`` adopts the anchor's day too; only begin-again supplies it (#3702).
   */
  loadStages: async (token?: string, tz: string | null = null): Promise<void> => {
    const store = useStageStore.getState();
    const generation = store.beginLoad();
    store.setLoading(true);
    store.setError(null);
    // Marked at request start, not on settle, so the attempt lands in the same
    // synchronous window as ``setLoading`` — an unmount mid-flight still counts.
    store.markAttempted();
    try {
      const apiStages = await stagesApi.listAll(token);
      if (isStale(generation)) return;
      // Sort descending by stage_number (10 at top, 1 at bottom) to match
      // the background artwork.
      const sorted = [...apiStages].sort((a, b) => b.stage_number - a.stage_number);
      useStageStore.getState().setStages(sorted.map(toStageData));
    } catch (err) {
      if (isStale(generation)) return;
      reportDiagnostic('map_load_failed');
      const message = formatApiError(err, { fallback: MAP_LOAD_FAILED_MESSAGE });
      useStageStore.getState().setError(message);
      useStageStore.getState().setLoading(false);
      return;
    }
    // Awaited before the load settles so the first painted grid already carries
    // the server's stage, rather than flashing a stale one.
    await seedFromProgramCalendar(token, generation, tz);
    if (isStale(generation)) return;
    useStageStore.getState().setLoading(false);
  },

  /**
   * Open a fresh cycle: record the server's new cycle number, then reload
   * stages so state resets from server truth. Mirrors `loadStages`'s
   * error handling — a failed begin-again POST routes to `useStageStore.error`
   * rather than rejecting unhandled, since the call site discards the promise.
   *
   * ``tz`` is the account zone. The server restarts ``program_started_at`` now,
   * so the reload adopts the new cycle's start day in that zone (#3702) --
   * without it the Map, Course and habit reveal went on counting from the old
   * cycle's day until the next session's reconcile. A failed or overtaken
   * begin-again returns before the reload, so it never moves the day.
   */
  beginAgain: async (token?: string, tz: string | null = null): Promise<void> => {
    const generation = useStageStore.getState().beginLoad();
    try {
      const record = await stagesApi.beginAgain(token);
      if (isStale(generation)) return;
      useStageStore.getState().setCycleNumber(record.cycle_number);
    } catch (err) {
      if (isStale(generation)) return;
      // A pass the person set ahead has already begun (#3728): there is no
      // finished cycle to loop, and nothing failed. Re-read so the Map shows
      // that pass and the begin-again prompt it overtook goes away.
      if (isPassAlreadyBegun(err)) {
        await stageService.loadStages(token, tz);
        return;
      }
      reportDiagnostic('map_begin_again_failed');
      const message = formatApiError(err, { fallback: BEGIN_AGAIN_FAILED_MESSAGE });
      useStageStore.getState().setError(message);
      return;
    }
    await stageService.loadStages(token, tz);
  },

  /**
   * Restart the program at Beige of this cycle, today (#3954), then reload the
   * stages in the account zone so every surface counts from the new start day.
   *
   * Unlike ``beginAgain`` this REJECTS on a refused restart: its caller is a
   * confirm that stays open with its own error, so the failure belongs there,
   * not on the Map's banner. Nothing local moves before the server agrees, and
   * once it has, a failed re-read never rejects.
   */
  restartProgram: async (token: string, tz: string | null): Promise<void> => {
    const record = await stagesApi.restart(token);
    useStageStore.getState().setCycleNumber(record.cycle_number);
    try {
      await stageService.loadStages(token, tz);
    } catch {
      // The restart is already committed, so a failed re-read must not tell
      // the person nothing changed; the next Map or Course read catches up.
    }
  },
};
