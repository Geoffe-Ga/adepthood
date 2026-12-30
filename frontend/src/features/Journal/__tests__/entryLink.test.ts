/* eslint-env jest */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { Linking } from 'react-native';

import { openEntryLink } from '../entryLink';

describe('openEntryLink', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(['https://x.org/a', 'http://x.org', 'mailto:sam@x.org'])('opens %s', async (href) => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    await openEntryLink(href);
    expect(openURL).toHaveBeenCalledWith(href);
  });

  it.each(['javascript:alert(1)', 'data:text/html,hi', 'file:///etc/passwd', 'x.org', ''])(
    'never hands %j to the platform',
    async (href) => {
      const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
      await openEntryLink(href);
      expect(openURL).not.toHaveBeenCalled();
    },
  );

  it('survives a platform that cannot open it, and logs no part of the address', async () => {
    jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no app for https://x.org/secret'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(openEntryLink('https://x.org/secret')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('x.org');
  });
});
