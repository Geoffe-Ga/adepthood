import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

import { API_PLACEHOLDER, serveLaneWebBuild } from '../e2e/laneWebBuild';

/**
 * The server the browser lane reads its web build from, over a real socket.
 * The export itself is Expo's; what is ours is that the page calls the lane's
 * backend, that a repeat load in one test comes from the browser's cache, and
 * that a missing file is not quietly answered with the page.
 */

const API_URL = 'http://127.0.0.1:43210';
const KERNEL_PICKS = 0;
const SCRIPT = '_expo/static/js/web/index-1.js';

let dist = '';
let server: Server | undefined;

beforeEach(() => {
  dist = mkdtempSync(join(tmpdir(), 'adepthood-lane-web-test-'));
  mkdirSync(join(dist, '_expo/static/js/web'), { recursive: true });
  mkdirSync(join(dist, 'assets'));
  writeFileSync(join(dist, 'index.html'), '<div id="root"></div>');
  writeFileSync(join(dist, SCRIPT), `fetch("${API_PLACEHOLDER}/health")`);
  writeFileSync(join(dist, 'assets/card.png'), 'png');
});

afterEach(async () => {
  const running = server;
  server = undefined;
  if (running) await new Promise((resolve) => running.close(resolve));
  rmSync(dist, { recursive: true, force: true });
});

async function get(path: string): Promise<{ status: number; cache: string | null; body: string }> {
  server ??= await serveLaneWebBuild(dist, API_URL, KERNEL_PICKS);
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    headers: { connection: 'close' },
  });
  return {
    status: response.status,
    cache: response.headers.get('cache-control'),
    body: await response.text(),
  };
}

describe('serveLaneWebBuild', () => {
  it("points the bundle at the lane's backend and lets the browser keep it", async () => {
    expect(await get(`/${SCRIPT}`)).toEqual({
      status: 200,
      cache: 'public, max-age=31536000, immutable',
      body: `fetch("${API_URL}/health")`,
    });
  });

  it.each(['/', '/get-started', '/settings?tab=1'])(
    'answers the route %s with the page',
    async (path) => {
      expect(await get(path)).toEqual({
        status: 200,
        cache: 'no-cache',
        body: '<div id="root"></div>',
      });
    },
  );

  it.each(['/_expo/static/js/web/gone.js', '/assets/gone.png'])(
    'answers 404 for the missing file %s, not the page',
    async (path) => {
      expect((await get(path)).status).toBe(404);
    },
  );

  it('answers 400 for a malformed path and keeps serving', async () => {
    expect((await get('/%')).status).toBe(400);
    expect((await get('/')).status).toBe(200);
  });

  it('refuses a build with no placeholder, whose app would call nothing', async () => {
    writeFileSync(join(dist, SCRIPT), 'fetch("/health")');

    await expect(serveLaneWebBuild(dist, API_URL, KERNEL_PICKS)).rejects.toThrow(
      'the app has no API to call',
    );
  });
});
