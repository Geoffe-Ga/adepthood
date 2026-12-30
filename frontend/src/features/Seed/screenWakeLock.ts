/**
 * Keeping a phone's screen on while the upload queue sends (#3811).
 *
 * A phone that sleeps suspends the page, and the queue with it. The Screen Wake
 * Lock API (`navigator.wakeLock.request('screen')`) asks the browser to keep
 * the screen on; the browser lets it go by itself whenever the page is hidden,
 * so the hold is asked for again each time the page comes back to the front.
 *
 * Best effort throughout. A browser without the API, or one that refuses (low
 * battery, a page not in front), leaves the upload going exactly as it would
 * have; a refusal is asked again on the next return.
 */

/** The held lock, as the browser hands it back. */
interface WakeLockSentinelLike {
  /** True once the browser, or a release, has let it go. */
  readonly released: boolean;
  release: () => Promise<void>;
}

/** The part of `navigator.wakeLock` the hold needs. */
interface WakeLockLike {
  request: (_type: 'screen') => Promise<WakeLockSentinelLike>;
}

/** A hold on the screen: asked again on return, let go when the queue stops. */
export interface ScreenWakeHold {
  /** Ask again if the browser has let it go; nothing while it is still held. */
  renew: () => void;
  /** Let the screen sleep again, including a lock still on its way. */
  release: () => void;
}

/** The browser's wake lock, or null where it has none. */
function browserWakeLock(): WakeLockLike | null {
  const host = (globalThis as { navigator?: { wakeLock?: WakeLockLike } }).navigator;
  return host?.wakeLock ?? null;
}

/** Let a lock go; the browser may already have, and its answer changes nothing. */
function letGo(sentinel: WakeLockSentinelLike): void {
  sentinel.release().catch(() => {
    // Released already, by the browser or the page going: the screen may sleep either way.
  });
}

/** Hold the screen on now, where the browser allows it. */
export function holdScreenAwake(): ScreenWakeHold {
  const wakeLock = browserWakeLock();
  let sentinel: WakeLockSentinelLike | null = null;
  let asking = false;
  let done = false;
  const ask = (lock: WakeLockLike): void => {
    asking = true;
    lock.request('screen').then(
      (granted) => {
        asking = false;
        if (done) letGo(granted);
        else sentinel = granted;
      },
      () => {
        // Refused for now: the upload goes on, and the next return asks again.
        asking = false;
      },
    );
  };
  const renew = (): void => {
    if (wakeLock === null || done || asking) return;
    if (sentinel !== null && !sentinel.released) return;
    ask(wakeLock);
  };
  renew();
  return {
    renew,
    release: () => {
      done = true;
      if (sentinel !== null) letGo(sentinel);
      sentinel = null;
    },
  };
}
