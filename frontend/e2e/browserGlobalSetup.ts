import { spawn, type ChildProcess } from 'node:child_process';
import { rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { join } from 'node:path';

import browserGlobalTeardown from './browserGlobalTeardown';
import { clearBrowserLaneState, writeBrowserLaneState } from './browserState';
import { scriptUrls, warmBundles } from './bundleWarmup';
import { DEFAULT_FRONTEND_PORT, frontendServerEnv } from './frontendEnv';
import apiGlobalSetup from './globalSetup';
import apiGlobalTeardown from './globalTeardown';
import { claimBrowserLane } from './laneClaim';
import { readLaneState } from './laneState';
import { exportLaneWebBuild, serveLaneWebBuild } from './laneWebBuild';

export const BOOT_TIMEOUT_MS = 180_000;
/** How long to wait between attempts at a bundle Metro is still compiling. */
const WARM_RETRY_MS = 250;
const FRONTEND_DIR = join(__dirname, '..');
const EXPO_CLI = join(FRONTEND_DIR, 'node_modules', 'expo', 'bin', 'cli');

/**
 * Start an Expo web server for `apiUrl` on `port`, as its own process group.
 *
 * Only the demo-tile spec uses this, for the one build with other flags; the
 * lane itself serves `laneWebBuild.ts`. The env is built by `frontendServerEnv`,
 * which fails closed on the habits demo flag: only an explicit `extraEnv` can
 * make a demo build.
 */
export function launchFrontend(
  apiUrl: string,
  port: number,
  extraEnv: Readonly<Record<string, string>> = {},
): ChildProcess {
  return spawn(process.execPath, [EXPO_CLI, 'start', '--web', '--port', String(port)], {
    cwd: FRONTEND_DIR,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: frontendServerEnv(apiUrl, process.env, extraEnv),
  });
}

/**
 * Fetch every bundle the shell references until Metro has compiled it.
 *
 * The shell answers before any JS exists: Metro compiles a bundle on its first
 * request. Without this, the first navigation paid the cold compile inside its
 * own 15s action timeout (#2860). Warming here spends it inside
 * the boot deadline, the budget meant for it. The URLs are printed so a run
 * log shows what was warmed.
 */
async function warmFrontend(html: string, frontendUrl: string, deadline: number): Promise<void> {
  const urls = scriptUrls(html, frontendUrl);
  console.log(`[browser lane] warming ${String(urls.length)} bundle(s): ${urls.join(', ')}`);
  await warmBundles(urls, { deadline, fetchImpl: fetch, retryMs: WARM_RETRY_MS });
}

/** The HTML shell once Expo serves it, or null while it is not up yet. */
async function fetchShell(frontendUrl: string): Promise<string | null> {
  try {
    const response = await fetch(frontendUrl);
    const html = await response.text();
    return response.ok && html.includes('<div id="root">') ? html : null;
  } catch {
    // The socket is not accepting requests yet; the caller keeps polling.
    return null;
  }
}

/** Everything the dev server has printed so far, for a failure message. */
function captureLog(child: ChildProcess): { text: string } {
  const log = { text: '' };
  const append = (chunk: Buffer): void => {
    log.text += chunk.toString();
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  return log;
}

export async function waitForFrontend(child: ChildProcess, frontendUrl: string): Promise<void> {
  const log = captureLog(child);
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  let shell: string | null = null;
  while (shell === null) {
    if (Date.now() >= deadline) {
      throw new Error(`Expo web did not become ready within ${BOOT_TIMEOUT_MS}ms.\n${log.text}`);
    }
    if (child.exitCode !== null) {
      throw new Error(`Expo web exited before it was ready (exit ${child.exitCode}).\n${log.text}`);
    }
    shell = await fetchShell(frontendUrl);
    if (shell === null) await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  try {
    await warmFrontend(shell, frontendUrl, deadline);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Expo web served its shell but not its bundle: ${reason}\n${log.text}`);
  }
}

/** Boot the backend and return its origin, leaving nothing behind on failure. */
async function bootBackend(): Promise<string> {
  await apiGlobalSetup();
  const apiState = readLaneState();
  if (apiState === null || apiState.baseUrl === '') {
    await apiGlobalTeardown();
    throw new Error('the API journey setup returned without a live backend URL');
  }
  return apiState.baseUrl;
}

/**
 * Bring the lane up and return its teardown.
 *
 * Returned rather than configured as `globalTeardown`: Playwright runs that one
 * even after a setup that threw, and a run refused by the claim below would then
 * stop the servers of the run it was refused for. Every failure past the claim
 * cleans up after itself.
 */
export default async function browserGlobalSetup(): Promise<() => Promise<void>> {
  // First, so a run that may not start never touches the state files or servers
  // of the run that is already using them.
  await claimBrowserLane();
  clearBrowserLaneState();

  // The export and the backend boot side by side: neither needs the other.
  const abort = new AbortController();
  const exporting = exportLaneWebBuild(abort.signal);
  // Awaited below; this only stops an early failure from being unhandled.
  exporting.catch(() => undefined);
  let apiUrl: string;
  try {
    apiUrl = await bootBackend();
  } catch (error: unknown) {
    abort.abort();
    // The export may have finished first, and then its folder is ours to remove.
    const finished = await exporting.catch(() => null);
    if (finished !== null) rmSync(finished, { recursive: true, force: true });
    throw error;
  }

  let dist = '';
  let server: Server;
  try {
    dist = await exporting;
    server = await serveLaneWebBuild(dist, apiUrl, DEFAULT_FRONTEND_PORT);
  } catch (error: unknown) {
    if (dist !== '') rmSync(dist, { recursive: true, force: true });
    await apiGlobalTeardown();
    throw error;
  }
  writeBrowserLaneState({ frontendUrl: `http://127.0.0.1:${DEFAULT_FRONTEND_PORT}` });

  return () => browserGlobalTeardown(server, dist);
}
