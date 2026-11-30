/**
 * A Seed run that loses its connection pauses as a whole, and carries on by
 * itself when the connection is back (#3868).
 *
 * Before this, three things that are not the documents' fault settled every
 * remaining document as if it were. A device gone offline read and encoded
 * each file, then settled it `offline`. A relay that failed fast settled each
 * one `unconfirmed`, and because a fast failure read as a healthy vault the run
 * went through the rest at full pace. A session that ended sent every remaining
 * body to be refused. Each of those cost a document one of its two retries, and
 * a one-minute blip turned a long import into a list to send again by hand.
 *
 * So each is a pause of the run, not an outcome of the document:
 *
 *  - **offline**: the platform says the device is offline. The document is
 *    never read, never sent, and held (`connection_waiting`) until the
 *    platform says it is online again; then the same document goes.
 *  - **session**: the server refused the request's credential (a 401). Nothing
 *    was kept, so the same document is held (`session_waiting`) until a new
 *    session begins and holds a token -- the person signing back in -- and then
 *    goes again. Leaving the re-auth sheet empties the queue, as signing out
 *    always has.
 *  - **unreachable**: the request left and no answer came -- a dropped
 *    connection, a timeout, a 5xx. Such a document may have been kept, so it
 *    settles `unconfirmed` as before. But {@link CONNECTION_FAILURES_TO_PAUSE}
 *    of them in a row pause the run before the next document, which is held
 *    (`connection_waiting`) while a cheap check, `POST /vault/connection/check`,
 *    is made every {@link VAULT_RECOVERY_PROBE_INTERVAL_MS}. Any answer to that
 *    check means the relay is answering again, and the run carries on.
 *
 * A pause waits as long as it must: the writer may have left (ADR 0011, "ready
 * by tomorrow"), and can always stop the run. It spends no retry and no wait
 * budget of any document, and the documents behind it stay `queued`.
 *
 * Deterministic: every wait is a `setTimeout` under the send's own stop signal,
 * and every reading is of state the test controls.
 */
import type { SeedAttempt, SeedConnectionTrouble } from './importSeedDocument';
import { VAULT_RECOVERY_PROBE_INTERVAL_MS } from './seedBackpressure';
import type { SeedRunAction, SeedWaitCause } from './seedRun';
import { waitOrStop } from './seedUploadPacing';

import { vault } from '@/api';
import { isDeviceKnownOffline } from '@/api/networkSignal';
import { captureSessionToken, getAuthSession } from '@/api/sessionToken';

/** How many documents in a row whose answers never came pause the run. */
export const CONNECTION_FAILURES_TO_PAUSE = 2;

/**
 * How often a held document looks again at the device's own state: its
 * connectivity, or whether a new session has begun. A read of local state,
 * never a request, so it can be frequent.
 */
export const CONNECTION_RECHECK_MS = 5_000;

/** One run's reading of its connection. */
export interface SeedConnectionWatch {
  /** Read what one attempt said about the connection. */
  observe: (_attempt: SeedAttempt) => void;
  /** Whether the relay stopped answering often enough in a row to pause the run. */
  relayPaused: () => boolean;
  /** The relay answered a check: carry on. */
  relayAnswered: () => void;
  /** Whether the session the run was sending under ended, and no new one has begun. */
  sessionLost: () => boolean;
  /** A new run begins: forget everything the last one learned. */
  reset: () => void;
}

/** What a held run reads from the device, injectable for tests. */
export interface SeedDeviceSignals {
  /** The auth session a 401 arrived in; any later one, holding a token, has replaced it. */
  authSession: () => number;
  /** Whether a session token is held right now. */
  hasSession: () => boolean;
}

const DEVICE_SIGNALS: SeedDeviceSignals = {
  authSession: getAuthSession,
  hasSession: () => captureSessionToken() !== undefined,
};

/** A connection watch with nothing learned. */
export function createConnectionWatch(
  signals: SeedDeviceSignals = DEVICE_SIGNALS,
): SeedConnectionWatch {
  let unansweredInARow = 0;
  let lostIn: number | null = null;
  const tally: Record<SeedConnectionTrouble, () => void> = {
    offline: () => undefined,
    session: () => {
      lostIn = signals.authSession();
    },
    unreachable: () => {
      unansweredInARow += 1;
    },
  };
  return {
    observe: (attempt) => {
      if (attempt.connection !== undefined) {
        tally[attempt.connection]();
        return;
      }
      if (attempt.sent) unansweredInARow = 0;
    },
    relayPaused: () => unansweredInARow >= CONNECTION_FAILURES_TO_PAUSE,
    relayAnswered: () => {
      unansweredInARow = 0;
    },
    sessionLost: () => {
      if (lostIn === null) return false;
      if (signals.hasSession() && signals.authSession() !== lostIn) lostIn = null;
      return lostIn !== null;
    },
    reset: () => {
      unansweredInARow = 0;
      lostIn = null;
    },
  };
}

/**
 * The one cheap check a run paused for its relay makes. Any answer at all,
 * reachable vault or not, says the relay is answering again: whether the vault
 * behind it is well is the backpressure's question, not this one's.
 */
export async function probeRelayAnswers(): Promise<boolean> {
  try {
    await vault.checkReachability();
    return true;
  } catch {
    return false;
  }
}

/** What a held run needs from its send. */
export interface ConnectionHold {
  dispatch: (_action: SeedRunAction) => void;
  signal: AbortSignal;
  connection: SeedConnectionWatch;
  /** The relay check, {@link probeRelayAnswers} in the app. */
  probeRelay: () => Promise<boolean>;
}

/** Hold `id` as `cause`, looking again every `everyMs` until `clear` says go. */
async function holdUntil(
  id: string,
  hold: ConnectionHold,
  cause: SeedWaitCause,
  everyMs: number,
  clear: () => Promise<boolean>,
): Promise<boolean> {
  if (await clear()) return true;
  hold.dispatch({ type: 'wait', id, cause });
  for (;;) {
    if (!(await waitOrStop(everyMs, hold.signal))) return false;
    if (await clear()) return true;
  }
}

/**
 * Hold a document until its connection lets it go: the device online, a
 * session to send under, and a relay answering. False when the send stopped
 * meanwhile, so the document never went.
 */
export async function connectionReady(id: string, hold: ConnectionHold): Promise<boolean> {
  const { connection } = hold;
  const online = async (): Promise<boolean> => !isDeviceKnownOffline();
  const signedIn = async (): Promise<boolean> => !connection.sessionLost();
  const relay = async (): Promise<boolean> => {
    if (!connection.relayPaused()) return true;
    if (!(await hold.probeRelay())) return false;
    connection.relayAnswered();
    return true;
  };
  return (
    (await holdUntil(id, hold, 'connection', CONNECTION_RECHECK_MS, online)) &&
    (await holdUntil(id, hold, 'session', CONNECTION_RECHECK_MS, signedIn)) &&
    (await holdUntil(id, hold, 'connection', VAULT_RECOVERY_PROBE_INTERVAL_MS, relay))
  );
}
