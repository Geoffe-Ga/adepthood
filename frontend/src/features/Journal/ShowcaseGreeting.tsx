/**
 * ``ShowcaseGreeting`` — the head of a showcase card: a "Today" eyebrow, the
 * time-of-day greeting, and the reader's place, which opens the map when a way
 * there is given. Shared by the Journal hero and, while a Return is running,
 * the Return's card that takes the hero's place (#3971), so the two can never
 * greet differently.
 */
import { ArrowRight } from 'lucide-react-native';
import React from 'react';
import { Pressable, Text, View } from 'react-native';

import { journalHeroStyles as s } from './JournalHero.styles';

import { IconLabel } from '@/components/IconLabel';
import { greeting } from '@/utils/greeting';

/** The cue under the position line, and the tail of its a11y label. */
export const MAP_HINT = 'Open the map';

export interface ShowcaseGreetingProps {
  /** Where the reader is: a week and a stage, or the Return and its week. */
  position: string;
  /** Opens the map; without it the position is plain text with no cue. */
  onOpenMap?: () => void;
  /** The position line's testID. */
  positionTestID: string;
}

export function ShowcaseGreeting({
  position,
  onOpenMap,
  positionTestID,
}: ShowcaseGreetingProps): React.JSX.Element {
  return (
    <>
      <Text style={s.eyebrow}>Today</Text>
      <Text style={s.greeting} accessibilityRole="header">
        {greeting()}
      </Text>
      {onOpenMap === undefined ? (
        <View style={s.position} testID={positionTestID}>
          <Text style={s.positionText}>{position}</Text>
        </View>
      ) : (
        <Pressable
          style={s.position}
          onPress={onOpenMap}
          accessibilityRole="button"
          accessibilityLabel={`${position}. ${MAP_HINT}`}
          testID={positionTestID}
        >
          <Text style={s.positionText}>{position}</Text>
          <IconLabel
            icon={ArrowRight}
            side="trailing"
            textStyle={s.positionCue}
            style={s.positionCueRow}
          >
            {MAP_HINT}
          </IconLabel>
        </Pressable>
      )}
    </>
  );
}
