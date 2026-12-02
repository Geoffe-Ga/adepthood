/**
 * ``SupportAccessSection`` -- "Support access" on Where your writing lives (#3887).
 *
 * The owner's side of the one sanctioned way anyone at Adepthood may read
 * their Corpus: a time-boxed, read-only grant. With none standing, the owner
 * may give one ("Let support look at my Corpus", 2, 8 or 24 hours). An
 * operator's pending request shows its reason and note verbatim, when it opens
 * by itself, and one tap to decline (or to let it open now). An open grant
 * shows until when, and "Stop now".
 *
 * Read on arrival and on return; every step answers with the grant as it now
 * stands, which replaces the one on screen.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';

import { SETTINGS_CARD_LABEL_LETTER_SPACING } from './shared/settingsFormLayout';
import { SUPPORT_HOURS, clockPhrase, standingGrant } from './supportAccess';
import {
  SUPPORT_APPROVE,
  SUPPORT_DECLINE,
  SUPPORT_FAILED,
  SUPPORT_HEADING,
  SUPPORT_HOURS_LABEL,
  SUPPORT_INCIDENT_OPEN,
  SUPPORT_NOTE_LABEL,
  SUPPORT_OFFER,
  SUPPORT_OPEN_UNTIL,
  SUPPORT_OPENS_AT,
  SUPPORT_REQUESTED,
  SUPPORT_STOP,
  SUPPORT_UNAVAILABLE,
  SUPPORT_WHAT_IT_IS,
} from './supportAccessCopy';

import { vault, type OperatorGrant } from '@/api';
import {
  BORDER_RADIUS,
  SPACING,
  accent,
  ink,
  rhythm,
  surface,
  type as typeRamp,
} from '@/design/tokens';
import { useRefetchOnFocus } from '@/hooks/useRefetchOnFocus';

/** The smallest comfortable touch target, per the design system. */
const MIN_TOUCH = 44;

type SectionState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'loaded'; readonly grant: OperatorGrant | null; readonly failed: boolean };

/** Read the standing grant on mount and on every return. */
function useStandingGrant(): [SectionState, (next: SectionState) => void] {
  const [state, setState] = useState<SectionState>({ kind: 'loading' });
  const latest = useRef(0);
  const read = useCallback(() => {
    latest.current += 1;
    const ticket = latest.current;
    vault.operatorGrants().then(
      (grants) => {
        if (ticket === latest.current) {
          setState({ kind: 'loaded', grant: standingGrant(grants, Date.now()), failed: false });
        }
      },
      () => {
        if (ticket === latest.current) setState({ kind: 'unavailable' });
      },
    );
  }, []);
  useEffect(() => {
    read();
    return () => {
      latest.current += 1;
    };
  }, [read]);
  useRefetchOnFocus(read);
  return [state, setState];
}

/** One plain button, at least a finger high. */
const Action = ({
  label,
  onPress,
  testID,
}: {
  label: string;
  onPress: () => void;
  testID: string;
}): React.JSX.Element => {
  const t = typeRamp(useWindowDimensions().width);
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={styles.action}
      testID={testID}
    >
      <Text style={[t.body, styles.actionText]}>{label}</Text>
    </Pressable>
  );
};

/** The reason and, when an operator left one, their note verbatim. */
const Why = ({ grant }: { grant: OperatorGrant }): React.JSX.Element => {
  const t = typeRamp(useWindowDimensions().width);
  return (
    <>
      <Text style={[t.caption, styles.soft]} testID="support-access-reason">
        {grant.reason_label}
      </Text>
      {grant.note === null ? null : (
        <Text style={[t.body, styles.primary]} testID="support-access-note">
          {`${SUPPORT_NOTE_LABEL} ${grant.note}`}
        </Text>
      )}
    </>
  );
};

type Act = (_step: () => Promise<OperatorGrant>) => void;

/** No grant stands: the owner's own offer, for 2, 8 or 24 hours. */
const Offer = ({ act }: { act: Act }): React.JSX.Element => {
  const t = typeRamp(useWindowDimensions().width);
  return (
    <View testID="support-access-offer">
      <Text style={[t.body, styles.primary]}>{SUPPORT_OFFER}</Text>
      <View style={styles.actions}>
        {SUPPORT_HOURS.map((hours) => (
          <Action
            key={hours}
            label={SUPPORT_HOURS_LABEL(hours)}
            onPress={() => act(() => vault.giveSupportAccess(hours))}
            testID={`support-access-give-${hours}`}
          />
        ))}
      </View>
    </View>
  );
};

/** An operator's request waiting on the owner: why, when it opens, and one tap either way. */
const Pending = ({ grant, act }: { grant: OperatorGrant; act: Act }): React.JSX.Element => {
  const t = typeRamp(useWindowDimensions().width);
  return (
    <View testID="support-access-pending">
      <Text style={[t.body, styles.primary]}>{SUPPORT_REQUESTED}</Text>
      <Why grant={grant} />
      <Text style={[t.caption, styles.soft]}>{SUPPORT_OPENS_AT(clockPhrase(grant.opens_at))}</Text>
      <View style={styles.actions}>
        <Action
          label={SUPPORT_DECLINE}
          onPress={() => act(() => vault.declineOperatorGrant())}
          testID="support-access-decline"
        />
        <Action
          label={SUPPORT_APPROVE}
          onPress={() => act(() => vault.approveOperatorGrant())}
          testID="support-access-approve"
        />
      </View>
    </View>
  );
};

/** An open grant: until when, why, and Stop now. */
const Open = ({ grant, act }: { grant: OperatorGrant; act: Act }): React.JSX.Element => {
  const t = typeRamp(useWindowDimensions().width);
  const incident = grant.reason === 'security_incident';
  return (
    <View testID="support-access-open">
      <Text style={[t.body, styles.primary]}>
        {incident ? SUPPORT_INCIDENT_OPEN : SUPPORT_OPEN_UNTIL(clockPhrase(grant.ends_at))}
      </Text>
      <Why grant={grant} />
      <Action
        label={SUPPORT_STOP}
        onPress={() => act(() => vault.stopOperatorGrant(grant.grant_id))}
        testID="support-access-stop"
      />
    </View>
  );
};

/** What to show for the standing grant, or the owner's offer when none stands. */
const Body = ({ grant, act }: { grant: OperatorGrant | null; act: Act }): React.JSX.Element => {
  if (grant === null) return <Offer act={act} />;
  if (grant.state === 'pending') return <Pending grant={grant} act={act} />;
  return <Open grant={grant} act={act} />;
};

/** "Support access": the heading, the one line, and the standing grant or the offer. */
const SupportAccessSection = (): React.JSX.Element => {
  const t = typeRamp(useWindowDimensions().width);
  const [state, setState] = useStandingGrant();
  const act = useCallback(
    (step: () => Promise<OperatorGrant>) => {
      step().then(
        (grant) =>
          setState({ kind: 'loaded', grant: standingGrant([grant], Date.now()), failed: false }),
        () =>
          setState(state.kind === 'loaded' ? { ...state, failed: true } : { kind: 'unavailable' }),
      );
    },
    [state, setState],
  );
  return (
    <View style={styles.section} testID="support-access">
      <Text style={[t.caption, styles.heading]} accessibilityRole="header">
        {SUPPORT_HEADING}
      </Text>
      <Text style={[t.caption, styles.caption]}>{SUPPORT_WHAT_IT_IS}</Text>
      {state.kind === 'loading' ? <ActivityIndicator testID="support-access-loading" /> : null}
      {state.kind === 'unavailable' ? (
        <Text style={[t.body, styles.muted]} testID="support-access-unavailable">
          {SUPPORT_UNAVAILABLE}
        </Text>
      ) : null}
      {state.kind === 'loaded' ? (
        <View style={styles.card}>
          <Body grant={state.grant} act={act} />
          {state.failed ? (
            <Text style={[t.caption, styles.muted]} testID="support-access-failed">
              {SUPPORT_FAILED}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
};

const styles = StyleSheet.create({
  section: {
    marginTop: SPACING.md,
    marginBottom: SPACING.lg,
  },
  heading: {
    color: ink.muted,
    textTransform: 'uppercase',
    letterSpacing: SETTINGS_CARD_LABEL_LETTER_SPACING,
    marginBottom: SPACING.xs,
  },
  caption: {
    color: ink.soft,
    marginBottom: rhythm.blockGap,
  },
  card: {
    borderWidth: 1,
    borderColor: surface.hairline,
    borderRadius: BORDER_RADIUS.lg,
    backgroundColor: surface.raised,
    padding: SPACING.lg,
    gap: SPACING.sm,
  },
  primary: {
    color: ink.primary,
  },
  soft: {
    color: ink.soft,
  },
  muted: {
    color: ink.muted,
  },
  // Columns and rows both spaced, so a wrapped choice still reads as its own button.
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    columnGap: SPACING.lg,
  },
  // No side padding: each choice lines up with the words above it.
  action: {
    minHeight: MIN_TOUCH,
    justifyContent: 'center',
    alignSelf: 'flex-start',
  },
  actionText: {
    color: accent.primary,
  },
});

export default SupportAccessSection;
