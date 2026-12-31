/* global describe, test, expect, afterEach, jest */
import { render } from '@testing-library/react-native';
import { LoaderCircle } from 'lucide-react-native';
import React from 'react';
import { Animated } from 'react-native';

import { TurningGlyph } from '../TurningGlyph';

import * as reducedMotion from '@/hooks/useReducedMotion';

/**
 * That the loop runs, and runs only while it may. The turning itself is read
 * off a real browser in e2e/vault-dashboard-stage-rows.browser.e2e.test.ts,
 * because the native driver moves nothing under jest.
 */

const STYLE = { fontSize: 13, lineHeight: 18 };

afterEach(() => jest.restoreAllMocks());

describe('TurningGlyph', () => {
  test('turns while it is on screen, and stops when it goes', () => {
    jest.spyOn(reducedMotion, 'useReducedMotion').mockReturnValue(false);
    const start = jest.fn();
    const stop = jest.fn();
    jest.spyOn(Animated, 'loop').mockReturnValue({ start, stop, reset: jest.fn() });
    const screen = render(<TurningGlyph icon={LoaderCircle} textStyle={STYLE} testID="mark" />);

    expect(screen.getByTestId('mark')).toBeTruthy();
    expect(start).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();

    screen.unmount();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  test('is the still glyph when the person has asked for less motion', () => {
    jest.spyOn(reducedMotion, 'useReducedMotion').mockReturnValue(true);
    const loop = jest.spyOn(Animated, 'loop');
    const screen = render(<TurningGlyph icon={LoaderCircle} textStyle={STYLE} testID="mark" />);

    expect(screen.getByTestId('mark')).toBeTruthy();
    expect(screen.queryByTestId('turning-glyph')).toBeNull();
    expect(loop).not.toHaveBeenCalled();
  });
});
