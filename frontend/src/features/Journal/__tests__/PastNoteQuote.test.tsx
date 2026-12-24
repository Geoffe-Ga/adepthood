import { jest, describe, it, expect } from '@jest/globals';
import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';

import MarginNote from '../MarginNote';
import PastNoteQuote from '../PastNoteQuote';
import ResonanceEssayModal from '../ResonanceEssayModal';

import type { Marginalia, PastNote } from '@/api';
import { marginaliaSchema } from '@/api/schemas';

// ``useAuth`` throws outside a provider; the letter card reads only the token.
jest.mock('@/context/AuthContext', () => require('./authContextTestKit'));

const PAST: PastNote = {
  title: 'Low water',
  written_on: '2026-03-04',
  relation: 'other_dosage',
  quote: 'I rested before the fall',
};

function note(overrides: Partial<Marginalia> = {}): Marginalia {
  return {
    id: 3,
    journal_entry_id: 1,
    kind: 'symbol',
    anchor_start: 0,
    anchor_end: 4,
    anchor_text: 'walk',
    note: 'You bent here before.',
    essay: null,
    essay_generated_at: null,
    status: 'active',
    created_at: '2026-12-24T00:00:00Z',
    updated_at: '2026-12-24T00:00:00Z',
    past_note: PAST,
    past_note_entry_id: 41,
    ...overrides,
  };
}

describe('PastNoteQuote', () => {
  it('quotes the writer and says which page the words are from', () => {
    const { getByText } = render(<PastNoteQuote note={note()} />);

    expect(getByText('“I rested before the fall”')).toBeTruthy();
    expect(getByText('From “Low water”, March 4, 2026')).toBeTruthy();
  });

  it('gives the day alone for a page nobody named', () => {
    const { getByText } = render(
      <PastNoteQuote note={note({ past_note: { ...PAST, title: null } })} />,
    );

    expect(getByText('You wrote this on March 4, 2026')).toBeTruthy();
  });

  it('opens the page the words are from', () => {
    const onOpenPage = jest.fn();
    const { getByTestId } = render(<PastNoteQuote note={note()} onOpenPage={onOpenPage} />);
    const open = getByTestId('past-note-open-3');

    fireEvent.press(open);

    expect(open.props.accessibilityLabel).toBe('Open the page these words are from');
    expect(onOpenPage).toHaveBeenCalledWith(41);
  });

  it('offers no button for a note that is not a page of this journal', () => {
    const { getByText, queryByRole } = render(
      <PastNoteQuote note={note({ past_note_entry_id: null })} onOpenPage={jest.fn()} />,
    );

    expect(getByText('“I rested before the fall”')).toBeTruthy();
    expect(queryByRole('button')).toBeNull();
  });

  it.each([null, undefined])('shows nothing when the note draws on none (%s)', (pastNote) => {
    const { toJSON } = render(<PastNoteQuote note={note({ past_note: pastNote })} />);

    expect(toJSON()).toBeNull();
  });
});

describe('a margin note that draws on a past one', () => {
  it('quotes it on the card, which stays one button', () => {
    const { getByText, getAllByRole } = render(<MarginNote note={note()} onOpen={jest.fn()} />);

    expect(getByText('You bent here before.')).toBeTruthy();
    expect(getByText('“I rested before the fall”')).toBeTruthy();
    expect(getAllByRole('button')).toHaveLength(1);
  });
});

describe('an opened note that draws on a past one', () => {
  it('shows the past words over its letter', async () => {
    const { findByTestId, getByText } = render(
      <ResonanceEssayModal
        note={note({ essay: 'Dear writer.' })}
        onClose={jest.fn()}
        onOpenPage={jest.fn()}
      />,
    );

    await findByTestId('essay-text');
    expect(getByText('“I rested before the fall”')).toBeTruthy();
    expect(getByText('Open that page')).toBeTruthy();
  });
});

describe('the past note on the wire', () => {
  it('is read as the server sends it', () => {
    const parsed = marginaliaSchema.parse(note());

    expect(parsed.past_note).toEqual(PAST);
    expect(parsed.past_note_entry_id).toBe(41);
  });

  it.each([
    ['an unknown relation', { ...PAST, relation: 'a_new_reason' }],
    ['a day that is no day', { ...PAST, written_on: 'last spring' }],
    ['no quote', { ...PAST, quote: null }],
    ['the wrong shape', 'words'],
  ])('costs only itself when it has %s', (_label, pastNote) => {
    const parsed = marginaliaSchema.parse({ ...note(), past_note: pastNote });

    expect(parsed.past_note).toBeNull();
    expect(parsed.note).toBe('You bent here before.');
  });

  it('is absent from an older server', () => {
    const older: Partial<Marginalia> = note();
    delete older.past_note;
    delete older.past_note_entry_id;

    expect(marginaliaSchema.parse(older).past_note).toBeUndefined();
  });
});
