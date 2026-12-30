/* eslint-env jest */
import { describe, expect, it, jest } from '@jest/globals';

describe('loadReactNative', () => {
  it('reads the components a screen renders as soon as it is imported', () => {
    // React Native loads a component when its getter is read, so what matters
    // is the reads: importing the names alone would load nothing.
    const reads: string[] = [];
    const reactNative = new Proxy(
      {},
      {
        get: (_target, name) => {
          reads.push(String(name));
          return {};
        },
      },
    );
    jest.doMock('react-native', () => reactNative);

    jest.isolateModules(() => {
      require('../loadReactNative');
    });

    expect(reads).toEqual(
      expect.arrayContaining(['Animated', 'Modal', 'ScrollView', 'Text', 'TextInput', 'View']),
    );
  });
});
