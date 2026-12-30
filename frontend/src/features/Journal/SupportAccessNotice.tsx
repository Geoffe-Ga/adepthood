/**
 * ``SupportAccessNotice`` -- the notification centre's word on support access (#3887).
 *
 * When an operator has asked to read the writer's Corpus, or a grant is open,
 * it says so here, with one door to Where your writing lives, where the writer
 * reads the reason and note and decides. Nothing when no grant stands. Reports
 * its presence like every other section, so "Nothing waiting." stays true.
 */
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';

import { useReportNotificationPresence } from './notificationPresence';

import { vault, type OperatorGrant } from '@/api';
import { BORDER_RADIUS, SPACING, accent, ink, surface, type as typeRamp } from '@/design/tokens';
import { standingGrant } from '@/features/Settings/supportAccess';
import {
  SUPPORT_NOTICE_OPEN,
  SUPPORT_NOTICE_OPEN_SETTINGS,
  SUPPORT_NOTICE_PENDING,
} from '@/features/Settings/supportAccessCopy';
import type { RootStackParamList } from '@/navigation/RootStack';

/** The smallest comfortable touch target, per the design system. */
const MIN_TOUCH = 44;

/** The standing grant, read once per mount; ``null`` for none or a read that failed. */
function useStanding(): OperatorGrant | null {
  const [grant, setGrant] = useState<OperatorGrant | null>(null);
  useEffect(() => {
    let live = true;
    vault.operatorGrants().then(
      (grants) => {
        if (live) setGrant(standingGrant(grants, Date.now()));
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);
  return grant;
}

const SupportAccessNotice = (): React.JSX.Element | null => {
  const t = typeRamp(useWindowDimensions().width);
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const grant = useStanding();
  useReportNotificationPresence('supportAccess', grant !== null, grant === null ? 0 : 1);
  if (grant === null) return null;
  return (
    <View style={styles.card} testID="support-access-notice">
      <Text style={[t.body, styles.line]}>
        {grant.state === 'pending' ? SUPPORT_NOTICE_PENDING : SUPPORT_NOTICE_OPEN}
      </Text>
      <Text style={[t.caption, styles.reason]}>{grant.reason_label}</Text>
      <Pressable
        onPress={() => navigation.navigate('VaultSettings')}
        accessibilityRole="button"
        accessibilityLabel={SUPPORT_NOTICE_OPEN_SETTINGS}
        style={styles.door}
        testID="support-access-notice-open"
      >
        <Text style={[t.body, styles.doorText]}>{SUPPORT_NOTICE_OPEN_SETTINGS}</Text>
      </Pressable>
    </View>
  );
};

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderColor: surface.hairline,
    borderRadius: BORDER_RADIUS.lg,
    backgroundColor: surface.raised,
    padding: SPACING.lg,
    gap: SPACING.xs,
    marginBottom: SPACING.md,
  },
  line: {
    color: ink.primary,
  },
  reason: {
    color: ink.soft,
  },
  door: {
    minHeight: MIN_TOUCH,
    justifyContent: 'center',
    alignSelf: 'flex-start',
  },
  doorText: {
    color: accent.primary,
  },
});

export default SupportAccessNotice;
