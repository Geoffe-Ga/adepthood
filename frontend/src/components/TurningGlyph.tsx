/**
 * A {@link Glyph} that turns while it is on screen: the mark of something still
 * going, so it does not read as stuck. It keeps the footprint of the still
 * glyph, and under reduced motion it is that still glyph.
 */
import React, { useEffect, useRef } from 'react';
import { Animated, Easing, Platform } from 'react-native';

import { Glyph, type GlyphProps } from '@/components/Glyph';
import { useReducedMotion } from '@/hooks/useReducedMotion';

/** One unhurried turn: slow enough to be quiet, quick enough to be seen moving. */
export const TURN_MS = 1400;

/**
 * A browser has no native driver, and React Native Web hands a loop that asks
 * for one to it anyway: the mark turns once and stops. So the web build says no.
 */
const NATIVE_DRIVER = Platform.OS !== 'web';

/** The moving half, mounted only when motion is allowed, so no loop is ever scheduled without it. */
function Turning({ children }: { children: React.ReactNode }): React.JSX.Element {
  const turn = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(
      Animated.timing(turn, {
        toValue: 1,
        duration: TURN_MS,
        easing: Easing.linear,
        useNativeDriver: NATIVE_DRIVER,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [turn]);
  const rotate = turn.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] });
  return (
    <Animated.View style={{ transform: [{ rotate }] }} testID="turning-glyph">
      {children}
    </Animated.View>
  );
}

export function TurningGlyph(props: GlyphProps): React.JSX.Element {
  const glyph = <Glyph {...props} />;
  return useReducedMotion() ? glyph : <Turning>{glyph}</Turning>;
}
