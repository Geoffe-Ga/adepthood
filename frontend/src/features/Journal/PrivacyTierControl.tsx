/**
 * ``PrivacyTierControl`` — the three-tier privacy chooser on the journal editor.
 *
 * A radio-like segmented control (public / personal / intimate) that lets the
 * writer set how open an entry is. Choosing ``intimate`` reveals a one-line
 * explainer that the entry is never sent to AI — the resonance affordance is
 * gated off for intimate entries in the hosting screen. ``personal`` is the
 * backend default and the selection when no ``value`` is supplied.
 *
 * Presentational and controlled: ``onChange`` is the only output; the host owns
 * the tier and persists it (create/update).
 */
import React from 'react';
import { Text, View } from 'react-native';

import styles from './JournalEntry.styles';

import type { JournalClassification } from '@/api';
import { RadioGroup, RadioOption } from '@/components/RadioOption';

/** Privacy tier for a journal entry; alias of the canonical API type. */
export type PrivacyTier = JournalClassification;

/** The shared default privacy tier, used when no ``value`` is supplied. */
export const DEFAULT_TIER: PrivacyTier = 'personal';

/** One-line copy shown under the control when ``intimate`` is selected. */
const INTIMATE_EXPLAINER =
  'Intimate pages stay in your Adepthood journal and are not shared with AI for new readings or copied to your Corpus. Earlier copies kept outside Adepthood are requested for removal; they may remain until the storage that holds them confirms. Adepthood retries pending removal when it can reach that storage.';

interface TierOption {
  tier: PrivacyTier;
  label: string;
  /** Screen-reader hint describing what the tier means. */
  hint: string;
}

/** The three tiers, ordered most-open → most-private. */
const TIER_OPTIONS: readonly TierOption[] = [
  { tier: 'public', label: 'Public', hint: 'Most open privacy tier.' },
  { tier: 'personal', label: 'Personal', hint: 'For readings and reflections you request.' },
  {
    tier: 'intimate',
    label: 'Intimate',
    hint: 'Not used for new AI readings; resonance is paused.',
  },
];

/** The visible name of a tier, as the control labels it. */
export function tierLabel(tier: PrivacyTier): string {
  return TIER_OPTIONS.find((option) => option.tier === tier)?.label ?? tier;
}

export interface PrivacyTierControlProps {
  /** The currently-selected tier; defaults to ``personal`` when omitted. */
  value?: PrivacyTier;
  /** Called with the chosen tier when an option is pressed. */
  onChange: (_tier: PrivacyTier) => void;
  /** When true, taps are inert — used while an entry's load has failed. */
  disabled?: boolean;
  /**
   * Whether to render the built-in intimate explainer. Defaults to ``true`` for
   * the writing editor; a host that shows its own intimate copy (e.g. the
   * capture flow's transcription gate) passes ``false`` to avoid a duplicate.
   */
  showExplainer?: boolean;
  /** What a screen reader calls the group; a host judging a file names the file. */
  groupLabel?: string;
  /** Prefix of each option's test id, for a host that shows more than one control. */
  testIDPrefix?: string;
}

/**
 * The privacy tier segmented control plus its intimate-only explainer. Rendered
 * in the writing column of {@link JournalEntryScreen}.
 */
function PrivacyTierControl({
  value = DEFAULT_TIER,
  onChange,
  disabled = false,
  showExplainer = true,
  groupLabel = 'Entry privacy',
  testIDPrefix = 'privacy-tier',
}: PrivacyTierControlProps): React.JSX.Element {
  return (
    <View style={styles.privacyTierControl}>
      <RadioGroup style={styles.privacyTierRow} accessibilityLabel={groupLabel}>
        {TIER_OPTIONS.map((option) => (
          <RadioOption
            key={option.tier}
            label={option.label}
            selected={option.tier === value}
            onPress={() => {
              if (!disabled) onChange(option.tier);
            }}
            disabled={disabled}
            testID={`${testIDPrefix}-${option.tier}`}
            accessibilityHint={option.hint}
            style={styles.privacyTierOption}
            selectedStyle={styles.privacyTierOptionSelected}
            labelStyle={styles.privacyTierLabel}
            selectedLabelStyle={styles.privacyTierLabelSelected}
          />
        ))}
      </RadioGroup>
      {value === 'intimate' && showExplainer ? (
        <Text style={styles.privacyTierExplainer} testID="privacy-tier-explainer">
          {INTIMATE_EXPLAINER}
        </Text>
      ) : null}
    </View>
  );
}

export default PrivacyTierControl;
