/* eslint-env jest */
/* global describe, test, expect, beforeEach, afterEach, jest */
import type * as Timers from 'node:timers';

import { Platform } from 'react-native';

import {
  bundleEntries,
  folderDocument,
  incompressible,
} from '@/features/Seed/__tests__/bundleTestSupport';
import {
  FIRST_SEED_BUNDLE_MEMBERS,
  MAX_SEED_BUNDLE_MEMBERS,
  SEED_BUNDLE_MAX_BYTES,
} from '@/features/Seed/bundleSeedFolder';
import type { PickedDocument } from '@/features/Seed/pickSeedDocuments';
import type { SeedItemStatus } from '@/features/Seed/seedRun';
import {
  MAX_SEED_STALLED_BUNDLES,
  noteUploadPageHidden,
  noteUploadPageShown,
  onUploadQueueDrained,
  useUploadQueueStore,
  type UploadQueueDrain,
} from '@/store/useUploadQueueStore';

/**
 * #3993: on the web a folder's small documents go over packed into bundles,
 * one request each, while every document keeps its own row and outcome.
 */

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

const mockFetch = jest.fn() as jest.Mock;
global.fetch = mockFetch as unknown as typeof fetch;

const BUNDLE_URL = 'http://test/corpus/import/bundle';
const IMPORT_URL = 'http://test/corpus/import';
const RETRY_AFTER_SECONDS = 2;

const originalOS = Platform.OS;

function setPlatform(os: typeof Platform.OS): void {
  Object.defineProperty(Platform, 'OS', { value: os, configurable: true });
}

interface SentBundle {
  members: string[];
  content_base64: string;
  source_namespace: string;
  classification: string;
}

type Body = Record<string, unknown>;

function respond(body: unknown, status = 202) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: () => Promise.resolve(body),
  });
}

/** A bundle answered for every member, each by `statusOf(path)`. */
function answered(bundle: SentBundle, statusOf: (path: string) => string = () => 'accepted') {
  return respond({
    destination: 'vault',
    vault_status: 'accepted',
    message: 'answered',
    members: bundle.members.map((path) => ({
      relative_path: path,
      stored: statusOf(path) === 'accepted',
      vault_status: statusOf(path),
      vault_ref: null,
    })),
  });
}

/** A bundle answered for as a whole. */
function whole(vaultStatus: string, retryAfter: number | null = null) {
  return respond({
    destination: 'vault',
    vault_status: vaultStatus,
    retry_after_seconds: retryAfter,
    message: 'whole',
    members: [],
  });
}

function lone(vaultStatus = 'accepted') {
  return respond({
    destination: 'vault',
    stored: vaultStatus === 'accepted',
    vault_status: vaultStatus,
    vault_ref: null,
    tags: [],
    corpus_status: null,
    fragment_id: null,
    message: 'ok',
  });
}

function calls(url: string): Body[] {
  return mockFetch.mock.calls
    .filter((call) => call[0] === url)
    .map((call) => JSON.parse(call[1].body) as Body);
}

function bundlesSent(): SentBundle[] {
  return calls(BUNDLE_URL) as unknown as SentBundle[];
}

function loneSent(): string[] {
  return calls(IMPORT_URL).map((body) => String(body.source_relative_path ?? body.filename));
}

/** Answer each bundle with `onBundle` and each lone upload accepted. */
function serve(onBundle: (bundle: SentBundle, index: number) => Promise<unknown>): void {
  let bundles = 0;
  mockFetch.mockImplementation((url: string, init: { body: string }) => {
    if (url === BUNDLE_URL) {
      const index = bundles;
      bundles += 1;
      return onBundle(JSON.parse(init.body) as SentBundle, index);
    }
    return lone();
  });
}

function statuses(): Record<string, SeedItemStatus> {
  const { run } = useUploadQueueStore.getState();
  return Object.fromEntries(
    run.order.map((id) => [run.items[id]?.name ?? id, run.items[id]?.status ?? 'queued']),
  );
}

function notes(count: number, prefix = 'n'): PickedDocument[] {
  return Array.from({ length: count }, (_, index) =>
    folderDocument(`${prefix}/${index}.md`, `note ${index}`),
  );
}

/** The platform's own timer, which fake timers leave alone. */
const { setTimeout: realTimeout } = jest.requireActual<typeof Timers>('node:timers');

/** One real pause {@link until} takes between looks, in milliseconds. */
const TURN_MS = 5;
/** The most looks {@link until} takes: at least ten seconds of real time. */
const MAX_TURNS = 2_000;

/**
 * Let the queue run, without moving the fake clock, until `ready` holds: the
 * ZIP writer's compression streams settle on real turns of the event loop.
 */
async function until(ready: () => boolean): Promise<void> {
  for (let turn = 0; turn < MAX_TURNS && !ready(); turn += 1) {
    await jest.advanceTimersByTimeAsync(0);
    await new Promise<void>((resolve) => {
      realTimeout(resolve, TURN_MS);
    });
  }
  expect(ready()).toBe(true);
}

/** Let every pending promise and every due timer run. */
async function settleAll(): Promise<void> {
  await jest.runAllTimersAsync();
}

beforeEach(() => {
  jest.useFakeTimers();
  setPlatform('web');
  useUploadQueueStore.getState().reset();
  mockFetch.mockReset();
});

afterEach(() => {
  jest.useRealTimers();
  setPlatform(originalOS);
});

describe('a folder of small documents', () => {
  test('goes over as one bundle, and each document keeps its own row', async () => {
    serve((bundle) => answered(bundle));
    const drains: UploadQueueDrain[] = [];
    const stop = onUploadQueueDrained((drain) => drains.push(drain));
    const documents = [
      folderDocument('Work/Index.md', '# Work'),
      folderDocument('Home/Index.md', '# Home'),
      folderDocument('Inbox.md', 'inbox'),
    ];

    await useUploadQueueStore.getState().enqueue(documents, 'personal');
    stop();

    const [bundle] = bundlesSent();
    expect(bundlesSent()).toHaveLength(1);
    expect(loneSent()).toEqual([]);
    expect(bundle?.members).toEqual(['Work/Index.md', 'Home/Index.md', 'Inbox.md']);
    expect(bundle?.source_namespace).toBe('My Vault');
    expect(bundle?.classification).toBe('personal');
    expect(await bundleEntries(bundle?.content_base64 ?? '')).toEqual([
      { path: 'Work/Index.md', text: '# Work' },
      { path: 'Home/Index.md', text: '# Home' },
      { path: 'Inbox.md', text: 'inbox' },
    ]);
    expect(statuses()).toEqual({
      'Work/Index.md': 'ingested',
      'Home/Index.md': 'ingested',
      'Inbox.md': 'ingested',
    });
    // The pass is pressed for the documents that landed, not the requests made.
    expect(drains).toHaveLength(1);
    expect(drains[0]).toMatchObject({ sent: 3, landed: 3 });
  });

  test('settles each member at its own outcome', async () => {
    serve((bundle) =>
      answered(bundle, (path) => (path === 'b.md' ? 'unsupported_source' : 'degraded')),
    );

    await useUploadQueueStore
      .getState()
      .enqueue([folderDocument('a.md', 'a'), folderDocument('b.md', 'b')], 'personal');

    expect(statuses()).toEqual({ 'a.md': 'degraded', 'b.md': 'unsupported_source' });
  });

  test('sends what cannot share a bundle alone, exactly as today', async () => {
    serve((bundle) => answered(bundle));
    const large = {
      ...folderDocument('Big.md', 'x'),
      size: SEED_BUNDLE_MAX_BYTES,
    };
    const documents = [
      folderDocument('a.md', 'a'),
      folderDocument('Export/conversations.json', '[]'),
      folderDocument('b.md', 'b'),
      folderDocument('Export/chat.zip', 'zip'),
      large,
      folderDocument('c.md', 'c'),
    ];

    await useUploadQueueStore.getState().enqueue(documents, 'personal');

    expect(bundlesSent().map((bundle) => bundle.members)).toEqual([['a.md', 'b.md', 'c.md']]);
    expect(loneSent()).toEqual(['Export/conversations.json', 'Export/chat.zip', 'Big.md']);
    for (const body of calls(IMPORT_URL)) expect(body).not.toHaveProperty('on_conflict');
  });

  test('a lone small note is sent alone: a bundle of one gains nothing', async () => {
    serve((bundle) => answered(bundle));

    await useUploadQueueStore.getState().enqueue([folderDocument('only.md', 'x')], 'personal');

    expect(bundlesSent()).toEqual([]);
    expect(loneSent()).toEqual(['only.md']);
  });

  test('asks with a small first bundle, then never declares more members than the server takes', async () => {
    serve((bundle) => answered(bundle));
    const count = FIRST_SEED_BUNDLE_MEMBERS + MAX_SEED_BUNDLE_MEMBERS + 2;

    await useUploadQueueStore.getState().enqueue(notes(count), 'personal');

    expect(bundlesSent().map((bundle) => bundle.members.length)).toEqual([
      FIRST_SEED_BUNDLE_MEMBERS,
      MAX_SEED_BUNDLE_MEMBERS,
      2,
    ]);
    expect(Object.values(statuses()).every((status) => status === 'ingested')).toBe(true);
  });

  test('never mixes two folders, or two tiers, in one bundle', async () => {
    serve((bundle) => answered(bundle));
    const store = useUploadQueueStore.getState();

    const first = store.enqueue(
      [folderDocument('a.md', 'a', 'One'), folderDocument('b.md', 'b', 'One')],
      'personal',
    );
    const second = store.enqueue(
      [folderDocument('a.md', 'a', 'Two'), folderDocument('b.md', 'b', 'Two')],
      'public',
    );
    await settleAll();
    await Promise.all([first, second]);

    expect(bundlesSent().map((bundle) => [bundle.source_namespace, bundle.classification])).toEqual(
      [
        ['One', 'personal'],
        ['Two', 'public'],
      ],
    );
  });

  test('reads one bundle at a time, never the whole folder at once', async () => {
    const third = Math.floor(SEED_BUNDLE_MAX_BYTES / 3);
    const documents = ['a', 'b', 'c', 'd'].map((id, index) =>
      folderDocument(`${id}.md`, incompressible(third, index + 1)),
    );
    const reads = documents.map((document) =>
      jest.spyOn(document.browserFile as File, 'arrayBuffer'),
    );
    let releaseFirst = (): void => undefined;
    serve((bundle, index) =>
      index === 0
        ? new Promise((resolve) => {
            releaseFirst = () => resolve(answered(bundle));
          })
        : answered(bundle),
    );

    const done = useUploadQueueStore.getState().enqueue(documents, 'personal');
    await until(() => bundlesSent().length > 0);

    expect(bundlesSent().map((bundle) => bundle.members)).toEqual([['a.md', 'b.md']]);
    expect(reads.map((read) => read.mock.calls.length)).toEqual([1, 1, 0, 0]);
    releaseFirst();
    await settleAll();
    await done;
    expect(bundlesSent().map((bundle) => bundle.members)).toEqual([
      ['a.md', 'b.md'],
      ['c.md', 'd.md'],
    ]);
  });
});

describe('a vault that cannot take bundles', () => {
  test('falls back to one file per request for everything not yet landed', async () => {
    serve(() => whole('capability_unsupported'));
    const drains: UploadQueueDrain[] = [];
    const stop = onUploadQueueDrained((drain) => drains.push(drain));

    await useUploadQueueStore.getState().enqueue(notes(3), 'personal');
    stop();

    expect(bundlesSent()).toHaveLength(1);
    // Each document goes once, alone, under its own folder identity.
    expect(loneSent()).toEqual(['n/0.md', 'n/1.md', 'n/2.md']);
    for (const body of calls(IMPORT_URL)) expect(body.source_namespace).toBe('My Vault');
    expect(Object.values(statuses())).toEqual(['ingested', 'ingested', 'ingested']);
    expect(drains[0]).toMatchObject({ sent: 3, landed: 3 });
  });

  test('reads no document twice, and none ahead of its turn beyond the first small bundle', async () => {
    serve(() => whole('capability_unsupported'));
    const documents = notes(FIRST_SEED_BUNDLE_MEMBERS + 2);
    const reads = documents.map((document) =>
      jest.spyOn(document.browserFile as File, 'arrayBuffer'),
    );

    await useUploadQueueStore.getState().enqueue(documents, 'personal');

    expect(reads.map((read) => read.mock.calls.length)).toEqual(documents.map(() => 1));
    const loneBodies = calls(IMPORT_URL);
    expect(loneBodies).toHaveLength(documents.length);
    expect(loneBodies.every((body) => typeof body.content_base64 === 'string')).toBe(true);
    expect(globalThis.atob(String(loneBodies[0]?.content_base64))).toBe('note 0');
  });

  test('a device that cannot write a ZIP sends one file per request, with no error', async () => {
    const platform = globalThis as { CompressionStream?: unknown };
    const original = platform.CompressionStream;
    serve((bundle) => answered(bundle));
    try {
      delete platform.CompressionStream;
      await useUploadQueueStore.getState().enqueue(notes(2), 'personal');
    } finally {
      platform.CompressionStream = original;
    }

    expect(bundlesSent()).toEqual([]);
    expect(loneSent()).toEqual(['n/0.md', 'n/1.md']);
    expect(Object.values(statuses())).toEqual(['ingested', 'ingested']);
  });

  test('a bundle the server refuses outright sends its members alone, each to its own answer', async () => {
    serve(() => respond({ detail: 'invalid' }, 422));

    await useUploadQueueStore.getState().enqueue(notes(2), 'personal');

    expect(bundlesSent()).toHaveLength(1);
    expect(loneSent()).toEqual(['n/0.md', 'n/1.md']);
    expect(Object.values(statuses())).toEqual(['ingested', 'ingested']);
  });
});

describe('a member the vault did not reach', () => {
  test('goes back in line and into a later bundle, never shown as failed', async () => {
    serve((bundle, index) =>
      answered(bundle, (path) => (index === 0 && path !== 'n/0.md' ? 'deferred' : 'accepted')),
    );
    const seen = new Set<SeedItemStatus>();
    const unwatch = useUploadQueueStore.subscribe((state) => {
      const status = state.run.items['seed-1']?.status;
      if (status !== undefined) seen.add(status);
    });

    await useUploadQueueStore.getState().enqueue(notes(3), 'personal');
    unwatch();

    expect(bundlesSent().map((bundle) => bundle.members)).toEqual([
      ['n/0.md', 'n/1.md', 'n/2.md'],
      ['n/1.md', 'n/2.md'],
    ]);
    expect(Object.values(statuses())).toEqual(['ingested', 'ingested', 'ingested']);
    expect([...seen].sort()).toEqual(['ingested', 'queued', 'uploading']);
  });
});

describe('a bundle the vault asks to wait for', () => {
  test('is waited out, its rows showing the wait, and sent again', async () => {
    serve((bundle, index) =>
      index === 0 ? whole('vault_busy', RETRY_AFTER_SECONDS) : answered(bundle),
    );

    const done = useUploadQueueStore.getState().enqueue(notes(2), 'personal');
    await until(() => statuses()['n/0.md'] === 'vault_waiting');

    expect(Object.values(statuses())).toEqual(['vault_waiting', 'vault_waiting']);
    await settleAll();
    await done;
    expect(bundlesSent()).toHaveLength(2);
    expect(bundlesSent()[1]?.content_base64).toBe(bundlesSent()[0]?.content_base64);
    expect(Object.values(statuses())).toEqual(['ingested', 'ingested']);
  });

  test('stopping the batch meanwhile settles every row of the bundle as stopped', async () => {
    serve(() => whole('vault_busy', RETRY_AFTER_SECONDS));

    const done = useUploadQueueStore.getState().enqueue(notes(2), 'personal');
    await until(() => statuses()['n/0.md'] === 'vault_waiting');
    useUploadQueueStore.getState().cancelAll();
    await settleAll();
    await done;

    expect(Object.values(statuses())).toEqual(['cancelled', 'cancelled']);
    expect(bundlesSent()).toHaveLength(1);
  });
});

describe('the rest of what a bundle can come to', () => {
  test('a file that will not open settles on its own row, and its siblings still go', async () => {
    serve((bundle) => answered(bundle));
    const documents = notes(3);
    jest
      .spyOn(documents[1]?.browserFile as File, 'arrayBuffer')
      .mockRejectedValue(new Error('NotReadableError'));

    await useUploadQueueStore.getState().enqueue(documents, 'personal');

    expect(bundlesSent().map((bundle) => bundle.members)).toEqual([['n/0.md', 'n/2.md']]);
    expect(Object.values(statuses())).toEqual(['ingested', 'unreadable', 'ingested']);
  });

  test('bundle after bundle that files nothing settles its members as a busy vault', async () => {
    serve((bundle) => answered(bundle, () => 'deferred'));

    await useUploadQueueStore.getState().enqueue(notes(2), 'personal');

    expect(bundlesSent()).toHaveLength(MAX_SEED_STALLED_BUNDLES);
    expect(Object.values(statuses())).toEqual(['vault_busy', 'vault_busy']);
    expect(useUploadQueueStore.getState().heldIds.size).toBe(2);
  });

  test('a bundle cut off by an app switch is sent once more, as one document is', async () => {
    serve((bundle, index) => {
      if (index > 0) return answered(bundle);
      noteUploadPageHidden();
      noteUploadPageShown();
      return Promise.reject(new TypeError('Load failed'));
    });

    await useUploadQueueStore.getState().enqueue(notes(2), 'personal');

    expect(bundlesSent()).toHaveLength(2);
    expect(Object.values(statuses())).toEqual(['ingested', 'ingested']);
  });

  test('a bundle whose answer stays lost settles every member unconfirmed', async () => {
    serve(() => respond({ detail: 'invalid' }, 500));

    await useUploadQueueStore.getState().enqueue(notes(2), 'personal');

    expect(Object.values(statuses())).toEqual(['unconfirmed', 'unconfirmed']);
    expect(loneSent()).toEqual([]);
  });
});
