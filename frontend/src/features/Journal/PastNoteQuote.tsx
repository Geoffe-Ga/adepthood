/**
 * The writer's own earlier words that a margin note draws on (Creek 0.63).
 *
 * The writer's vault copied the quote from one of their past notes and checked
 * it there, so it is shown as theirs: in quotation marks, with the day they
 * wrote it and the page's title when it has one. On an opened note, a page of
 * this journal can also be opened. A note from anywhere else has no page here,
 * so it offers no button.
 */
import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import type { Marginalia, PastNote } from '@/api';
import { colors, editorialType, spacing, touchTarget } from '@/design/tokens';

export interface PastNoteQuoteProps {
  /** The margin note, or null when there is none to show. */
  note: Pick<Marginalia, 'id' | 'past_note' | 'past_note_entry_id'> | null;
  /** Open the page the words are from; without it the quote is display-only. */
  onOpenPage?: (_entryId: number) => void;
}

/** A calendar day read at noon UTC, so no time zone moves it to its neighbour. */
function dayLabel(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

function whereFrom({ title, written_on: day }: PastNote): string {
  const when = dayLabel(day);
  return title == null ? `You wrote this on ${when}` : `From “${title}”, ${when}`;
}

function PastNoteQuote({ note, onOpenPage }: PastNoteQuoteProps): React.JSX.Element | null {
  const past = note?.past_note;
  if (note == null || past == null) return null;
  const entryId = note.past_note_entry_id;
  return (
    <View style={styles.block} testID={`past-note-${note.id}`}>
      <Text style={styles.quote}>“{past.quote}”</Text>
      <Text style={styles.from}>{whereFrom(past)}</Text>
      {onOpenPage != null && entryId != null ? (
        <TouchableOpacity
          style={styles.open}
          onPress={() => onOpenPage(entryId)}
          accessibilityRole="button"
          accessibilityLabel="Open the page these words are from"
          testID={`past-note-open-${note.id}`}
        >
          <Text style={styles.openLabel}>Open that page</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  block: {
    marginTop: spacing(1),
    paddingLeft: spacing(1),
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderLeftColor: colors.paper.hairline,
  },
  quote: {
    ...editorialType.marginNote,
    color: colors.paper.inkSoft,
  },
  from: {
    ...editorialType.caption,
    color: colors.paper.inkSoft,
    paddingTop: spacing(0.5),
  },
  open: {
    minHeight: touchTarget.minimum,
    justifyContent: 'center',
  },
  openLabel: {
    ...editorialType.action,
    color: colors.paper.inkSoft,
  },
});

export default PastNoteQuote;
