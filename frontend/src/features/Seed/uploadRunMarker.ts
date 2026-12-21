/**
 * The mark an upload run leaves in this tab while it sends (#3811).
 *
 * A phone browser may discard a page it suspended, and reopen the tab as a
 * fresh load. The picked files go with the old page -- a file handle cannot be
 * kept -- so nothing can carry the run on. What the fresh load can do is say
 * that the last upload stopped partway and how much of it landed, so the
 * person knows to choose the rest again. This mark is how it knows.
 *
 * Session storage rather than the app's device storage: it is this tab's run
 * that stopped, and a second tab of the app has a queue of its own. The queue
 * writes it as the run starts and after each document settles, and clears it
 * when the run drains or the queue is reset (sign-out), so a mark that survives
 * to a fresh load is a run that never finished in its own page.
 *
 * PRIVACY: two counts and nothing else -- never a name, a path or a byte.
 *
 * Every access is guarded: a device has no session storage, and a private
 * window may refuse it. Either way the upload goes on unmarked; the only cost
 * is the line a discarded page would have earned.
 */
import { reportDiagnostic } from '@/observability/diagnostics';

/** Where the mark is kept in this tab's session storage. */
export const UPLOAD_RUN_MARKER_KEY = '@adepthood/upload_run_going';

/** How far a run had got: what it sent, or tried to, and what of that landed. */
export interface UploadRunProgress {
  sent: number;
  landed: number;
}

/** The part of the Web Storage API the mark needs. */
interface TabStorage {
  getItem: (_key: string) => string | null;
  setItem: (_key: string, _value: string) => void;
  removeItem: (_key: string) => void;
}

const DIAGNOSTIC = { storage: 'upload_run_marker' } as const;

/**
 * This tab's session storage, or null where there is none (a device) or the
 * browser blocks it: there, reading the property itself throws a SecurityError,
 * so the read is guarded here rather than left to each caller.
 */
function tabStorage(): TabStorage | null {
  try {
    return (globalThis as { sessionStorage?: TabStorage }).sessionStorage ?? null;
  } catch {
    reportDiagnostic('storage_read_failed', DIAGNOSTIC);
    return null;
  }
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** A stored mark read back, or null when it is not one this module wrote. */
function parseProgress(raw: string): UploadRunProgress | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { sent, landed } = parsed as Record<string, unknown>;
  return isCount(sent) && isCount(landed) ? { sent, landed } : null;
}

/** Remove the mark; a refusal is reported, never thrown. */
function removeMark(storage: TabStorage): void {
  try {
    storage.removeItem(UPLOAD_RUN_MARKER_KEY);
  } catch {
    reportDiagnostic('storage_clear_failed', DIAGNOSTIC);
  }
}

/** Mark the run in this tab as going, this far along. */
export function markUploadRunGoing(progress: UploadRunProgress): void {
  const storage = tabStorage();
  if (storage === null) return;
  try {
    storage.setItem(
      UPLOAD_RUN_MARKER_KEY,
      JSON.stringify({ sent: progress.sent, landed: progress.landed }),
    );
  } catch {
    reportDiagnostic('storage_write_failed', DIAGNOSTIC);
  }
}

/** The run ended in its own page, or the queue was reset: nothing to report. */
export function clearUploadRunMarker(): void {
  const storage = tabStorage();
  if (storage !== null) removeMark(storage);
}

/**
 * A run this tab marked as going and never finished, read once: the mark is
 * taken as it is read, so the line it earns is said once. Null when there is
 * none, or it cannot be read.
 */
export function takeStoppedUploadRun(): UploadRunProgress | null {
  const storage = tabStorage();
  if (storage === null) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(UPLOAD_RUN_MARKER_KEY);
  } catch {
    reportDiagnostic('storage_read_failed', DIAGNOSTIC);
    return null;
  }
  if (raw === null) return null;
  removeMark(storage);
  return parseProgress(raw);
}
