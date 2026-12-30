import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { expect, test, type Locator, type Page, type Request } from '@playwright/test';

import { backendUrl, bearer, frontendUrl } from './journalHabitsBrowserSupport';
import { readLaneState, type LaneState } from './laneState';

/**
 * Shared drivers for the browser journeys that seed a vault from
 * "Bring in what you've written" (#3557, #2423, #3229).
 *
 * Every one of them logs in as the lane's vault-bound account, opens the
 * seeding screen through Settings, hands Chromium's own file inputs real files
 * on disk, and reads the outcome back from the lane's Creek vault -- the
 * process the server's production `CREEK_VAULT_URL` names -- through its own
 * ledger of what arrived, keyed by the opaque external id the server derives
 * and a digest of the bytes. Those drivers live here so each journey is its own
 * spec (the journey ledger credits one spec to one journey) without a second
 * copy of any of them.
 *
 * Deliberately does NOT re-export the signup driver: the lane guard requires
 * each spec to import from the literal './journalHabitsBrowserSupport'.
 */

/** Where the fake records what arrived, and the fragments it holds. */
export interface LedgerUpload {
  method: string;
  path: string;
  externalId: string | null;
  tier: string | null;
  digest?: string | null;
  action?: string;
  /** Set only when the vault kept the upload and then spoiled its own reply. */
  reply?: string;
  /** For a bundle's member (#3993): which bundle, in the order the vault filed them. */
  bundle?: number;
}

export interface LedgerFragment {
  kind: string;
  externalId: string;
  fragmentId: string;
  digest: string;
  writes: number;
}

export interface VaultLedger {
  received: LedgerUpload[];
  fragments: LedgerFragment[];
}

/** One request the page made, as the browser sent it. */
export interface SentRequest {
  method: string;
  url: string;
  body: string | null;
  at: number;
}

const UPLOAD_PATH = '/v1/uploads';
/** Where the fake records each member of a bundle it filed (#3993). */
const BUNDLE_PATH = '/v1/upload-bundles';
export const IMPORT_ROUTE = '/corpus/import';
export const BUNDLE_ROUTE = '/corpus/import/bundle';
const SETTINGS_ROW = 'settings-row-seed-corpus';

/** The run's own words, read from the screen. */
const LANDED_LINE = 'In your Corpus. It will show up in reflections from here on.';
export const DEGRADED_LINE_START = "We couldn't confirm this reached your Corpus.";

/** A spec's scratch space: folders written under it go with it. */
export interface ScratchSpace {
  /** The scratch directory itself, once the spec's `beforeAll` has made it. */
  root: () => string;
  /** Write a folder of synthetic files under the scratch space; answers its path. */
  writeFolder: (name: string, files: Readonly<Record<string, string | Buffer>>) => string;
}

/**
 * Register a spec's lifecycle: a scratch directory made before its tests and
 * removed after them, and every route a test held or fulfilled dropped as it
 * ends (one can still be pending when a test finishes). Call once, at the top
 * level of the spec.
 */
export function registerSeedSpec(prefix: string): ScratchSpace {
  let scratch = '';
  test.beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), prefix));
  });
  test.afterAll(() => {
    if (scratch !== '') rmSync(scratch, { recursive: true, force: true });
  });
  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });
  return {
    root: () => scratch,
    writeFolder: (name, files) => {
      const root = join(scratch, name);
      for (const [relative, content] of Object.entries(files)) {
        const path = join(root, relative);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
      }
      return root;
    },
  };
}

export function lane(): LaneState {
  const state = readLaneState();
  if (!state) throw new Error('the lane recorded no state, so there is no vault to read');
  if (state.vaultOwnerEmail === '') throw new Error('the lane recorded no vault owner');
  return state;
}

/**
 * The fingerprint the vault records, computed independently: a sha256 over the
 * base64 that travels, exactly the field the vault digests.
 */
export function digestOf(content: string | Buffer): string {
  const base64 = (typeof content === 'string' ? Buffer.from(content, 'utf8') : content).toString(
    'base64',
  );
  return createHash('sha256').update(base64, 'utf8').digest('hex');
}

export function base64Of(content: string | Buffer): string {
  return (typeof content === 'string' ? Buffer.from(content, 'utf8') : content).toString('base64');
}

export async function vaultLedger(page: Page): Promise<VaultLedger> {
  const state = lane();
  const response = await page.request.get(`${state.vaultUrl}/__lane/uploads`, {
    headers: bearer(state.vaultApiKey),
  });
  expect(response.status()).toBe(200);
  return (await response.json()) as VaultLedger;
}

/** The uploads that arrived since `from` uploads had. */
export function uploadsSince(ledger: VaultLedger, from: number): LedgerUpload[] {
  return ledger.received.filter((entry) => entry.path === UPLOAD_PATH).slice(from);
}

export function uploadCount(ledger: VaultLedger): number {
  return ledger.received.filter((entry) => entry.path === UPLOAD_PATH).length;
}

/** The bundle members the vault filed (or deferred) since it had filed `from` (#3993). */
export function bundledSince(ledger: VaultLedger, from: number): LedgerUpload[] {
  return ledger.received.filter((entry) => entry.path === BUNDLE_PATH).slice(from);
}

export function bundledCount(ledger: VaultLedger): number {
  return ledger.received.filter((entry) => entry.path === BUNDLE_PATH).length;
}

/**
 * Let the lane's vault take bundles for the length of `run` (#3993), and
 * withdraw them afterwards whatever happens: every other journey's folder goes
 * one file per request, and the vault is shared across the lane.
 */
export async function withUploadBundles(page: Page, run: () => Promise<void>): Promise<void> {
  const state = lane();
  const advertised = await page.request.post(`${state.vaultUrl}/__lane/advertise-upload-bundle`, {
    headers: bearer(state.vaultApiKey),
  });
  expect(advertised.status()).toBe(200);
  try {
    await run();
  } finally {
    await page.request.post(`${state.vaultUrl}/__lane/withdraw-upload-bundle`, {
      headers: bearer(state.vaultApiKey),
    });
  }
}

export function uploadFragments(ledger: VaultLedger): LedgerFragment[] {
  return ledger.fragments.filter((fragment) => fragment.kind === 'upload');
}

/** The one upload in `uploads` carrying `digest`. */
export function uploadOf(uploads: readonly LedgerUpload[], digest: string): LedgerUpload {
  const matching = uploads.filter((entry) => entry.digest === digest);
  expect(matching).toHaveLength(1);
  return matching[0] as LedgerUpload;
}

function serverLog(): string {
  return readFileSync(lane().serverLogFile, 'utf8');
}

export function serverLogSize(): number {
  return statSync(lane().serverLogFile).size;
}

export function serverLogSince(offset: number): string {
  return serverLog().slice(offset);
}

export function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** Every request the page sends, recorded as the browser sent it. */
export function recordRequests(page: Page): SentRequest[] {
  const sent: SentRequest[] = [];
  page.on('request', (request: Request) => {
    sent.push({
      method: request.method(),
      url: request.url(),
      body: request.postData(),
      at: Date.now(),
    });
  });
  return sent;
}

export function importPosts(sent: readonly SentRequest[]): SentRequest[] {
  return sent.filter(
    (entry) => entry.method === 'POST' && new URL(entry.url).pathname === IMPORT_ROUTE,
  );
}

/** The page's `POST /corpus/import/bundle` requests, in order (#3993). */
export function bundlePosts(sent: readonly SentRequest[]): SentRequest[] {
  return sent.filter(
    (entry) => entry.method === 'POST' && new URL(entry.url).pathname === BUNDLE_ROUTE,
  );
}

/** The members a bundle request declared, in order. */
export function membersOf(entry: SentRequest): string[] {
  if (entry.body === null) return [];
  return (JSON.parse(entry.body) as { members?: string[] }).members ?? [];
}

export function sourcePathOf(entry: SentRequest): string | null {
  if (entry.body === null) return null;
  const body = JSON.parse(entry.body) as { source_relative_path?: string };
  return body.source_relative_path ?? null;
}

/** Log the bound vault owner in through the real login screen. */
export async function loginVaultOwner(page: Page): Promise<void> {
  const state = lane();
  const response = await page.request.post(`${backendUrl()}/auth/login`, {
    data: { email: state.vaultOwnerEmail, password: state.vaultOwnerPassword },
  });
  expect(response.status()).toBe(200);
  const token = ((await response.json()) as { token: string }).token;
  const flags = await page.request.patch(`${backendUrl()}/ui-flags`, {
    headers: bearer(token),
    data: { has_seen_welcome: true },
  });
  expect(flags.status()).toBe(200);
  await page.goto(`${frontendUrl()}/login`);
  await page.getByRole('textbox', { name: 'Email' }).fill(state.vaultOwnerEmail);
  await page.getByRole('textbox', { name: 'Password', exact: true }).fill(state.vaultOwnerPassword);
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('button', { name: 'Open Journal menu' })).toBeVisible();
}

/** The bulk-import notices route (#3878), read and set aside through the API. */
const IMPORT_NOTICES_ROUTE = '/corpus/import/notices';

/**
 * Set aside every bulk-import notice the lane's vault owner has waiting.
 *
 * Every seed spec signs in as the same vault owner, and each upload run that
 * ends leaves that account one notice (#3878), so a spec that counts notices
 * would otherwise count every earlier spec's runs too. Calling this before the
 * run under test leaves exactly that run's notice to count. It goes through the
 * real list and dismiss routes, so nothing is stubbed, and it proves the list
 * reads empty afterwards.
 */
export async function clearImportNotices(page: Page): Promise<void> {
  const state = lane();
  const login = await page.request.post(`${backendUrl()}/auth/login`, {
    data: { email: state.vaultOwnerEmail, password: state.vaultOwnerPassword },
  });
  expect(login.status()).toBe(200);
  const headers = bearer(((await login.json()) as { token: string }).token);
  const listed = await page.request.get(`${backendUrl()}${IMPORT_NOTICES_ROUTE}`, { headers });
  expect(listed.status()).toBe(200);
  const { notices } = (await listed.json()) as { notices: { finished_at: string }[] };
  const newest = notices[0]?.finished_at;
  if (newest !== undefined) {
    const dismissed = await page.request.post(`${backendUrl()}${IMPORT_NOTICES_ROUTE}/dismiss`, {
      headers,
      data: { through: newest },
    });
    expect(dismissed.status()).toBe(204);
  }
  const reread = await page.request.get(`${backendUrl()}${IMPORT_NOTICES_ROUTE}`, { headers });
  expect(await reread.json()).toEqual({ notices: [] });
}

/**
 * What `GET /vault/connection` answers the lane's vault-bound account, which is
 * bound by the deployment-wide `CREEK_VAULT_OWNER_USER_ID` (the pre-per-user
 * path) rather than by a connection of its own. Since #3608 the server reports
 * that binding itself -- connected, from the deployment source, and with no
 * address of any kind -- so the screen's vault-first gate (#3017) reads the real
 * answer and nothing is rewritten at the browser.
 */
const DEPLOYMENT_VAULT_CONNECTION = {
  connected: true,
  source: 'deployment',
  vault_url: null,
  mcp_address: null,
} as const;

/** The path of the Settings screen, which reads the vault's connection on load. */
const SETTINGS_PATH = '/settings';

/**
 * Whether `request` is Settings' own read of the vault connection: a GET of
 * `/vault/connection` made by the document loaded at {@link SETTINGS_PATH}.
 *
 * The document matters. The screen a login lands on reads the same route, and
 * its read can still be in flight when `goto` replaces that document; matching
 * its response then waits on a body the browser discarded with the old page
 * ("Response body is not available … navigated away", or a read that never
 * returns). The frame's URL is read when the request is made, so a request from
 * the document being left is never the one awaited.
 */
function isSettingsVaultRead(request: Request): boolean {
  return (
    request.method() === 'GET' &&
    request.url().endsWith('/vault/connection') &&
    new URL(request.frame().url()).pathname === SETTINGS_PATH
  );
}

/** Open "Bring in what you've written" from Settings, as a person would. */
export async function openSeedScreen(page: Page): Promise<void> {
  const vaultRead = page.waitForRequest(isSettingsVaultRead);
  await page.goto(`${frontendUrl()}${SETTINGS_PATH}`);
  const connection = await (await vaultRead).response();
  if (connection === null) throw new Error('Settings read the vault connection and got no answer');
  // The real server's answer, unaltered: the binding is reported as the
  // deployment source and the operator's vault address is never in it.
  expect(connection.status()).toBe(200);
  expect(await connection.json()).toMatchObject(DEPLOYMENT_VAULT_CONNECTION);
  await page.getByTestId(SETTINGS_ROW).click();
  await expect(page.getByTestId('seed-corpus-screen')).toBeVisible();
  await expect(page.getByTestId('seed-choose-folder-button')).toBeEnabled();
}

/**
 * Choose `folder` through the app's own directory input, and answer what the
 * browser handed the app: each file's `webkitRelativePath`, sorted.
 */
export async function chooseFolder(page: Page, folder: string): Promise<string[]> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('seed-choose-folder-button').click();
  const fileChooser = await chooser;
  expect(fileChooser.isMultiple()).toBe(true);
  await fileChooser.setFiles(folder);
  const relativePaths = await fileChooser
    .element()
    .evaluate((input) =>
      [...((input as HTMLInputElement).files ?? [])].map((file) => file.webkitRelativePath),
    );
  await expect(page.getByTestId('seed-folder-review')).toBeVisible();
  return relativePaths.sort();
}

/** The relative paths the review lists, in order. */
export async function reviewedPaths(page: Page): Promise<string[]> {
  return page.getByTestId(/^seed-folder-path-\d+$/u).allTextContents();
}

export async function startImport(page: Page): Promise<void> {
  const start = page.getByTestId('seed-folder-start');
  await expect(start).toBeEnabled();
  await start.click();
  await expect(page.getByTestId('seed-folder-review')).toHaveCount(0);
}

/** The four counts a run reports, each zero unless named (#3771). */
export interface RunCounts {
  landed?: number;
  failed?: number;
  remaining?: number;
  skipped?: number;
}

/** The summary line the screen shows for `counts`: landed · failed · remaining · skipped. */
export function countsLine({
  landed = 0,
  failed = 0,
  remaining = 0,
  skipped = 0,
}: RunCounts): string {
  return `${landed} landed · ${failed} failed · ${remaining} remaining · ${skipped} skipped`;
}

/** The run row naming `relativePath`; rows are named by path, so two Index.md differ. */
export function runRow(page: Page, relativePath: string): Locator {
  return page
    .getByTestId(/^seed-item-seed-\d+$/u)
    .filter({ hasText: relativePath })
    .last();
}

/**
 * Show every batch's skipped files row by row (#3882): a folder's files left on
 * the device fold into one line by reason under their batch until asked for.
 */
export async function showSkippedFiles(page: Page): Promise<void> {
  const folded = page.getByTestId(/^seed-batch-skipped-toggle-/u).filter({ hasText: /^Show /u });
  await expect(folded.first()).toBeVisible();
  while ((await folded.count()) > 0) await folded.first().click();
}

export async function expectLanded(page: Page, relativePath: string): Promise<void> {
  await expect(runRow(page, relativePath)).toContainText(LANDED_LINE);
}

/** Strings that name the folder or carry its bytes, none of which may surface. */
export function sensitiveNeedles(
  namespace: string,
  contents: ReadonlyArray<string | Buffer>,
): string[] {
  const needles = [namespace, encodeURIComponent(namespace), 'Index.md', '.obsidian', 'app.json'];
  for (const content of contents) {
    needles.push(base64Of(content));
    if (typeof content === 'string') needles.push(content.split('\n')[0] ?? content);
  }
  needles.push(lane().vaultApiKey);
  return needles;
}

export function expectNoneIn(haystack: readonly string[], needles: readonly string[]): void {
  for (const text of haystack) {
    for (const needle of needles) {
      expect(text.includes(needle), `"${needle}" surfaced in ${text.slice(0, 80)}`).toBe(false);
    }
  }
}

/**
 * Record, in the page, every `File` the app reads, by the path the browser gave
 * it. Installed before the app loads, over every way a script can read a Blob.
 */
export async function recordFileReads(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const reads: string[] = [];
    (window as unknown as { __seedReads: string[] }).__seedReads = reads;
    const note = (blob: unknown): void => {
      if (blob instanceof File) reads.push(blob.webkitRelativePath || blob.name);
    };
    const blobMethods = ['arrayBuffer', 'text', 'stream', 'slice', 'bytes'] as const;
    for (const method of blobMethods) {
      const original = (Blob.prototype as unknown as Record<string, unknown>)[method];
      if (typeof original !== 'function') continue;
      Object.defineProperty(Blob.prototype, method, {
        configurable: true,
        writable: true,
        value(this: Blob, ...args: unknown[]) {
          note(this);
          return (original as (...rest: unknown[]) => unknown).apply(this, args);
        },
      });
    }
    const readerMethods = [
      'readAsArrayBuffer',
      'readAsText',
      'readAsDataURL',
      'readAsBinaryString',
    ] as const;
    for (const method of readerMethods) {
      const original = FileReader.prototype[method] as (...rest: unknown[]) => void;
      Object.defineProperty(FileReader.prototype, method, {
        configurable: true,
        writable: true,
        value(this: FileReader, blob: Blob, ...args: unknown[]) {
          note(blob);
          original.call(this, blob, ...args);
        },
      });
    }
  });
}

export async function fileReads(page: Page): Promise<string[]> {
  return page.evaluate(() => [...(window as unknown as { __seedReads: string[] }).__seedReads]);
}
