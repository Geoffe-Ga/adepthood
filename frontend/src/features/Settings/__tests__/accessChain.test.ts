import { describe, expect, it } from '@jest/globals';

import { canonicalLine, checkChain, rowHash, sha256Hex, type ChainRow } from '../accessChain';

/**
 * The four rows of Creek's published ``access-log`` success cell (contract
 * 0.54, Creek-Vault e9c7d952), whose ``prev`` values and head the producer
 * computed. The device must re-hash them byte for byte, or a writer would be
 * shown a false "history changed".
 */
const PUBLISHED: readonly [ChainRow, ChainRow, ChainRow, ChainRow] = [
  {
    at: '2026-11-30T09:14:03Z',
    consumer: 'adepthood',
    on_behalf_of: 's_7f3a9c',
    outcome: 'admitted',
    prev: '0000000000000000000000000000000000000000000000000000000000000000',
    returns_content: true,
    seq: 1,
    tool: 'creek.reflect',
    operator_reason: null,
  },
  {
    at: '2026-11-30T09:20:41Z',
    consumer: 'adepthood',
    on_behalf_of: 's_7f3a9c',
    outcome: 'admitted',
    prev: '507fa1e24946b82129aa28d63666f30ca032c1473a3ce28beb00ab951852e7bf',
    returns_content: false,
    seq: 2,
    tool: 'creek.journal',
    operator_reason: null,
  },
  {
    at: '2026-11-30T11:02:17Z',
    consumer: 'claude-desktop',
    on_behalf_of: null,
    outcome: 'refused',
    prev: 'b3772a53504a4660430c6594d8faff33679281c48b518dfa47ab212c1c0f2c48',
    returns_content: false,
    seq: 3,
    tool: 'creek.purge.vault',
    operator_reason: null,
  },
  {
    at: '2026-11-30T14:40:09Z',
    consumer: 'operator-grant:g_41c9e2',
    on_behalf_of: null,
    operator_reason: 'owner_requested_support',
    outcome: 'admitted',
    prev: 'bb0411cdb7efaca6051694854be9bdadfc6982141d9d14fde42b34c2b635d212',
    returns_content: true,
    seq: 4,
    tool: 'creek.wheel',
  },
];
const PUBLISHED_HEAD = '708c4719563c1cdfbefc745850c26ab64bba33d8b05a08ddee435a0941dd7c59';
const GENESIS = { seq: 0, hash: '0'.repeat(64) };

describe('sha256Hex', () => {
  it('matches the standard test vectors', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256Hex('a'.repeat(1000))).toBe(
      '41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3',
    );
  });
});

describe('canonicalLine', () => {
  it('sorts keys, drops whitespace and omits a missing operator reason', () => {
    expect(canonicalLine(PUBLISHED[2])).toBe(
      '{"at":"2026-11-30T11:02:17Z","consumer":"claude-desktop","on_behalf_of":null,' +
        '"outcome":"refused","prev":"b3772a53504a4660430c6594d8faff33679281c48b518dfa47ab212c1c0f2c48",' +
        '"returns_content":false,"seq":3,"tool":"creek.purge.vault"}',
    );
  });

  it('escapes non-ASCII as Python ensure_ascii does', () => {
    const row = { ...PUBLISHED[2], consumer: 'café-agent' };
    expect(canonicalLine(row)).toContain('"consumer":"caf\\u00e9-agent"');
  });
});

describe('rowHash', () => {
  it("chains each published row to the next row's prev and the last to the head", () => {
    expect(rowHash(PUBLISHED[0])).toBe(PUBLISHED[1].prev);
    expect(rowHash(PUBLISHED[1])).toBe(PUBLISHED[2].prev);
    expect(rowHash(PUBLISHED[2])).toBe(PUBLISHED[3].prev);
    expect(rowHash(PUBLISHED[3])).toBe(PUBLISHED_HEAD);
  });
});

describe('checkChain', () => {
  it('accepts a first look from genesis and remembers the last row', () => {
    const result = checkChain(GENESIS, { since: 0, link: null, tail: [...PUBLISHED] });
    expect(result).toEqual({ kind: 'ok', head: { seq: 4, hash: PUBLISHED_HEAD } });
  });

  it('accepts rows that continue the remembered head', () => {
    const head = { seq: 2, hash: rowHash(PUBLISHED[1]) };
    const result = checkChain(head, { since: 2, link: PUBLISHED[1], tail: PUBLISHED.slice(2) });
    expect(result).toEqual({ kind: 'ok', head: { seq: 4, hash: PUBLISHED_HEAD } });
  });

  it('keeps the head when nothing is new', () => {
    const head = { seq: 4, hash: PUBLISHED_HEAD };
    expect(checkChain(head, { since: 4, link: PUBLISHED[3], tail: [] })).toEqual({
      kind: 'ok',
      head,
    });
  });

  it('warns when a row already seen was removed on the server and the rest renumbered', () => {
    // The device saw rows 1-4. Row 2 was deleted and rows 3-4 re-chained as 2-3,
    // so the server no longer holds a row 4 at all.
    const head = { seq: 4, hash: PUBLISHED_HEAD };
    const renumbered: ChainRow = { ...PUBLISHED[2], seq: 2, prev: rowHash(PUBLISHED[0]) };
    const last: ChainRow = { ...PUBLISHED[3], seq: 3, prev: rowHash(renumbered) };
    expect(checkChain(head, { since: 4, link: null, tail: [] })).toEqual({
      kind: 'changed',
      reason: 'head_row_missing',
    });
    expect(
      checkChain({ seq: 3, hash: rowHash(PUBLISHED[2]) }, { since: 3, link: last, tail: [] }),
    ).toEqual({ kind: 'changed', reason: 'head_row_differs' });
  });

  it('warns when the head row now hashes differently', () => {
    const head = { seq: 3, hash: rowHash(PUBLISHED[2]) };
    const tampered = { ...PUBLISHED[2], tool: 'creek.reflect' };
    expect(checkChain(head, { since: 3, link: tampered, tail: [PUBLISHED[3]] }).kind).toBe(
      'changed',
    );
  });

  it('warns when the new rows do not extend the head', () => {
    const head = { seq: 2, hash: rowHash(PUBLISHED[1]) };
    const foreign = { ...PUBLISHED[2], prev: 'f'.repeat(64) };
    expect(checkChain(head, { since: 2, link: PUBLISHED[1], tail: [foreign] }).kind).toBe(
      'changed',
    );
  });

  it('warns on a gap in seq', () => {
    const head = { seq: 1, hash: rowHash(PUBLISHED[0]) };
    expect(
      checkChain(head, { since: 1, link: PUBLISHED[0], tail: [PUBLISHED[2], PUBLISHED[3]] }).kind,
    ).toBe('changed');
  });

  it('warns when the server answers for a different head than the one remembered', () => {
    const head = { seq: 2, hash: rowHash(PUBLISHED[1]) };
    expect(checkChain(head, { since: 1, link: PUBLISHED[0], tail: [] }).kind).toBe('changed');
  });
});

describe('sha256Hex over non-ASCII', () => {
  it('hashes the UTF-8 bytes of two-, three- and four-byte characters', () => {
    expect(sha256Hex('\u00e9')).toBe(
      '4a99557e4033c3539de2eb65472017cad5f9557f7a0625a09f1c3f6e2ba69c4c',
    );
    expect(sha256Hex('\u20ac')).toBe(
      'c4cc90ed3d26f12d4b08a75140970a7904035c31cbb4515a83f19b9003c00d1d',
    );
    expect(sha256Hex('\u{1F600}')).toBe(
      'f0443a342c5ef54783a111b51ba56c938e474c32324d90c3a60c9c8e3a37e2d9',
    );
  });
});
