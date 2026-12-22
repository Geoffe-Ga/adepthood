/* eslint-env jest */
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { Platform } from 'react-native';

import { webBoxOf, webContainerBoxOf } from '../webBox';

const originalOS = Platform.OS;
function setPlatform(os: typeof Platform.OS): void {
  Object.defineProperty(Platform, 'OS', { configurable: true, get: () => os });
}

const BOX = { left: 1, top: 2, right: 3, bottom: 4 };
const node = (box: typeof BOX, offsetParent: unknown = null) => ({
  getBoundingClientRect: () => ({ ...box, width: 2, height: 2 }),
  offsetParent,
});

beforeEach(() => setPlatform('web'));
afterEach(() => setPlatform(originalOS));

describe('webBoxOf', () => {
  it('reads the four edges of a mounted node', () => {
    expect(webBoxOf(node(BOX))).toEqual(BOX);
  });

  it.each([null, undefined, {}])('has no box for %p', (value) => {
    expect(webBoxOf(value)).toBeNull();
  });

  it('reads nothing off web', () => {
    setPlatform('ios');
    expect(webBoxOf(node(BOX))).toBeNull();
  });
});

describe('webContainerBoxOf', () => {
  it('reads the positioned parent the node is laid out against', () => {
    const parent = { left: 0, top: 0, right: 9, bottom: 9 };
    expect(webContainerBoxOf(node(BOX, node(parent)))).toEqual(parent);
  });

  it('has no box without a node or a positioned parent', () => {
    expect(webContainerBoxOf(null)).toBeNull();
    expect(webContainerBoxOf(node(BOX))).toBeNull();
  });
});
