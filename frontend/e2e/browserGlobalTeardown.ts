import { rmSync } from 'node:fs';
import type { Server } from 'node:http';

import { clearBrowserLaneState } from './browserState';
import apiGlobalTeardown from './globalTeardown';

export async function stopProcessGroup(pid: number): Promise<void> {
  if (pid <= 0) return;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    return undefined;
  }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return undefined;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The process exited after the final liveness probe.
  }
}

/** Stop serving the lane's web build from `dist`, then stop the API lane. */
export default async function browserGlobalTeardown(server: Server, dist: string): Promise<void> {
  try {
    server.closeAllConnections();
    server.close();
    rmSync(dist, { recursive: true, force: true });
    await apiGlobalTeardown();
  } finally {
    clearBrowserLaneState();
  }
}
