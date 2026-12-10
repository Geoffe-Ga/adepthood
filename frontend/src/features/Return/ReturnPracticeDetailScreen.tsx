/**
 * ``ReturnPracticeDetailScreen`` — Practice details for this week of the
 * Return (#3973). While an arc runs, the drawer's "Practice details" opens
 * here rather than on the person's own practice: the week's practice, shown
 * exactly as any practice's details are (name, badges, description,
 * instructions, configuration), with the Return's week where a catalog
 * practice names its stage. Read-only — the week is never assigned, copied or
 * shared, so none of the catalog's actions apply.
 */
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import React from 'react';
import { StyleSheet } from 'react-native';

import { RETURN_HERO_NAME } from './returnCopy';
import { returnWeekPractice } from './returnWeekPractice';

import { ScreenScaffold } from '@/components/layout/ScreenScaffold';
import { SPACING } from '@/design/tokens';
import { PracticeSummary } from '@/features/Practice/screens/PracticeDetailScreen';
import type { RootStackParamList } from '@/navigation/RootStack';

export type ReturnPracticeDetailScreenProps = NativeStackScreenProps<
  RootStackParamList,
  'ReturnPracticeDetail'
>;

function ReturnPracticeDetailScreen({ route }: ReturnPracticeDetailScreenProps): React.JSX.Element {
  const { week } = route.params;
  return (
    <ScreenScaffold scroll style={styles.scaffold} testID="return-practice-detail-screen">
      <PracticeSummary
        practice={returnWeekPractice(week)}
        placeLabel={`${RETURN_HERO_NAME} · Week ${week.week_number}`}
      />
    </ScreenScaffold>
  );
}

const styles = StyleSheet.create({
  scaffold: { paddingBottom: SPACING.xl },
});

export default ReturnPracticeDetailScreen;
