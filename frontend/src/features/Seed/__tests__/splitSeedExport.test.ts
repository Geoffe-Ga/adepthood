/* eslint-env jest */
/* global describe, test, expect, jest, afterEach */
import { readZipDirectory, readZipEntry } from '../exportZipReader';
import { writeZip } from '../exportZipWriter';
import type { PickedDocument } from '../pickSeedDocuments';
import {
  EXPORT_PART_MAX_BYTES,
  expandSeedExports,
  isSplitCandidate,
  splitSeedExport,
} from '../splitSeedExport';

import { bytesOf, fileOf, noise, storedZip, textOf } from './exportTestSupport';

/** A picked document over `bytes`, as the web picker returns one. */
function picked(bytes: Uint8Array, name: string, overrides: Partial<PickedDocument> = {}) {
  const document: PickedDocument = {
    name,
    uri: 'blob:picked',
    size: bytes.length,
    seedable: true,
    browserFile: fileOf(bytes, name),
    ...overrides,
  };
  return document;
}

/** Every file inside one part, by path, as text. */
async function filesIn(part: PickedDocument): Promise<Record<string, string>> {
  const file = part.browserFile;
  if (file === undefined) throw new Error('a part carries its bytes');
  const entries = (await readZipDirectory(file)) ?? [];
  const files: Record<string, string> = {};
  for (const entry of entries) {
    files[entry.path] = textOf(await readZipEntry(file, entry));
  }
  return files;
}

interface Conversation {
  id: string;
  title: string;
  mapping: Record<string, { text: string }>;
}

/** `count` ChatGPT-shaped conversations of about `size` characters each. */
function conversations(count: number, size: number): Conversation[] {
  return Array.from({ length: count }, (_unused, index) => ({
    id: `conv-${index}`,
    title: `Conversation ${index}`,
    mapping: { root: { text: noise(size, index + 1) } },
  }));
}

/** Every conversation across `parts`, in the order the parts carry them. */
async function conversationsIn(parts: readonly PickedDocument[]): Promise<Conversation[]> {
  const all: Conversation[] = [];
  for (const part of parts) {
    const files = await filesIn(part);
    expect(Object.keys(files)).toEqual(['conversations.json']);
    all.push(...(JSON.parse(files['conversations.json'] ?? '[]') as Conversation[]));
  }
  return all;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('splitSeedExport on a ChatGPT export', () => {
  test('sends only the conversations, in parts that each fit, losing none', async () => {
    const original = conversations(40, 90_000);
    const zip = storedZip([
      { path: 'user.json', bytes: bytesOf('{"email":"someone@example.com"}') },
      { path: 'file-abc.png', bytes: bytesOf(noise(1_500_000, 7)) },
      { path: 'conversations.json', bytes: bytesOf(JSON.stringify(original)) },
    ]);

    const parts = await splitSeedExport(picked(zip, 'chatgpt-history.zip'));

    expect(parts).not.toBeNull();
    expect(parts!.length).toBeGreaterThan(1);
    for (const part of parts!) {
      expect(part.size).toBeLessThanOrEqual(EXPORT_PART_MAX_BYTES);
      expect(part.browserFile?.size).toBe(part.size);
      expect(part.seedable).toBe(true);
    }
    expect(parts!.map((part) => part.name).slice(0, 2)).toEqual([
      'chatgpt-history.part-0001.zip',
      'chatgpt-history.part-0002.zip',
    ]);
    expect(await conversationsIn(parts!)).toEqual(original);
  });

  test('yields the same parts under the same names every time', async () => {
    const zip = await writeZip([
      { path: 'conversations.json', bytes: bytesOf(JSON.stringify(conversations(30, 80_000))) },
    ]);

    const first = await splitSeedExport(picked(zip, 'export.zip'));
    const second = await splitSeedExport(picked(zip, 'export.zip'));

    expect(first!.map((part) => [part.name, part.size])).toEqual(
      second!.map((part) => [part.name, part.size]),
    );
  });

  test('reads an export wrapped in a folder, and one cut into numbered files', async () => {
    const original = conversations(12, 90_000);
    const zip = storedZip([
      { path: 'export/conversations-001.json', bytes: bytesOf(JSON.stringify(original.slice(6))) },
      {
        path: 'export/conversations-000.json',
        bytes: bytesOf(JSON.stringify(original.slice(0, 6))),
      },
      { path: 'export/deeper/conversations.json', bytes: bytesOf('[{"id":"ignored"}]') },
    ]);

    const parts = await splitSeedExport(picked(zip, 'export.zip'));

    expect(await conversationsIn(parts!)).toEqual(original);
  });

  test('sends a single conversation too big for a part on its own', async () => {
    const original = conversations(1, 1_600_000);
    const zip = storedZip([
      { path: 'conversations.json', bytes: bytesOf(JSON.stringify(original)) },
    ]);

    const parts = await splitSeedExport(picked(zip, 'one.zip'));

    expect(parts).toHaveLength(1);
    expect(parts![0]!.size).toBeGreaterThan(EXPORT_PART_MAX_BYTES);
    expect(await conversationsIn(parts!)).toEqual(original);
  });
});

interface DiscordMessage {
  ID: number;
  Timestamp: string;
  Contents: string;
}

function discordMessages(count: number, size: number, seed: number): DiscordMessage[] {
  return Array.from({ length: count }, (_unused, index) => ({
    ID: seed * 1_000 + index,
    Timestamp: '2024-03-01 10:00:00',
    Contents: noise(size, seed * 100 + index),
  }));
}

describe('splitSeedExport on a Discord export', () => {
  test('keeps each channel with its name and leaves the rest of the package behind', async () => {
    const general = discordMessages(30, 60_000, 1);
    const small = discordMessages(3, 40, 2);
    const zip = storedZip([
      { path: 'account/user.json', bytes: bytesOf('{"email":"someone@example.com"}') },
      { path: 'activity/analytics/events.json', bytes: bytesOf(noise(900_000, 9)) },
      { path: 'messages/index.json', bytes: bytesOf('{"c1":"general"}') },
      { path: 'messages/c1/channel.json', bytes: bytesOf('{"id":"1","name":"general"}') },
      { path: 'messages/c1/messages.json', bytes: bytesOf(JSON.stringify(general)) },
      { path: 'messages/c2/messages.json', bytes: bytesOf(JSON.stringify(small)) },
      { path: 'messages/../messages.json', bytes: bytesOf('[{"ID":1}]') },
    ]);

    const parts = await splitSeedExport(picked(zip, 'discord-package.zip'));

    expect(parts!.length).toBeGreaterThan(1);
    const seen: Record<string, DiscordMessage[]> = {};
    for (const part of parts!) {
      expect(part.size).toBeLessThanOrEqual(EXPORT_PART_MAX_BYTES);
      const files = await filesIn(part);
      for (const [path, text] of Object.entries(files)) {
        expect(path).toMatch(/^messages\/c[12]\/(messages|channel)\.json$/);
        if (path.endsWith('messages.json')) {
          (seen[path] ??= []).push(...(JSON.parse(text) as DiscordMessage[]));
        }
      }
      if ('messages/c1/messages.json' in files) {
        expect(files['messages/c1/channel.json']).toBe('{"id":"1","name":"general"}');
      }
      expect(files['messages/c2/channel.json']).toBeUndefined();
    }
    expect(seen).toEqual({
      'messages/c1/messages.json': general,
      'messages/c2/messages.json': small,
    });
  });

  test("reads a current package's capitalised Messages folder", async () => {
    // Discord's data package has named its top-level folders Account/,
    // Activity/, Messages/ and Servers/ since 2024; a real one carries no
    // lowercase messages/ at all.
    const general = discordMessages(30, 60_000, 6);
    const zip = storedZip([
      { path: 'Account/user.json', bytes: bytesOf('{"email":"someone@example.com"}') },
      { path: 'Activity/analytics/events.json', bytes: bytesOf(noise(900_000, 10)) },
      { path: 'Messages/index.json', bytes: bytesOf('{"c1180597047787802686":"general"}') },
      {
        path: 'Messages/c1180597047787802686/channel.json',
        bytes: bytesOf('{"id":"1180597047787802686","name":"general"}'),
      },
      {
        path: 'Messages/c1180597047787802686/messages.json',
        bytes: bytesOf(JSON.stringify(general)),
      },
    ]);

    const parts = await splitSeedExport(picked(zip, 'discord-geoffe-download.zip'));

    expect(parts).not.toBeNull();
    expect(parts!.length).toBeGreaterThan(1);
    const seen: DiscordMessage[] = [];
    for (const part of parts!) {
      expect(part.size).toBeLessThanOrEqual(EXPORT_PART_MAX_BYTES);
      const files = await filesIn(part);
      for (const path of Object.keys(files)) {
        expect(path).toMatch(/^messages\/c1180597047787802686\/(messages|channel)\.json$/);
      }
      seen.push(
        ...(JSON.parse(files['messages/c1180597047787802686/messages.json']!) as DiscordMessage[]),
      );
    }
    expect(seen).toEqual(general);
  });

  test('carries on without a channel.json it cannot use', async () => {
    const messages = discordMessages(14, 60_000, 3);
    const zip = storedZip([
      { path: 'messages/c9/channel.json', bytes: bytesOf(noise(70_000)) },
      { path: 'messages/c9/messages.json', bytes: bytesOf(JSON.stringify(messages)) },
    ]);

    const parts = await splitSeedExport(picked(zip, 'discord.zip'));

    const paths = new Set<string>();
    for (const part of parts!) Object.keys(await filesIn(part)).forEach((path) => paths.add(path));
    expect([...paths]).toEqual(['messages/c9/messages.json']);
  });
});

describe('splitSeedExport on a loose .json', () => {
  test('regroups a conversations.json into conversation parts', async () => {
    const original = conversations(20, 90_000);

    const parts = await splitSeedExport(
      picked(bytesOf(JSON.stringify(original)), 'conversations.json'),
    );

    expect(parts!.map((part) => part.name)[0]).toBe('conversations.part-0001.zip');
    expect(await conversationsIn(parts!)).toEqual(original);
  });

  test('files loose Discord messages where a channel keeps them', async () => {
    for (const messages of [
      discordMessages(16, 60_000, 4),
      discordMessages(16, 60_000, 5).map((message) => ({
        id: message.ID,
        timestamp: message.Timestamp,
        content: message.Contents,
      })),
    ]) {
      const parts = await splitSeedExport(
        picked(bytesOf(JSON.stringify(messages)), 'messages.json'),
      );

      const files = await filesIn(parts![0]!);
      expect(Object.keys(files)).toEqual(['messages/unknown/messages.json']);
    }
  });

  test('treats a list of anything else as conversations and lets the vault decide', async () => {
    const values = Array.from({ length: 900 }, (_unused, index) => noise(1_000, index + 1));

    const parts = await splitSeedExport(picked(bytesOf(JSON.stringify(values)), 'list.json'));

    expect(Object.keys(await filesIn(parts![0]!))).toEqual(['conversations.json']);
  });

  test('leaves a .json that is not one big list as it is', async () => {
    const claude = { conversations: conversations(10, 90_000) };

    await expect(
      splitSeedExport(picked(bytesOf(JSON.stringify(claude)), 'claude.json')),
    ).resolves.toBeNull();
  });
});

describe('what is left as it is', () => {
  const big = bytesOf(noise(EXPORT_PART_MAX_BYTES + 10));

  test.each([
    ['a file small enough to go over whole', picked(bytesOf('[{"mapping":{}}]'), 'small.json')],
    ['a kind of file that is not an export', picked(big, 'notes.pdf')],
    ['a file the vault cannot read', picked(big, 'big.zip', { seedable: false })],
    ['a file already skipped', picked(big, 'big.zip', { skipped: 'subscriber_data' })],
    ['a file with no browser handle', { ...picked(big, 'big.zip'), browserFile: undefined }],
  ])('%s', async (_label, document) => {
    expect(isSplitCandidate(document as PickedDocument)).toBe(false);
    await expect(splitSeedExport(document as PickedDocument)).resolves.toBeNull();
  });

  test('a file whose size the picker did not report is measured from the file', () => {
    expect(isSplitCandidate(picked(big, 'big.zip', { size: null }))).toBe(true);
  });

  test('an archive that is not a zip, or holds no conversations', async () => {
    const substack = storedZip([
      { path: 'posts.csv', bytes: bytesOf('post_id,title') },
      { path: 'posts/1.hello.html', bytes: big },
    ]);
    const empty = storedZip([
      { path: 'conversations.json', bytes: bytesOf('[]') },
      { path: 'padding.bin', bytes: big },
    ]);
    const object = storedZip([
      { path: 'conversations.json', bytes: bytesOf('{"not":"a list"}') },
      { path: 'padding.bin', bytes: big },
    ]);

    for (const bytes of [big, substack, empty, object]) {
      await expect(splitSeedExport(picked(bytes, 'archive.zip'))).resolves.toBeNull();
    }
  });

  test('an archive whose conversations cannot be opened', async () => {
    const encrypted = storedZip(
      [{ path: 'conversations.json', bytes: bytesOf(JSON.stringify(conversations(2, 500_000))) }],
      { encrypted: true },
    );

    await expect(splitSeedExport(picked(encrypted, 'locked.zip'))).resolves.toBeNull();
  });

  test('an export on a device without compression streams', () => {
    const original = globalThis.CompressionStream;
    Object.defineProperty(globalThis, 'CompressionStream', {
      value: undefined,
      configurable: true,
    });
    try {
      expect(isSplitCandidate(picked(big, 'big.zip'))).toBe(false);
    } finally {
      Object.defineProperty(globalThis, 'CompressionStream', {
        value: original,
        configurable: true,
      });
    }
  });
});

describe('expandSeedExports', () => {
  test('returns ordinary documents untouched and says nothing', async () => {
    const documents = [picked(bytesOf('# note'), 'note.md'), picked(bytesOf('x'), 'x.txt')];
    const onNotice = jest.fn();

    const expanded = await expandSeedExports(documents, onNotice);

    expect(expanded).toEqual(documents);
    expect(onNotice).not.toHaveBeenCalled();
  });

  test('swaps a large export for its parts, in place, and says so', async () => {
    const note = picked(bytesOf('# note'), 'note.md');
    const zip = storedZip([
      { path: 'conversations.json', bytes: bytesOf(JSON.stringify(conversations(30, 90_000))) },
    ]);
    const onNotice = jest.fn();

    const expanded = await expandSeedExports(
      [note, picked(zip, 'chatgpt-history.zip'), note],
      onNotice,
    );

    const names = expanded.map((document) => document.name);
    expect(names[0]).toBe('note.md');
    expect(names[names.length - 1]).toBe('note.md');
    expect(
      names.slice(1, -1).every((name) => /^chatgpt-history\.part-\d{4}\.zip$/.test(name)),
    ).toBe(true);
    expect(onNotice).toHaveBeenNthCalledWith(1, 'Opening chatgpt-history.zip on this device…');
    const last = onNotice.mock.calls.at(-1)?.[0] as string;
    expect(last).toContain(`going over in ${names.length - 2} parts`);
    expect(last).toContain('stays on this device');
  });

  test('keeps a large file it could not open, and clears the opening line', async () => {
    const pdfLike = picked(bytesOf(noise(EXPORT_PART_MAX_BYTES + 10)), 'not-an-export.zip');
    const onNotice = jest.fn();

    const expanded = await expandSeedExports([pdfLike], onNotice);

    expect(expanded).toEqual([pdfLike]);
    expect(onNotice).toHaveBeenLastCalledWith(null);
  });

  test('a folder import keeps each part under the folder it came from', async () => {
    const zip = storedZip([
      { path: 'conversations.json', bytes: bytesOf(JSON.stringify(conversations(1, 900_000))) },
    ]);
    const document = picked(zip, 'gpt.zip', {
      source: { namespace: 'My Vault', relativePath: 'Exports/gpt.zip' },
    });
    const onNotice = jest.fn();

    const [part] = await expandSeedExports([document], onNotice);

    expect(part?.source).toEqual({
      namespace: 'My Vault',
      relativePath: 'Exports/gpt.part-0001.zip',
    });
    expect(onNotice.mock.calls.at(-1)?.[0]).toContain('as one smaller file');
  });

  test('each part keeps the privacy level its export was marked with, and gains none', async () => {
    const zip = storedZip([
      { path: 'conversations.json', bytes: bytesOf(JSON.stringify(conversations(1, 900_000))) },
    ]);
    const marked = { ...picked(zip, 'marked.zip'), tier: 'public' as const };

    const expanded = await expandSeedExports([marked, picked(zip, 'plain.zip')], jest.fn());

    expect(expanded.map((document) => document.tier)).toEqual(['public', undefined]);
  });
});
