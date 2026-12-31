/* eslint-env jest */
import { describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet } from 'react-native';

import { EntryPraxisContext, type EntryPraxisAccess } from '../entryPraxisContext';
import FromYourCreekPanel from '../FromYourCreekPanel';
import type { EntryPraxisReach } from '../useEntryPraxis';

import type { RelatedEddy, RelatedPraxis, RelatedThread, VaultPraxisPage } from '@/api';
import { INTERACTIVE_TEXT_MIN, ink, surface } from '@/design/tokens';

const PRAXIS: RelatedPraxis = {
  title: 'Morning pages',
  praxis_type: 'practice',
  status: 'released',
  excerpt: 'Three quiet pages before the day begins.',
};

const EDDY: RelatedEddy = {
  title: 'Returning to water',
  description: 'Images of rivers and rain gather around this thread.',
  fragment_count: 12,
  formed: '2026-03-04',
};

const THREAD: RelatedThread = {
  id: 'thread-0000000001',
  title: 'Leaving the firm',
  status: 'dormant',
};

const THREADS_HEADING = 'Threads — the currents your writing is part of';

describe('FromYourCreekPanel', () => {
  it('renders nothing for empty results, preserving the journal layout', () => {
    const { toJSON, queryByTestId } = render(<FromYourCreekPanel praxis={[]} eddies={[]} />);

    expect(toJSON()).toBeNull();
    expect(queryByTestId('from-your-creek')).toBeNull();
  });

  it('offers both praxis and eddies behind an accessible collapsed header', () => {
    const view = render(<FromYourCreekPanel praxis={[PRAXIS]} eddies={[EDDY]} />);
    const toggle = view.getByTestId('from-your-creek-toggle');

    expect(toggle.props.accessibilityRole).toBe('button');
    expect(toggle.props.accessibilityState).toEqual({ expanded: false });
    expect(toggle.props.accessibilityLabel).toBe('Expand related pages from your Corpus');
    expect(view.queryByText(PRAXIS.title)).toBeNull();
    expect(view.queryByText(EDDY.title)).toBeNull();

    fireEvent.press(toggle);

    expect(view.getByTestId('from-your-creek-toggle').props.accessibilityState).toEqual({
      expanded: true,
    });
    expect(view.getByTestId('from-your-creek-toggle').props.accessibilityLabel).toBe(
      'Collapse related pages from your Corpus',
    );
    expect(view.getByText(PRAXIS.title)).toBeTruthy();
    expect(view.getByText('Practice · Set down')).toBeTruthy();
    expect(view.getByText(PRAXIS.excerpt)).toBeTruthy();
    expect(view.getByText(EDDY.title)).toBeTruthy();
    expect(view.getByText(EDDY.description)).toBeTruthy();
    expect(view.getByText('12 pieces of your writing since March')).toBeTruthy();
    const bodyStyle = StyleSheet.flatten(view.getByTestId('from-your-creek-body').props.style);
    expect(bodyStyle.maxHeight).toBeLessThan(Dimensions.get('window').height);
    expect(
      view.getByLabelText(
        'Morning pages. Practice · Set down. Three quiet pages before the day begins.',
      ),
    ).toBeTruthy();
    expect(
      view.getByLabelText(
        'Returning to water. Images of rivers and rain gather around this thread. 12 pieces of your writing since March.',
      ),
    ).toBeTruthy();
  });

  it('renders a praxis-only response without inventing an eddy section', () => {
    const view = render(<FromYourCreekPanel praxis={[PRAXIS]} eddies={[]} />);

    fireEvent.press(view.getByTestId('from-your-creek-toggle'));

    expect(view.getByText("Praxis — what you're putting into practice")).toBeTruthy();
    expect(view.queryByText('Eddies — where your writing keeps circling')).toBeNull();
    expect(view.getByText(PRAXIS.title)).toBeTruthy();
  });

  it('renders an eddy-only response and uses the singular caption', () => {
    const view = render(
      <FromYourCreekPanel praxis={[]} eddies={[{ ...EDDY, fragment_count: 1 }]} />,
    );

    fireEvent.press(view.getByTestId('from-your-creek-toggle'));

    expect(view.queryByText("Praxis — what you're putting into practice")).toBeNull();
    expect(view.getByText('Eddies — where your writing keeps circling')).toBeTruthy();
    expect(view.getByText('1 piece of your writing since March')).toBeTruthy();
  });

  it('names the threads an entry belongs to in a third section, counted with the rest', () => {
    const view = render(
      <FromYourCreekPanel praxis={[PRAXIS]} eddies={[EDDY]} threads={[THREAD]} />,
    );

    expect(view.getByTestId('from-your-creek-toggle')).toHaveTextContent(/3 pages/u);
    expect(view.queryByText(THREAD.title)).toBeNull();
    fireEvent.press(view.getByTestId('from-your-creek-toggle'));

    expect(view.getByTestId('from-your-creek-threads')).toBeTruthy();
    expect(view.getByText(THREADS_HEADING)).toBeTruthy();
    expect(view.getByText(THREAD.title)).toBeTruthy();
    expect(view.getByText('quiet for now')).toBeTruthy();
    expect(view.getByLabelText('Leaving the firm. A thread, quiet for now.')).toBeTruthy();
  });

  it('shows a threads-only answer, and says each lifecycle plainly', () => {
    const view = render(
      <FromYourCreekPanel
        praxis={[]}
        eddies={[]}
        threads={[
          { ...THREAD, id: 't-1', title: 'Running', status: 'active' },
          { ...THREAD, id: 't-2', title: 'Run its course', status: 'resolved' },
        ]}
      />,
    );

    fireEvent.press(view.getByTestId('from-your-creek-toggle'));

    expect(view.queryByText("Praxis — what you're putting into practice")).toBeNull();
    expect(view.queryByText('Eddies — where your writing keeps circling')).toBeNull();
    expect(view.getByText('still running')).toBeTruthy();
    expect(view.getByText('has run its course')).toBeTruthy();
  });

  it('renders nothing when all three lists are empty', () => {
    const { toJSON } = render(<FromYourCreekPanel praxis={[]} eddies={[]} threads={[]} />);

    expect(toJSON()).toBeNull();
  });

  it('sits flush inside a letter rather than on the journal desk', () => {
    const desk = render(<FromYourCreekPanel praxis={[PRAXIS]} eddies={[]} />);
    const letter = render(<FromYourCreekPanel praxis={[PRAXIS]} eddies={[]} placement="letter" />);
    const deskBand = StyleSheet.flatten(desk.getByTestId('from-your-creek-band').props.style);
    const letterBand = StyleSheet.flatten(letter.getByTestId('from-your-creek-band').props.style);

    expect(deskBand.paddingHorizontal).toBeGreaterThan(0);
    expect(letterBand.paddingHorizontal).toBe(0);
  });

  it('uses accessible token colours and the interactive type floor on its trigger', () => {
    const { getByTestId } = render(<FromYourCreekPanel praxis={[PRAXIS]} eddies={[]} />);
    const bandStyle = StyleSheet.flatten(getByTestId('from-your-creek').props.style);
    const labelStyle = StyleSheet.flatten(getByTestId('from-your-creek-title').props.style);

    expect(bandStyle.backgroundColor).toBe(surface.raised);
    expect(labelStyle.color).toBe(ink.primary);
    expect(labelStyle.fontSize).toBeGreaterThanOrEqual(INTERACTIVE_TEXT_MIN);
  });
});

describe('the praxis pages kept with the entry (#4210)', () => {
  const KEPT: VaultPraxisPage = {
    praxis_id: 'praxis-0001',
    cadence: 'Situational',
    praxis_type: 'practice',
    status: 'released',
    title: 'Morning pages',
    excerpt: 'Three quiet pages before the day begins.',
    sources: [],
    derivation: { potential: 'model', cadence: 'model' },
  };

  function renderWith(
    access: Partial<EntryPraxisAccess>,
    panel: React.ReactElement = <FromYourCreekPanel praxis={[]} eddies={[]} />,
  ) {
    const view = render(
      <EntryPraxisContext.Provider value={{ pages: [], reach: 'ready', ...access }}>
        {panel}
      </EntryPraxisContext.Provider>,
    );
    fireEvent.press(view.getByTestId('from-your-creek-toggle'));
    return view;
  }

  it('shows them when the entry is opened again, and opens one', () => {
    const open = jest.fn();
    const view = renderWith({ pages: [KEPT], open });

    fireEvent.press(view.getByRole('button', { name: /^Morning pages\. Practice/u }));

    expect(open).toHaveBeenCalledWith('praxis-0001');
  });

  it('opens a page the latest reflection named, and lists it once', () => {
    const open = jest.fn();
    const view = renderWith(
      { pages: [KEPT], open },
      <FromYourCreekPanel praxis={[PRAXIS]} eddies={[]} />,
    );

    expect(view.getAllByText('Morning pages')).toHaveLength(1);
    fireEvent.press(view.getByTestId('from-your-creek-praxis-praxis-0001'));
    expect(open).toHaveBeenCalledWith('praxis-0001');
  });

  it('opens a page a letter named, and adds none the letter did not', () => {
    const other: VaultPraxisPage = { ...KEPT, praxis_id: 'praxis-0002', title: 'Evening walk' };
    const view = renderWith(
      { pages: [KEPT, other], reach: 'loading', open: jest.fn() },
      <FromYourCreekPanel praxis={[PRAXIS]} eddies={[]} placement="letter" />,
    );

    expect(view.getByTestId('from-your-creek-praxis-praxis-0001')).toBeTruthy();
    expect(view.queryByText('Evening walk')).toBeNull();
    expect(view.queryByTestId('from-your-creek-praxis-reach')).toBeNull();
  });

  it.each<[EntryPraxisReach, string]>([
    ['loading', 'Still loading your praxis pages.'],
    ['stopped', "Your praxis pages didn't load this time."],
  ])('says so while they are %s', (reach, line) => {
    const view = renderWith({ reach });

    expect(view.getByText(line)).toBeTruthy();
    expect(view.getByTestId('from-your-creek-toggle')).not.toHaveTextContent(/0 pages/u);
  });

  it('shows no words where a page has none, and never the stored stage of a new one', () => {
    const view = renderWith({ pages: [{ ...KEPT, status: 'proposed', excerpt: '' }] });

    expect(view.getByText('Practice')).toBeTruthy();
    expect(view.queryByText(/proposed/iu)).toBeNull();
    expect(view.getByLabelText('Morning pages. Practice.')).toBeTruthy();
  });
});
