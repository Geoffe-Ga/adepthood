/* eslint-env jest */
import { describe, expect, it, jest } from '@jest/globals';
import { render } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

import QuoteInclusionHint from '../QuoteInclusionHint';

import { contentColumn } from '@/design/tokens';

// What the hint says and when it goes is pinned in JournalEntryScreenReflection.test.tsx.
describe('QuoteInclusionHint', () => {
  it('keeps to the shared reading margin on a laptop', () => {
    const { getByTestId } = render(<QuoteInclusionHint failedCount={1} onRetry={jest.fn()} />);
    const hint = getByTestId('quote-inclusion-hint');
    expect(StyleSheet.flatten(hint.props.style)).toMatchObject(contentColumn);
  });
});
