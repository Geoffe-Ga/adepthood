/**
 * The fake vault's arrivals with the backend's own background reads set aside.
 *
 * Some minutes after something reaches a vault, the backend's recovery loop
 * copies that vault's access log (#3886, #4151): it handshakes
 * `GET /v1/capabilities` and, where the vault advertises it, reads
 * `GET /v1/access-log`. A vault nothing has reached is not asked. The loop runs
 * on the server's clock, not a spec's, so a spec that compares the vault's
 * arrival record whole across a minute of browsing fails whenever one lands
 * inside it -- on timing, not on anything the journey did. Exactly those two
 * reads are set aside; every other request, reads included, still counts.
 */

/** One `/v1` request as the fake vault records it. */
export interface VaultArrival {
  method: string;
  path: string;
}

/** Paths only the recovery loop's access-log copy reads, never a journey. */
const BACKGROUND_READ_PATHS = ['/v1/capabilities', '/v1/access-log'] as const;

function isBackgroundRead(arrival: VaultArrival): boolean {
  return (
    arrival.method === 'GET' &&
    BACKGROUND_READ_PATHS.some(
      (path) => arrival.path === path || arrival.path.startsWith(`${path}?`),
    )
  );
}

/** The arrivals a journey can have caused, in order. */
export function withoutBackgroundReads<T extends VaultArrival>(received: readonly T[]): T[] {
  return received.filter((arrival) => !isBackgroundRead(arrival));
}
