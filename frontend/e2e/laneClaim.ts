import { execFile } from 'node:child_process';
import { connect, createServer, type Server } from 'node:net';
import { promisify } from 'node:util';

import { DEFAULT_FRONTEND_PORT, DEMO_FRONTEND_PORT } from './frontendEnv';

/**
 * One browser lane per machine (#3833).
 *
 * The lane's frontend ports are fixed, because the backend's development CORS
 * names them. A second run started while one was active used to be served the
 * first run's app and backend, where its accounts do not exist, and failed
 * with dozens of "seeding login failed with 401" that never named a port.
 *
 * So a run claims the machine before it boots anything. The claim is a
 * listening socket rather than a lock file: the kernel drops it when the
 * process ends, however it ends, so there is never a stale one to clear. It is
 * needed as well as the port check because the frontend binds its port only
 * after the backend is up, and a second run could pass the check in between.
 */

/** Below every platform's ephemeral range, so no outgoing connection takes it. */
export const LANE_CLAIM_PORT = 29_300;

const HOST = '127.0.0.1';
/** Loopback answers at once; this only bounds a listener that never replies. */
const PROBE_TIMEOUT_MS = 2_000;

export interface LanePorts {
  claim: number;
  frontend: readonly number[];
}

const LANE_PORTS: LanePorts = {
  claim: LANE_CLAIM_PORT,
  // The demo port too: habits-demo-tile starts its own server there mid-run.
  frontend: [DEFAULT_FRONTEND_PORT, DEMO_FRONTEND_PORT],
};

/** What a listener on `port` says before closing, or null when nothing listens. */
function greetingFrom(port: number): Promise<string | null> {
  return new Promise((resolve) => {
    let greeting = '';
    const socket = connect({ host: HOST, port });
    socket.setEncoding('utf8');
    socket.setTimeout(PROBE_TIMEOUT_MS, () => {
      resolve(greeting);
      socket.destroy();
    });
    socket.on('data', (chunk: string) => {
      greeting += chunk;
    });
    socket.on('end', () => resolve(greeting));
    socket.on('error', () => resolve(null));
  });
}

/** Whether anything accepts connections on `port`. */
function isListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: HOST, port });
    const settle = (listening: boolean): void => {
      resolve(listening);
      socket.destroy();
    };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => settle(false));
    socket.on('connect', () => settle(true));
    socket.on('error', () => settle(false));
  });
}

/** The process listening on `port`, as far as this machine will say. */
async function listenerOn(port: number): Promise<string> {
  try {
    const { stdout } = await promisify(execFile)('lsof', [
      '-nP',
      `-iTCP:${port}`,
      '-sTCP:LISTEN',
      '-Fpc',
    ]);
    const pid = /^p(\d+)$/mu.exec(stdout)?.[1];
    const command = /^c(.+)$/mu.exec(stdout)?.[1];
    if (pid !== undefined) return `${command ?? 'a process'} (pid ${pid})`;
  } catch {
    // No lsof here, or it may not see another user's process.
  }
  return 'a process this user cannot identify';
}

/** Hold `port`, telling whoever connects which run has it; null if it is taken. */
function holdClaim(port: number): Promise<Server | null> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.end(`pid ${process.pid} in ${process.cwd()}`);
    });
    server.on('error', (error: Error & { code?: string }) => {
      if (error.code === 'EADDRINUSE') resolve(null);
      else reject(error);
    });
    server.listen(port, HOST, () => {
      // The claim must not keep a finished run's process alive.
      server.unref();
      resolve(server);
    });
  });
}

/**
 * Claim the machine for this run, or fail naming what is in the way.
 *
 * @returns The held claim. It lasts until it is closed or the process ends.
 */
export async function claimBrowserLane(ports: LanePorts = LANE_PORTS): Promise<Server> {
  const claim = await holdClaim(ports.claim);
  if (claim === null) {
    const holder = (await greetingFrom(ports.claim)) || (await listenerOn(ports.claim));
    throw new Error(
      `Another browser-lane run is active on this machine: ${holder}. ` +
        `Both would use the frontend ports ${ports.frontend.join(' and ')}, ` +
        'so start this one after that one ends.',
    );
  }
  for (const port of ports.frontend) {
    if (await isListening(port)) {
      const holder = await listenerOn(port);
      claim.close();
      throw new Error(
        `The browser lane needs port ${port}, and ${holder} is already listening on it. ` +
          'Stop that process, then start the lane again.',
      );
    }
  }
  return claim;
}
