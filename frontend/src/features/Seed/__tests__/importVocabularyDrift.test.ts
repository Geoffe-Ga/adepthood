/* eslint-env jest */
/* global describe, test, expect */

import { SEED_STATUS_LINES } from '../seedCopy';
import type { SeedItemStatus } from '../seedRun';

import {
  vaultBundleMemberStatusSchema,
  corpusImportStatusSchema,
  documentImportSchema,
  importDestinationSchema,
  uploadBundleMemberSchema,
  uploadBundleSchema,
} from '@/api/schemas';
import { backendPath, readBackendSource } from '@/testing/backendSource';

/**
 * The import vocabulary, held to the one the server actually answers with.
 *
 * A client enum mirroring a backend enum is only honest while something fails
 * when it drifts. Both halves of this surface stay green through a drift on
 * their own — the screen's tests build their own fixtures, and the router's
 * tests never see this client — so the exported schema is read here and the
 * three claims that matter are checked against it: every status the server can
 * answer with is one this client accepts, one it can name in the run, and one
 * it has a sentence for.
 *
 * A status added on the server therefore turns this red on the day it is
 * exported, rather than rendering as a blank row on somebody's screen.
 */

/** How each destination's wire status is spelled in the run's vocabulary. */
const CORPUS_RENAMES: Record<string, SeedItemStatus> = { stored: 'in_corpus' };
const VAULT_RENAMES: Record<string, SeedItemStatus> = { accepted: 'ingested' };

function enumFromSchema(name: string): string[] {
  const document = JSON.parse(readBackendSource('openapi.json')) as {
    components: { schemas: Record<string, { enum?: string[] }> };
  };
  const values = document.components.schemas[name]?.enum;
  if (values === undefined) {
    throw new Error(
      `${backendPath('openapi.json')} exports no "${name}" enum; the import surface has moved.`,
    );
  }
  return values;
}

/** The status a wire value is rendered as, renames applied. */
function asSeedStatus(wire: string, renames: Record<string, SeedItemStatus>): SeedItemStatus {
  return renames[wire] ?? (wire as SeedItemStatus);
}

describe('the corpus vocabulary this client accepts', () => {
  test('is exactly the one the server exports', () => {
    expect([...corpusImportStatusSchema.options].sort()).toEqual(
      [...enumFromSchema('CorpusImportStatus')].sort(),
    );
  });

  test('names the same two destinations the server routes between', () => {
    expect([...importDestinationSchema.options].sort()).toEqual(
      [...enumFromSchema('ImportDestination')].sort(),
    );
  });

  test('gives every corpus outcome its own sentence', () => {
    for (const wire of enumFromSchema('CorpusImportStatus')) {
      expect(SEED_STATUS_LINES[asSeedStatus(wire, CORPUS_RENAMES)]).toBeTruthy();
    }
  });

  test('gives every vault outcome its own sentence', () => {
    for (const wire of enumFromSchema('VaultUploadStatus')) {
      expect(SEED_STATUS_LINES[asSeedStatus(wire, VAULT_RENAMES)]).toBeTruthy();
    }
  });
});

describe('the import response this client parses', () => {
  test('requires exactly the fields the server declares required', () => {
    const document = JSON.parse(readBackendSource('openapi.json')) as {
      components: { schemas: Record<string, { required?: string[] }> };
    };
    const required = document.components.schemas['DocumentImportResponse']?.required ?? [];

    for (const field of required) {
      expect(Object.keys(documentImportSchema.shape)).toContain(field);
    }
  });

  test('refuses a body missing the destination it would have to render from', () => {
    expect(() =>
      documentImportSchema.parse({ stored: true, tags: [], message: 'something honest' }),
    ).toThrow();
  });
});

describe('the answer to a name already taken (#3992)', () => {
  test("is the server's own message, word for word", () => {
    const source = readBackendSource('src', 'schemas', 'journal_upload.py');
    const entry = /VaultUploadStatus\.NAME_CONFLICT: \(((?:\s*"[^"]*")+)\s*\)/u.exec(source);
    if (entry === null) throw new Error('journal_upload.py has no NAME_CONFLICT message');
    const message = [...(entry[1] ?? '').matchAll(/"([^"]*)"/gu)].map((part) => part[1]).join('');

    expect(SEED_STATUS_LINES.name_conflict).toBe(message);
  });
});

describe('the bundle answer this client parses (#3993)', () => {
  test('accepts exactly the member statuses the server exports', () => {
    expect([...vaultBundleMemberStatusSchema.options].sort()).toEqual(
      [...enumFromSchema('VaultBundleMemberStatus')].sort(),
    );
  });

  test('gives every member outcome but deferred its own sentence, as a lone upload has', () => {
    for (const wire of enumFromSchema('VaultBundleMemberStatus')) {
      if (wire === 'deferred') continue;
      expect(SEED_STATUS_LINES[asSeedStatus(wire, VAULT_RENAMES)]).toBeTruthy();
    }
  });

  test.each([
    ['UploadBundleResponse', uploadBundleSchema],
    ['UploadBundleMemberResponse', uploadBundleMemberSchema],
  ] as const)('%s: requires exactly the fields the server declares required', (name, schema) => {
    const document = JSON.parse(readBackendSource('openapi.json')) as {
      components: { schemas: Record<string, { required?: string[] }> };
    };
    const required = document.components.schemas[name]?.required ?? [];

    expect(required.length).toBeGreaterThan(0);
    for (const field of required) expect(Object.keys(schema.shape)).toContain(field);
  });
});
