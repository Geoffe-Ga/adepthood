/* eslint-env jest */
/* global describe, test, expect */
import {
  canReadZip,
  MAX_ZIP_DIRECTORY_BYTES,
  readZipDirectory,
  readZipEntry,
  streamZipEntry,
  type ByteSource,
} from '../exportZipReader';
import { canWriteZip, crc32, writeZip } from '../exportZipWriter';

import { bytesOf, fileOf, noise, storedZip, textOf } from './exportTestSupport';

/** `bytes` as a source that also counts how much of itself was read. */
function countingSource(bytes: Uint8Array): ByteSource & { read: number } {
  const file = fileOf(bytes, 'archive.zip');
  const source = {
    size: file.size,
    read: 0,
    slice(start: number, end: number) {
      source.read += Math.max(0, Math.min(end, file.size) - start);
      return file.slice(start, end);
    },
  };
  return source;
}

async function entriesOf(bytes: Uint8Array) {
  const entries = await readZipDirectory(fileOf(bytes, 'archive.zip'));
  if (entries === null) throw new Error('not read as a zip');
  return entries;
}

describe('crc32', () => {
  test('matches the published check value', () => {
    expect(crc32(bytesOf('123456789'))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0);
  });
});

describe('the platform', () => {
  test('can read and write archives here', () => {
    expect(canReadZip()).toBe(true);
    expect(canWriteZip()).toBe(true);
  });
});

describe('writeZip and readZipDirectory', () => {
  test('round-trip names, sizes and contents', async () => {
    const long = noise(300_000);
    const zip = await writeZip([
      { path: 'conversations.json', bytes: bytesOf('[{"a":1}]') },
      { path: 'messages/c1/héllo.json', bytes: bytesOf(long) },
      { path: 'empty.txt', bytes: new Uint8Array(0) },
    ]);
    const source = fileOf(zip, 'out.zip');

    const entries = await entriesOf(zip);

    expect(entries.map((entry) => [entry.path, entry.size])).toEqual([
      ['conversations.json', 9],
      ['messages/c1/héllo.json', long.length],
      ['empty.txt', 0],
    ]);
    const [first, second, third] = entries;
    expect(textOf(await readZipEntry(source, first!))).toBe('[{"a":1}]');
    expect(textOf(await readZipEntry(source, second!))).toBe(long);
    expect((await readZipEntry(source, third!)).length).toBe(0);
  });

  test('an archive with no files is still an archive', async () => {
    await expect(entriesOf(await writeZip([]))).resolves.toEqual([]);
  });
});

describe('readZipDirectory', () => {
  test('reads stored entries, past a trailing comment', async () => {
    const zip = storedZip(
      [
        { path: 'a.json', bytes: bytesOf('[1]') },
        { path: 'dir/b.json', bytes: bytesOf('[2,3]') },
      ],
      { comment: 'made by a test' },
    );
    const source = fileOf(zip, 'stored.zip');

    const entries = await entriesOf(zip);

    expect(entries.map((entry) => entry.path)).toEqual(['a.json', 'dir/b.json']);
    expect(textOf(await readZipEntry(source, entries[1]!))).toBe('[2,3]');
  });

  test('reads sizes and offsets kept in zip64 records', async () => {
    const zip = storedZip(
      [
        { path: 'a.json', bytes: bytesOf('[1]') },
        { path: 'b.json', bytes: bytesOf('["two"]') },
      ],
      { zip64: true },
    );

    const entries = await entriesOf(zip);

    expect(entries.map((entry) => [entry.path, entry.size, entry.compressedSize])).toEqual([
      ['a.json', 3, 3],
      ['b.json', 7, 7],
    ]);
    expect(textOf(await readZipEntry(fileOf(zip, 'z.zip'), entries[1]!))).toBe('["two"]');
  });

  test('opens only the entry asked for, not the archive around it', async () => {
    const picture = bytesOf(noise(600_000));
    const zip = storedZip([
      { path: 'picture.png', bytes: picture },
      { path: 'conversations.json', bytes: bytesOf('[{"a":1}]') },
    ]);
    const source = countingSource(zip);

    const entries = await readZipDirectory(source);
    const wanted = entries?.find((entry) => entry.path === 'conversations.json');
    const text = textOf(await readZipEntry(source, wanted!));

    expect(text).toBe('[{"a":1}]');
    expect(source.read).toBeLessThan(picture.length / 2);
  });

  test.each([
    ['too short to be one', new Uint8Array(5)],
    ['plain text', bytesOf(noise(4_000))],
    ['a directory cut off', storedZip([{ path: 'a.json', bytes: bytesOf('[1]') }]).slice(8)],
  ])('answers null for bytes that are not a zip: %s', async (_label, bytes) => {
    await expect(readZipDirectory(fileOf(bytes, 'x.zip'))).resolves.toBeNull();
  });

  test('answers null when the directory does not hold the entries it counts', async () => {
    const zip = storedZip([{ path: 'a.json', bytes: bytesOf('[1]') }]);
    // The count sits ten bytes into the end record, which is the last 22.
    zip[zip.length - 22 + 10] = 2;

    await expect(readZipDirectory(fileOf(zip, 'x.zip'))).resolves.toBeNull();
  });

  test('answers null for a zip64 archive whose zip64 records are missing', async () => {
    const zip = storedZip([{ path: 'a.json', bytes: bytesOf('[1]') }], { zip64: true });
    const endOnly = zip.slice(zip.length - 22);
    const broken = zip.slice();
    // Blank the locator's signature, 20 bytes ahead of the end record.
    broken.fill(0, zip.length - 22 - 20, zip.length - 22 - 16);

    await expect(readZipDirectory(fileOf(endOnly, 'x.zip'))).resolves.toBeNull();
    await expect(readZipDirectory(fileOf(broken, 'x.zip'))).resolves.toBeNull();
  });

  test('answers null for a zip64 archive whose end record is not where it says', async () => {
    const zip = storedZip([{ path: 'a.json', bytes: bytesOf('[1]') }], { zip64: true });
    // Blank the zip64 end record's signature: 56 bytes ahead of the locator.
    zip.fill(0, zip.length - 22 - 20 - 56, zip.length - 22 - 20 - 52);

    await expect(readZipDirectory(fileOf(zip, 'x.zip'))).resolves.toBeNull();
  });

  test('declines a directory too large to index on a phone', async () => {
    const zip = storedZip([{ path: 'a.json', bytes: bytesOf('[1]') }]);
    const view = new DataView(zip.buffer);
    view.setUint32(zip.length - 22 + 12, MAX_ZIP_DIRECTORY_BYTES + 1, true);

    await expect(readZipDirectory(fileOf(zip, 'x.zip'))).resolves.toBeNull();
  });

  test('declines a directory that claims to run past the end of the file', async () => {
    const zip = storedZip([{ path: 'a.json', bytes: bytesOf('[1]') }]);
    const view = new DataView(zip.buffer);
    view.setUint32(zip.length - 22 + 16, zip.length, true);

    await expect(readZipDirectory(fileOf(zip, 'x.zip'))).resolves.toBeNull();
  });
});

describe('streamZipEntry', () => {
  const sink = (): void => undefined;

  test('refuses an encrypted entry and an unknown compression method', async () => {
    const encrypted = storedZip([{ path: 'a.json', bytes: bytesOf('[1]') }], { encrypted: true });
    const bzip = storedZip([{ path: 'a.json', bytes: bytesOf('[1]') }], { method: 12 });

    for (const zip of [encrypted, bzip]) {
      const [entry] = await entriesOf(zip);
      await expect(streamZipEntry(fileOf(zip, 'x.zip'), entry!, sink)).rejects.toThrow(
        'not readable',
      );
    }
  });

  test('refuses an entry that is not where the directory says', async () => {
    const zip = storedZip([{ path: 'a.json', bytes: bytesOf('[1]') }]);
    const [entry] = await entriesOf(zip);
    const source = fileOf(zip, 'x.zip');

    await expect(streamZipEntry(source, { ...entry!, headerOffset: 3 }, sink)).rejects.toThrow(
      'header missing',
    );
    await expect(
      streamZipEntry(source, { ...entry!, compressedSize: zip.length }, sink),
    ).rejects.toThrow('past the end');
  });

  test('fails on deflate data that is damaged', async () => {
    const zip = storedZip([{ path: 'a.json', bytes: bytesOf(noise(2_000)) }], { method: 8 });
    const [entry] = await entriesOf(zip);

    await expect(streamZipEntry(fileOf(zip, 'x.zip'), entry!, sink)).rejects.toThrow();
  });

  test('waits for a sink that takes its time', async () => {
    const zip = await writeZip([{ path: 'a.json', bytes: bytesOf(noise(200_000)) }]);
    const [entry] = await entriesOf(zip);
    let received = 0;

    await streamZipEntry(fileOf(zip, 'x.zip'), entry!, async (chunk) => {
      await Promise.resolve();
      received += chunk.length;
    });

    expect(received).toBe(200_000);
  });
});
