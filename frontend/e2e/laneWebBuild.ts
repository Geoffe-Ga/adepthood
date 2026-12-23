import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';

import { frontendServerEnv } from './frontendEnv';

/**
 * The browser lane's web build: exported once, then served from memory.
 *
 * The lane used to drive Expo's dev server, which answers every page load with
 * a 19 MB unminified bundle marked `no-store`. Each navigation downloaded and
 * parsed all of it again, and the failure trace kept another copy, which was
 * about a third of the lane's time. This is the same development build
 * (`__DEV__` stays true: the keyless stub seam in `config.ts` depends on it),
 * minified to half the size and cacheable within a test.
 */

/**
 * The API origin the bundle is built with, swapped for the lane's real one as
 * it is served. The backend picks its own port, so building against a
 * placeholder lets the export run while the backend is still booting.
 */
export const API_PLACEHOLDER = 'http://lane-api.invalid';

const FRONTEND_DIR = join(__dirname, '..');
const EXPO_CLI = join(FRONTEND_DIR, 'node_modules', 'expo', 'bin', 'cli');
const LOOPBACK = '127.0.0.1';
/**
 * This build's own Metro cache. Metro keys a transform on file contents, not on
 * `EXPO_PUBLIC_*` values, so sharing the default cache with the demo or CSP
 * builds could serve one build's flags to another. Kept between runs, since
 * this build's env never changes.
 */
const CACHE_DIR = join(tmpdir(), 'adepthood-lane-web-cache');

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
};
/** Folders whose files never change during a run, and never stand for a route. */
const ASSET_DIRS = ['_expo', 'assets'];
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;

/** Export the lane's build into a fresh folder. Aborting `signal` stops Expo. */
export async function exportLaneWebBuild(signal: AbortSignal): Promise<string> {
  const dist = mkdtempSync(join(tmpdir(), 'adepthood-lane-web-'));
  mkdirSync(CACHE_DIR, { recursive: true });
  const child = spawn(
    process.execPath,
    [EXPO_CLI, 'export', '--platform', 'web', '--dev', '--output-dir', dist],
    {
      cwd: FRONTEND_DIR,
      env: { ...frontendServerEnv(API_PLACEHOLDER, process.env), TMPDIR: CACHE_DIR },
      signal,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let log = '';
  const append = (chunk: Buffer): void => {
    log += chunk.toString();
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  try {
    await new Promise<void>((resolveExport, rejectExport) => {
      child.on('error', rejectExport);
      child.on('close', (code) => {
        if (code === 0) resolveExport();
        else rejectExport(new Error(`expo export exited ${String(code)}\n${log}`));
      });
    });
  } catch (error: unknown) {
    rmSync(dist, { recursive: true, force: true });
    throw error;
  }
  return dist;
}

/** Every exported script by path, calling `apiUrl` instead of the placeholder. */
function scriptsCalling(apiUrl: string, root: string): Map<string, Buffer> {
  const scripts = new Map<string, Buffer>();
  let replaced = false;
  for (const name of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (extname(name) !== '.js') continue;
    const text = readFileSync(join(root, name), 'utf8');
    replaced ||= text.includes(API_PLACEHOLDER);
    scripts.set(join(root, name), Buffer.from(text.replaceAll(API_PLACEHOLDER, apiUrl)));
  }
  if (!replaced) {
    throw new Error(`no exported script names ${API_PLACEHOLDER}, so the app has no API to call`);
  }
  return scripts;
}

function send(response: ServerResponse, file: string, body: Buffer, cacheable: boolean): void {
  response.writeHead(HTTP_OK, {
    'Content-Type': CONTENT_TYPES[extname(file)] ?? 'application/octet-stream',
    'Cache-Control': cacheable ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  response.end(body);
}

/** The path a request names, or null for one that is not valid (a stray `%`). */
function requestedPath(url: string): string | null {
  try {
    return decodeURIComponent(new URL(url, `http://${LOOPBACK}`).pathname);
  } catch {
    return null;
  }
}

/**
 * Serve the build in `dist` on `port`, calling the backend at `apiUrl`.
 *
 * A path that is not a file is one of the app's own routes, so it gets the
 * page; a missing script or asset is a 404 rather than a page in its place.
 */
export async function serveLaneWebBuild(
  dist: string,
  apiUrl: string,
  port: number,
): Promise<Server> {
  const root = resolve(dist);
  const page = join(root, 'index.html');
  const scripts = scriptsCalling(apiUrl, root);
  const server = createServer((request, response) => {
    const path = requestedPath(request.url ?? '/');
    if (path === null) {
      // Thrown here, it would end the process serving every other spec.
      response.writeHead(HTTP_BAD_REQUEST).end();
      return undefined;
    }
    const file = resolve(join(root, path));
    const isAsset = ASSET_DIRS.some((dir) => file.startsWith(join(root, dir) + sep));
    if (file.startsWith(root + sep) && existsSync(file) && statSync(file).isFile()) {
      send(response, file, scripts.get(file) ?? readFileSync(file), isAsset);
    } else if (isAsset) {
      response.writeHead(HTTP_NOT_FOUND).end();
    } else {
      send(response, page, readFileSync(page), false);
    }
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, LOOPBACK, resolveListen);
  });
  return server;
}
