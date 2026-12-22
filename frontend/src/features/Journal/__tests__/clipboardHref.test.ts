/* eslint-env jest */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { clipboardHref } from '../useClipboardHref';

const Platform = require('react-native').Platform as { OS: string };

const granted = { query: () => Promise.resolve({ state: 'granted' }) };

describe('clipboardHref', () => {
  let originalOS: string;
  let originalNavigator: PropertyDescriptor | undefined;
  beforeEach(() => {
    originalOS = Platform.OS;
    Platform.OS = 'web';
    originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  });
  afterEach(() => {
    Platform.OS = originalOS;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  });

  function browser(value: unknown): void {
    Object.defineProperty(globalThis, 'navigator', { value, configurable: true });
  }
  const holding = (text: string) => ({ readText: () => Promise.resolve(text) });

  it('is the address on the clipboard, trimmed', async () => {
    browser({ clipboard: holding(' https://x.org/a \n'), permissions: granted });
    await expect(clipboardHref()).resolves.toBe('https://x.org/a');
  });

  it.each([
    ['prose', { clipboard: holding('see https://x.org'), permissions: granted }],
    ['another scheme', { clipboard: holding('javascript:alert(1)'), permissions: granted }],
    ['no navigator', undefined],
    ['no clipboard', { permissions: granted }],
    ['a clipboard that cannot be read', { clipboard: {}, permissions: granted }],
    [
      'a refused read',
      {
        clipboard: { readText: () => Promise.reject(new Error('NotAllowedError')) },
        permissions: granted,
      },
    ],
  ])('is null for %s', async (_case, value) => {
    browser(value);
    await expect(clipboardHref()).resolves.toBeNull();
  });

  it.each([
    ['the writer has said no', { query: () => Promise.resolve({ state: 'denied' }) }],
    [
      'the browser does not know the permission, and would ask on every press',
      { query: () => Promise.reject(new TypeError('clipboard-read')) },
    ],
    ['the browser has no permissions to ask about', undefined],
  ])('never reads when %s', async (_case, permissions) => {
    const readText = jest.fn(() => Promise.resolve('https://x.org'));
    browser({ clipboard: { readText }, permissions });
    await expect(clipboardHref()).resolves.toBeNull();
    expect(readText).not.toHaveBeenCalled();
  });

  it('never reads off the web', async () => {
    Platform.OS = 'ios';
    const readText = jest.fn(() => Promise.resolve('https://x.org'));
    browser({ clipboard: { readText }, permissions: granted });
    await expect(clipboardHref()).resolves.toBeNull();
    expect(readText).not.toHaveBeenCalled();
  });
});
