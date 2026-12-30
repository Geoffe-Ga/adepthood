/* eslint-env jest */
/* global describe, test, expect */
import {
  MANAGED_REQUEST_CEILING_BYTES,
  MANAGED_SEED_DOCUMENT_LABEL,
  MANAGED_SEED_DOCUMENT_MAX_BYTES,
  MAX_SEED_DOCUMENT_BYTES,
} from '../readSeedDocument';
import { EXPORT_PART_MAX_BYTES } from '../splitSeedExport';

import { readBackendSource } from '@/testing/backendSource';

/**
 * A part of a large export is sized to fit the one request a managed Corpus
 * takes. That ceiling lives in Python, measured over the whole JSON request:
 * the base64 of the part plus everything around it. The part size is only
 * honest while something fails when the two drift, so this reads the backend's
 * own constant.
 */
const BACKEND_LIMITS = ['src', 'services', 'creek_vault_upload_limits.py'];

const MANAGED_UPLOAD_BODY_BYTES = /^MANAGED_UPLOAD_BODY_BYTES = (\d+) \* (\d+)$/m;

/**
 * Room left for the request around the part: its filename (255 characters at
 * most), its identity (512), its tier, its time and the JSON punctuation. The
 * same allowance Creek gives the envelope of an upload.
 */
const ENVELOPE_ALLOWANCE_BYTES = 64 * 1024;

const BASE64_CHARS_PER_GROUP = 4;
const BASE64_BYTES_PER_GROUP = 3;

/** The base64 length of `bytes` bytes. */
function encodedLength(bytes: number): number {
  return BASE64_CHARS_PER_GROUP * Math.ceil(bytes / BASE64_BYTES_PER_GROUP);
}

/** The number a `NNN KB` label names, in bytes. */
const BYTES_PER_KB = 1000;

function managedRequestCeiling(): number {
  const match = MANAGED_UPLOAD_BODY_BYTES.exec(readBackendSource(...BACKEND_LIMITS));
  if (match === null) {
    throw new Error(`MANAGED_UPLOAD_BODY_BYTES not found in backend/${BACKEND_LIMITS.join('/')}`);
  }
  return Number(match[1]) * Number(match[2]);
}

describe('the size of one part of a large export', () => {
  test('fits a managed request once encoded, with room for the request around it', () => {
    const encoded =
      BASE64_CHARS_PER_GROUP * Math.ceil(EXPORT_PART_MAX_BYTES / BASE64_BYTES_PER_GROUP);

    expect(encoded + ENVELOPE_ALLOWANCE_BYTES).toBeLessThanOrEqual(managedRequestCeiling());
  });

  test('is below the single-file ceiling, so a part is never skipped as too large', () => {
    expect(EXPORT_PART_MAX_BYTES).toBeLessThan(MAX_SEED_DOCUMENT_BYTES);
  });
});

/**
 * The largest document the device sends a managed Corpus (#3872). Past it the
 * base64 alone overflows the request ceiling, so the device refuses it before
 * reading a byte. The server stays the judge of everything at or below it.
 */
describe('the largest document sent to a managed Corpus', () => {
  test('is measured against the same ceiling the server enforces', () => {
    expect(MANAGED_REQUEST_CEILING_BYTES).toBe(managedRequestCeiling());
  });

  test('is the largest document whose base64 alone still fits the ceiling', () => {
    expect(encodedLength(MANAGED_SEED_DOCUMENT_MAX_BYTES)).toBeLessThanOrEqual(
      MANAGED_REQUEST_CEILING_BYTES,
    );
    expect(encodedLength(MANAGED_SEED_DOCUMENT_MAX_BYTES + 1)).toBeGreaterThan(
      MANAGED_REQUEST_CEILING_BYTES,
    );
  });

  test('is above a part of a large export, so no part is refused on the device', () => {
    expect(EXPORT_PART_MAX_BYTES).toBeLessThan(MANAGED_SEED_DOCUMENT_MAX_BYTES);
  });

  test('is above the size the refusal tells a person to aim under', () => {
    const labelled = Number.parseInt(MANAGED_SEED_DOCUMENT_LABEL, 10) * BYTES_PER_KB;
    expect(labelled).toBeLessThan(MANAGED_SEED_DOCUMENT_MAX_BYTES);
  });
});
