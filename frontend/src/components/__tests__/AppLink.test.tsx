import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';
import { Linking, Text } from 'react-native';

import { AppLink, InlineLink } from '../AppLink';

const PAGE = 'https://example.com/guide';

/** The props only react-native-web understands: none may reach a native view. */
const WEB_ONLY = ['href', 'hrefAttrs', 'onKeyDownCapture'];

afterEach(() => {
  jest.restoreAllMocks();
});

function expectNativeLink(props: Record<string, unknown>): void {
  expect(props.accessibilityRole).toBe('link');
  for (const name of WEB_ONLY) expect(props[name]).toBeUndefined();
}

describe('AppLink on native', () => {
  it('opens an outside page in the system browser', () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    const view = render(
      <AppLink href={PAGE} accessibilityLabel="Read the guide" testID="guide">
        <Text>Guide</Text>
      </AppLink>,
    );
    const link = view.getByTestId('guide');
    expectNativeLink(link.props);
    expect(link.props.accessibilityLabel).toBe('Read the guide');
    fireEvent.press(link);
    expect(openURL).toHaveBeenCalledTimes(1);
    expect(openURL).toHaveBeenCalledWith(PAGE);
  });

  it('runs an in-app step on a press', () => {
    const onPress = jest.fn();
    const view = render(
      <AppLink onPress={onPress} testID="back">
        <Text>Back</Text>
      </AppLink>,
    );
    expectNativeLink(view.getByTestId('back').props);
    fireEvent.press(view.getByTestId('back'));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('draws an address it will not open as words, not as a link', () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    const view = render(
      <AppLink href="javascript:alert(1)">
        <Text>Guide</Text>
      </AppLink>,
    );
    expect(view.queryByRole('link')).toBeNull();
    fireEvent.press(view.getByText('Guide'));
    expect(openURL).not.toHaveBeenCalled();
  });
});

describe('InlineLink on native', () => {
  it('is pressable text with the link role', () => {
    const onPress = jest.fn();
    const view = render(
      <Text>
        Before <InlineLink onPress={onPress}>words</InlineLink>
      </Text>,
    );
    const link = view.getByText('words');
    expectNativeLink(link.props);
    fireEvent.press(link);
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});
