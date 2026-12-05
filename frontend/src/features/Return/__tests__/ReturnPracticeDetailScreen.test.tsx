/* eslint-env jest */
/**
 * The Return's week in Practice details (#3973): the week's practice reads as
 * any practice does — its name, its badges, a description and instructions —
 * with the Return's week where a catalog practice names its stage.
 */
import { describe, it, expect } from '@jest/globals';
import { render } from '@testing-library/react-native';
import React from 'react';

import { METTA_PRACTICE_STEPS } from '../mettaPracticeCopy';
import ReturnPracticeDetailScreen from '../ReturnPracticeDetailScreen';
import { METTA_PRACTICE_NAMES } from '../returnWeekPractice';

import type { ReturnWeek } from '@/api';

const WEEK: ReturnWeek = {
  week_number: 2,
  focus: 'benefactor',
  title: 'Someone who has held you',
  framing: 'Bring to mind someone whose care once steadied you.',
};

function renderDetail(): ReturnType<typeof render> {
  const props = {
    route: { key: 'ReturnPracticeDetail-1', name: 'ReturnPracticeDetail', params: { week: WEEK } },
    navigation: {},
  } as unknown as React.ComponentProps<typeof ReturnPracticeDetailScreen>;
  return render(<ReturnPracticeDetailScreen {...props} />);
}

describe('ReturnPracticeDetailScreen', () => {
  it("names the week's practice, with its mode, its week of the Return and its length", () => {
    const { getByTestId } = renderDetail();
    expect(getByTestId('practice-detail-name')).toHaveTextContent(METTA_PRACTICE_NAMES.benefactor);
    expect(getByTestId('practice-detail-mode-badge')).toHaveTextContent('Meditation timer');
    expect(getByTestId('practice-detail-stage-badge')).toHaveTextContent('The Return · Week 2');
    expect(getByTestId('practice-detail-duration-badge')).toHaveTextContent('20 min');
  });

  it("describes the week's framing and who to send metta to", () => {
    const { getByTestId } = renderDetail();
    const description = getByTestId('practice-detail-description');
    expect(description).toHaveTextContent(WEEK.framing, { exact: false });
    expect(description).toHaveTextContent('Send metta to', { exact: false });
  });

  it('gives the steps of a sit as its instructions', () => {
    const { getByTestId } = renderDetail();
    const instructions = getByTestId('practice-detail-instructions');
    for (const step of METTA_PRACTICE_STEPS) {
      expect(instructions).toHaveTextContent(step, { exact: false });
    }
  });

  it('offers none of the catalog actions: the week is never assigned or copied', () => {
    const { queryByText } = renderDetail();
    expect(queryByText(/Use for/)).toBeNull();
    expect(queryByText(/Duplicate/)).toBeNull();
  });
});
