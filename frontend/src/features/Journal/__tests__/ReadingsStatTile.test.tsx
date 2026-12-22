/* eslint-env jest */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';

const mockNavigate = jest.fn();
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate }),
}));

let mockSummary: ReadingsSummary = { status: 'loading' };
jest.mock('../useReadingsSummary', () => ({ useReadingsSummary: () => mockSummary }));

import ReadingsStatTile from '../ReadingsStatTile';
import type { ReadingsSummary } from '../useReadingsSummary';
const TILE = 'journal-readings-tile';

beforeEach(() => {
  mockNavigate.mockClear();
});

describe('ReadingsStatTile', () => {
  it('shows chapters read of the stage and opens that stage', () => {
    mockSummary = { status: 'ready', stageNumber: 4, readItems: 3, totalItems: 12 };
    const { getByTestId, getByText } = render(<ReadingsStatTile />);
    expect(getByText('3/12 read')).toBeTruthy();
    const tile = getByTestId(TILE);
    expect(tile.props.accessibilityLabel).toBe('Readings, 3 of 12 read. Open course');
    fireEvent.press(tile);
    expect(mockNavigate).toHaveBeenCalledWith('Course', { stageNumber: 4 });
  });

  it('shows the skeleton and no count while loading', () => {
    mockSummary = { status: 'loading' };
    const { getByTestId, queryByText } = render(<ReadingsStatTile />);
    expect(getByTestId(`${TILE}-skeleton`)).toBeTruthy();
    expect(queryByText(/read$/)).toBeNull();
  });

  it('degrades to a countless, still-pressable tile when the stage is locked or unread', () => {
    mockSummary = { status: 'unavailable' };
    const { getByTestId, queryByTestId, queryByText } = render(<ReadingsStatTile />);
    const tile = getByTestId(TILE);
    expect(queryByText(/read$/)).toBeNull();
    expect(queryByTestId(`${TILE}-skeleton`)).toBeNull();
    expect(tile.props.accessibilityLabel).toBe('Readings, count unavailable. Open course');
    fireEvent.press(tile);
    expect(mockNavigate).toHaveBeenCalledWith('Course', undefined);
  });

  it('says so before the program has begun, and leaves beginning to the Course tab', () => {
    mockSummary = { status: 'notStarted' };
    const { getByTestId, getByText } = render(<ReadingsStatTile />);
    expect(getByText('Not started yet')).toBeTruthy();
    const tile = getByTestId(TILE);
    expect(tile.props.accessibilityLabel).toBe('Readings, not started yet. Open course');
    fireEvent.press(tile);
    expect(mockNavigate).toHaveBeenCalledWith('Course', undefined);
  });

  it('says a stage has no readings rather than counting to zero', () => {
    mockSummary = { status: 'ready', stageNumber: 1, readItems: 0, totalItems: 0 };
    const { getByText, queryByText } = render(<ReadingsStatTile />);
    expect(getByText('No readings yet')).toBeTruthy();
    expect(queryByText('0/0 read')).toBeNull();
  });
});
