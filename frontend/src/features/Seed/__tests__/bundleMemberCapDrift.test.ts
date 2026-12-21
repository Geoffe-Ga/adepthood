/* eslint-env jest */
/* global describe, test, expect */
import { MAX_SEED_BUNDLE_MEMBERS } from '../bundleSeedFolder';

import { readBackendSource } from '@/testing/backendSource';

/**
 * The most members one bundle may declare lives in Python, where the bundle
 * route's request schema refuses a longer list with a 422 (#3884). The device
 * mirrors it so a folder is never packed into a bundle the server turns away
 * whole (#3993). A mirrored number is only honest while something fails when it
 * drifts, so this reads the backend's own constant.
 */
const BACKEND_BUNDLE = ['src', 'domain', 'vault_upload_bundle.py'];

const MAX_BUNDLE_MEMBERS = /^MAX_BUNDLE_MEMBERS: Final = (\d+)$/m;

function backendMemberCap(): number {
  const match = MAX_BUNDLE_MEMBERS.exec(readBackendSource(...BACKEND_BUNDLE));
  if (match === null) {
    throw new Error(`MAX_BUNDLE_MEMBERS not found in backend/${BACKEND_BUNDLE.join('/')}`);
  }
  return Number(match[1]);
}

describe('the most members one bundle declares', () => {
  test('is exactly the bound the bundle route enforces', () => {
    expect(MAX_SEED_BUNDLE_MEMBERS).toBe(backendMemberCap());
  });

  test('is the bound the request schema holds its member list to', () => {
    const schema = readBackendSource('src', 'schemas', 'corpus_import_bundle.py');
    expect(schema).toMatch(/max_length=MAX_BUNDLE_MEMBERS/);
  });
});
