/* eslint-env jest */
/* global describe, it, expect */
// Pop-up cards sized as a share of the window have no margin of their own on a
// laptop: 90% of 1280px is a 1152px card. Each must also stop at a shared cap.
import { StyleSheet, type StyleProp, type ViewStyle } from 'react-native';

import { contentLayout, journalLayout } from '../tokens';

import courseStyles from '@/features/Course/Course.styles';
import habitStyles from '@/features/Habits/Habits.styles';
import mapStyles from '@/features/Map/Map.styles';

const DIALOG = journalLayout.pageMaxWidth;
const SHEET = contentLayout.maxWidth;

const CAPPED: [string, StyleProp<ViewStyle>, number][] = [
  ['habit goal card', habitStyles.modalContent, DIALOG],
  ['habit settings card', habitStyles.settingsModalContent, DIALOG],
  ['habit edit card', habitStyles.editModalCard, DIALOG],
  ['confirm dialog', habitStyles.discardModal, DIALOG],
  ['habit reorder sheet', habitStyles.reorderModalContent, SHEET],
  ['habit onboarding sheet', habitStyles.onboardingModalContent, SHEET],
  ['map stage card', mapStyles.modalContent, DIALOG],
  ['course reader header', courseStyles.viewerHeader, SHEET],
  ['course reader controls', courseStyles.viewerFooter, SHEET],
];

describe('laptop reading margin', () => {
  it.each(CAPPED)('stops the %s at its shared cap', (_name, style, cap) => {
    expect(StyleSheet.flatten(style).maxWidth).toBe(cap);
  });
});
