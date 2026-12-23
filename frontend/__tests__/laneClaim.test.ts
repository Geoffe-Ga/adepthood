import { existsSync, mkdtempSync } from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, jest } from '@jest/globals';

import browserGlobalSetup from '../e2e/browserGlobalSetup';
import apiGlobalSetup from '../e2e/globalSetup';
import * as laneClaim from '../e2e/laneClaim';
import { exportLaneWebBuild } from '../e2e/laneWebBuild';
import playwrightConfig from '../playwright.config';

/**
 * The browser lane's one-run-per-machine guard (#3833), on real sockets: a port
 * is either occupied or it is not, and a mocked socket could not show that the
 * guard notices. The kernel picks every port here, so nothing else running on
 * the machine, a real lane included, can change a result.
 */

jest.mock('../e2e/globalSetup', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../e2e/globalTeardown', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../e2e/laneWebBuild', () => ({
  exportLaneWebBuild: jest.fn(),
  serveLaneWebBuild: jest.fn(),
}));
jest.mock('../e2e/laneClaim', () => {
  const actual = jest.requireActual<typeof laneClaim>('../e2e/laneClaim');
  return { ...actual, claimBrowserLane: jest.fn(actual.claimBrowserLane) };
});

const { claimBrowserLane } = laneClaim;
const HOST = '127.0.0.1';
const KERNEL_PICKS = 0;
const open: Server[] = [];

const portOf = (server: Server): number => (server.address() as AddressInfo).port;

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

afterEach(async () => {
  await Promise.all(open.splice(0).map(close));
});

describe('claimBrowserLane', () => {
  it('refuses a second run while the first holds the lane, and names the first', async () => {
    const first = await claimBrowserLane({ claim: KERNEL_PICKS, frontend: [] });
    open.push(first);

    await expect(claimBrowserLane({ claim: portOf(first), frontend: [] })).rejects.toThrow(
      `Another browser-lane run is active on this machine: pid ${process.pid} in ${process.cwd()}`,
    );
  });

  it('refuses when another program is on a frontend port, and names the port', async () => {
    const program = createServer((socket) => socket.destroy());
    open.push(program);
    await new Promise<void>((resolve) => {
      program.listen(KERNEL_PICKS, HOST, resolve);
    });

    await expect(
      claimBrowserLane({ claim: KERNEL_PICKS, frontend: [portOf(program)] }),
    ).rejects.toThrow(`The browser lane needs port ${portOf(program)}`);
  });
});

describe('a run that finds the lane taken', () => {
  it('boots nothing', async () => {
    jest.mocked(claimBrowserLane).mockRejectedValueOnce(new Error('the lane is taken'));

    await expect(browserGlobalSetup()).rejects.toThrow('the lane is taken');
    expect(apiGlobalSetup).not.toHaveBeenCalled();
  });

  it('is never torn down, which would stop the servers of the run that has it', () => {
    // Playwright runs a configured globalTeardown even when globalSetup threw,
    // and in the same checkout both runs read one state file. A teardown the
    // setup returns runs only once that setup finished.
    expect(playwrightConfig.globalTeardown).toBeUndefined();
  });
});

describe('a run whose backend does not boot', () => {
  it('removes a web build that had already finished, and reports the boot', async () => {
    const dist = mkdtempSync(join(tmpdir(), 'adepthood-lane-boot-test-'));
    const claim = await claimBrowserLane({ claim: KERNEL_PICKS, frontend: [] });
    open.push(claim);
    jest.mocked(claimBrowserLane).mockResolvedValueOnce(claim);
    jest.mocked(exportLaneWebBuild).mockResolvedValueOnce(dist);
    jest.mocked(apiGlobalSetup).mockRejectedValueOnce(new Error('no Postgres'));

    await expect(browserGlobalSetup()).rejects.toThrow('no Postgres');
    expect(existsSync(dist)).toBe(false);
  });
});
