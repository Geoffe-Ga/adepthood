import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { Linking } from 'react-native';

import { externalHrefOrNull, openExternalHref } from '../externalHref';

const PAGE = 'https://example.com/a?b=c#d';
const MAIL = 'mailto:sam@example.com';

afterEach(() => {
  jest.restoreAllMocks();
});

describe('externalHrefOrNull', () => {
  it.each([PAGE, MAIL])('allows %s as it stands', (href) => {
    expect(externalHrefOrNull(href)).toBe(href);
  });

  it('trims the whitespace a configured address can pick up on its way into a build', () => {
    expect(externalHrefOrNull(` ${PAGE}\n`)).toBe(PAGE);
  });

  it.each([
    'http://example.com',
    'javascript:alert(1)',
    'data:text/html,hi',
    'adepthood://signup',
    'file:///etc/passwd',
    '//example.com',
    'example.com',
    'https://',
    'mailto:',
    '',
    '   ',
  ])('refuses %j', (href) => {
    expect(externalHrefOrNull(href)).toBeNull();
  });
});

describe('openExternalHref', () => {
  it.each([PAGE, MAIL])('hands %s to the platform', async (href) => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    await openExternalHref(href);
    expect(openURL).toHaveBeenCalledTimes(1);
    expect(openURL).toHaveBeenCalledWith(href);
  });

  it('survives a device with no mail app, and logs no part of the address', async () => {
    jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error(`no app for ${MAIL}`));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(openExternalHref(MAIL)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('example.com');
  });
});
