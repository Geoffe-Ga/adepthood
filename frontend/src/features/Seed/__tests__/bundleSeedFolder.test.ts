/* eslint-env jest */
/* global describe, test, expect, jest, afterEach */
import {
  canBundleSeedDocuments,
  isSeedBundleCandidate,
  MAX_SEED_BUNDLE_MEMBERS,
  packSeedBundle,
  planSeedBundle,
  SEED_BUNDLE_MAX_BYTES,
  SEED_BUNDLE_MEMBER_MAX_BYTES,
  type SeedBundleItem,
} from '../bundleSeedFolder';
import type { PickedDocument } from '../pickSeedDocuments';
import { EXPORT_PART_MAX_BYTES } from '../splitSeedExport';

import { bundleEntries, folderDocument, incompressible } from './bundleTestSupport';

function item(id: string, relativePath: string, content: string | Uint8Array): SeedBundleItem {
  return { id, document: folderDocument(relativePath, content) };
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('which folder documents may share a bundle', () => {
  test('an ordinary small note from a folder may', () => {
    expect(isSeedBundleCandidate(folderDocument('Work/Index.md', '# Work'))).toBe(true);
  });

  test.each(['export.zip', 'conversations.json', 'Notes.ZIP', 'data.JSON'])(
    '%s always goes alone, as today',
    (name) => {
      expect(isSeedBundleCandidate(folderDocument(`Exports/${name}`, '{}'))).toBe(false);
    },
  );

  test('a document too large to share a bundle with anything else goes alone', () => {
    const large = { ...folderDocument('Big.md', 'x'), size: SEED_BUNDLE_MEMBER_MAX_BYTES + 1 };
    const fits = { ...folderDocument('Fits.md', 'x'), size: SEED_BUNDLE_MEMBER_MAX_BYTES };

    expect(isSeedBundleCandidate(large)).toBe(false);
    expect(isSeedBundleCandidate(fits)).toBe(true);
  });

  test('a document of unknown size, a skipped one, an unsendable one or a loose pick goes alone', () => {
    const note = folderDocument('Note.md', 'note');
    expect(isSeedBundleCandidate({ ...note, size: null })).toBe(false);
    expect(isSeedBundleCandidate({ ...note, skipped: 'hidden_file' })).toBe(false);
    expect(isSeedBundleCandidate({ ...note, seedable: false })).toBe(false);
    const loose: PickedDocument = {
      name: note.name,
      uri: '',
      size: note.size,
      seedable: true,
      ...(note.browserFile === undefined ? {} : { browserFile: note.browserFile }),
    };
    expect(isSeedBundleCandidate(loose)).toBe(false);
    const native: PickedDocument = {
      name: note.name,
      uri: 'file:///Note.md',
      size: note.size,
      seedable: true,
      ...(note.source === undefined ? {} : { source: note.source }),
    };
    expect(isSeedBundleCandidate(native)).toBe(false);
  });

  test('only where the device can write a ZIP', () => {
    expect(canBundleSeedDocuments()).toBe(true);
    const platform = globalThis as { CompressionStream?: unknown };
    const original = platform.CompressionStream;
    try {
      delete platform.CompressionStream;
      expect(canBundleSeedDocuments()).toBe(false);
    } finally {
      platform.CompressionStream = original;
    }
  });
});

describe('the bound one bundle is held to', () => {
  test('is the ceiling one part of a large export is held to', () => {
    expect(SEED_BUNDLE_MAX_BYTES).toBe(EXPORT_PART_MAX_BYTES);
    expect(SEED_BUNDLE_MEMBER_MAX_BYTES * 2).toBeLessThanOrEqual(SEED_BUNDLE_MAX_BYTES);
  });
});

describe('grouping a folder into bundles', () => {
  test('takes documents greedily in manifest order until the next would not fit', () => {
    const quarter = Math.floor(SEED_BUNDLE_MAX_BYTES / 4);
    const items = ['a', 'b', 'c', 'd', 'e'].map((id) => ({
      id,
      document: { ...folderDocument(`${id}.md`, id), size: quarter },
    }));

    expect(planSeedBundle(items).map((taken) => taken.id)).toEqual(['a', 'b', 'c']);
  });

  test('never declares more members than the server takes', () => {
    const items = Array.from({ length: MAX_SEED_BUNDLE_MEMBERS + 3 }, (_, index) =>
      item(`n${index}`, `n${index}.md`, 'x'),
    );

    expect(planSeedBundle(items)).toHaveLength(MAX_SEED_BUNDLE_MEMBERS);
  });

  test('takes no more than a smaller bound when one is asked for', () => {
    const items = ['a', 'b', 'c', 'd'].map((id) => item(id, `${id}.md`, id));

    expect(planSeedBundle(items, 2).map((taken) => taken.id)).toEqual(['a', 'b']);
    expect(planSeedBundle(items, MAX_SEED_BUNDLE_MEMBERS * 2)).toHaveLength(4);
  });

  test('reads only as far as it takes', () => {
    let pulled = 0;
    function* lazily(): Generator<SeedBundleItem> {
      for (let index = 0; index < MAX_SEED_BUNDLE_MEMBERS * 2; index += 1) {
        pulled += 1;
        yield item(`n${index}`, `n${index}.md`, 'x');
      }
    }

    planSeedBundle(lazily());

    expect(pulled).toBeLessThanOrEqual(MAX_SEED_BUNDLE_MEMBERS + 1);
  });

  test('always takes the first document, so a plan is never empty while one waits', () => {
    const only = { ...folderDocument('Fits.md', 'x'), size: SEED_BUNDLE_MEMBER_MAX_BYTES };

    expect(planSeedBundle([{ id: 'a', document: only }])).toHaveLength(1);
    expect(planSeedBundle([])).toEqual([]);
  });
});

describe('packing one bundle', () => {
  test('writes a ZIP holding exactly its members, under their folder paths, in order', async () => {
    const items = [
      item('a', 'Work/Index.md', '# Work'),
      item('b', 'Home/Index.md', '# Home'),
      item('c', 'Älter/Notiz.md', 'ein Satz'),
    ];

    const packed = await packSeedBundle(items);

    expect(packed.members.map((member) => member.id)).toEqual(['a', 'b', 'c']);
    expect(packed.contents.map((bytes) => new TextDecoder().decode(bytes))).toEqual([
      '# Work',
      '# Home',
      'ein Satz',
    ]);
    expect(packed.settled).toEqual([]);
    expect(packed.later).toEqual([]);
    expect(packed.alone).toEqual([]);
    expect(await bundleEntries(packed.contentBase64)).toEqual([
      { path: 'Work/Index.md', text: '# Work' },
      { path: 'Home/Index.md', text: '# Home' },
      { path: 'Älter/Notiz.md', text: 'ein Satz' },
    ]);
  });

  test('settles an empty or unopenable file on the device and leaves it out', async () => {
    const broken = item('b', 'Broken.md', 'gone');
    jest
      .spyOn(broken.document.browserFile as File, 'arrayBuffer')
      .mockRejectedValue(new Error('NotReadableError'));
    const items = [item('a', 'Kept.md', 'kept'), broken, item('c', 'Empty.md', '')];

    const packed = await packSeedBundle(items);

    expect(packed.members.map((member) => member.id)).toEqual(['a']);
    expect(packed.settled).toEqual([
      { item: broken, status: 'unreadable' },
      { item: items[2], status: 'unreadable' },
    ]);
    expect(await bundleEntries(packed.contentBase64)).toEqual([{ path: 'Kept.md', text: 'kept' }]);
  });

  test('halves a group whose written ZIP is past the ceiling, and leaves the rest for later', async () => {
    const third = Math.floor(SEED_BUNDLE_MAX_BYTES / 3);
    // Barely compressible text, so the ZIP is as large as its members.
    const items = ['a', 'b', 'c', 'd'].map((id, index) =>
      item(id, `${id}.md`, incompressible(third, index + 1)),
    );

    const packed = await packSeedBundle(items);

    expect(packed.members.map((member) => member.id)).toEqual(['a', 'b']);
    expect(packed.later.map((member) => member.id)).toEqual(['c', 'd']);
    expect(globalThis.atob(packed.contentBase64).length).toBeLessThanOrEqual(SEED_BUNDLE_MAX_BYTES);
  });

  test('sends a document alone when even it alone does not fit', async () => {
    const huge = item('a', 'Huge.md', incompressible(SEED_BUNDLE_MAX_BYTES + 1));

    const packed = await packSeedBundle([huge]);

    expect(packed.members).toEqual([]);
    expect(packed.alone).toEqual([huge]);
    expect(packed.contentBase64).toBe('');
  });

  test('sends nothing when nothing of the group could be read', async () => {
    const packed = await packSeedBundle([item('a', 'Empty.md', '')]);

    expect(packed.members).toEqual([]);
    expect(packed.contentBase64).toBe('');
  });
});
