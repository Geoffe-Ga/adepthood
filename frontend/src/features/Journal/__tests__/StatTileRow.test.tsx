/* eslint-env jest */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { render } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

jest.mock('../HabitsStatTile', () => {
  const { View } = require('react-native');
  const Stub = () => <View testID="stub-habits" />;
  return { __esModule: true, default: Stub };
});

jest.mock('../PracticesStatTile', () => {
  const { View } = require('react-native');
  const Stub = () => <View testID="stub-practices" />;
  return { __esModule: true, default: Stub };
});

jest.mock('../ReadingsStatTile', () => {
  const { View } = require('react-native');
  const Stub = () => <View testID="stub-readings" />;
  return { __esModule: true, default: Stub };
});

jest.mock('../JournalTargetStatTile', () => {
  const { View } = require('react-native');
  const Stub = () => <View testID="stub-journal-target" />;
  return { __esModule: true, default: Stub };
});

import s, { STAT_TILE_BASIS, STAT_TILE_MIN_COLUMN } from '../StatTile.styles';
import StatTileRow from '../StatTileRow';

import { useDepthPreferencesStore } from '@/store/useDepthPreferencesStore';

beforeEach(() => {
  useDepthPreferencesStore.setState({
    enable_habits: true,
    enable_practices: true,
    enable_course: true,
  });
});

describe('StatTileRow', () => {
  it('renders all four tiles, in order, when every ring is on', () => {
    const { getByTestId, getAllByTestId } = render(<StatTileRow />);
    expect(getByTestId('journal-stat-tile-row')).toBeTruthy();
    expect(getAllByTestId(/^stub-/).map((tile) => tile.props.testID)).toEqual([
      'stub-habits',
      'stub-practices',
      'stub-readings',
      'stub-journal-target',
    ]);
  });

  it('hides both habit tiles when the habits ring is off', () => {
    useDepthPreferencesStore.setState({ enable_habits: false, enable_practices: true });
    const { getByTestId, queryByTestId } = render(<StatTileRow />);
    expect(getByTestId('journal-stat-tile-row')).toBeTruthy();
    expect(queryByTestId('stub-habits')).toBeNull();
    expect(queryByTestId('stub-journal-target')).toBeNull();
    expect(getByTestId('stub-practices')).toBeTruthy();
  });

  it('hides the readings tile when the course ring is off', () => {
    useDepthPreferencesStore.setState({ enable_course: false });
    const { getByTestId, queryByTestId } = render(<StatTileRow />);
    expect(queryByTestId('stub-readings')).toBeNull();
    expect(getByTestId('stub-habits')).toBeTruthy();
  });

  it('keeps the row for readings alone', () => {
    useDepthPreferencesStore.setState({ enable_habits: false, enable_practices: false });
    const { getAllByTestId } = render(<StatTileRow />);
    expect(getAllByTestId(/^stub-/).map((tile) => tile.props.testID)).toEqual(['stub-readings']);
  });

  it('hides the practices tile when the practices ring is off', () => {
    useDepthPreferencesStore.setState({ enable_habits: true, enable_practices: false });
    const { getByTestId, queryByTestId } = render(<StatTileRow />);
    expect(getByTestId('journal-stat-tile-row')).toBeTruthy();
    expect(getByTestId('stub-habits')).toBeTruthy();
    expect(queryByTestId('stub-practices')).toBeNull();
  });

  it('renders nothing when all three rings are off', () => {
    useDepthPreferencesStore.setState({
      enable_habits: false,
      enable_practices: false,
      enable_course: false,
    });
    const { queryByTestId } = render(<StatTileRow />);
    expect(queryByTestId('journal-stat-tile-row')).toBeNull();
  });

  it('wraps its tiles into a column when two cannot each keep a whole-word column (#3440)', () => {
    const { getByTestId } = render(<StatTileRow />);
    const row = StyleSheet.flatten(getByTestId('journal-stat-tile-row').props.style);
    expect(row.flexWrap).toBe('wrap');
    const tile = StyleSheet.flatten(s.tile);
    expect(tile.minWidth).toBe(STAT_TILE_MIN_COLUMN);
    // Equal growth keeps two side-by-side tiles the same width, as before.
    expect(tile.flexGrow).toBe(1);
    expect(Object.keys(tile)).not.toContain('flex');
  });

  it('starts each tile at a share that fits two to a line and never three (#3144)', () => {
    expect(StyleSheet.flatten(s.tile).flexBasis).toBe(STAT_TILE_BASIS);
    const share = Number.parseFloat(STAT_TILE_BASIS);
    expect(share * 3).toBeGreaterThan(100);
    expect(share * 2).toBeLessThan(100);
  });
});
