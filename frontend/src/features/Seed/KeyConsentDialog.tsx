/**
 * The once-per-press question about the owner's own AI key (#3815).
 *
 * Shown before an upload run starts, and before a sort is pressed again from
 * its row on the Corpus dashboard, when a key is saved and the storage that
 * keeps the Corpus would spend that key's vendor. It names the vendor, what
 * writing goes there and why, that Intimate writing never does, and who pays.
 * "Use my key" lets that one press carry the key; "Not now" sends nothing and
 * the writing waits for AI. The answer is never kept past the press it is for.
 *
 * A React Native ``Modal``, so it is the same dialog on the web and on a phone;
 * both buttons meet the 44pt touch floor through the shared ``Button``.
 */
import React from 'react';
import { Modal, StyleSheet, Text, View, useWindowDimensions } from 'react-native';

import { Button } from '@/components/Button';
import {
  BORDER_RADIUS,
  SPACING,
  colors,
  ink,
  surface,
  surfaceShadow,
  type as typeRamp,
} from '@/design/tokens';
import {
  keyConsentCopy,
  type KeyConsentOccasion,
  type VaultKeyVendor,
} from '@/features/Journal/vaultKeyCopy';

/** What the dialog is asking about: whose vendor, for which press. */
export interface KeyConsentPrompt {
  vendor: VaultKeyVendor;
  occasion: KeyConsentOccasion;
}

interface KeyConsentDialogProps {
  /** The open question, or null while nothing is being asked. */
  prompt: KeyConsentPrompt | null;
  /** The owner's answer: true for "Use my key". Dismissing the dialog is a no. */
  onAnswer: (_useKey: boolean) => void;
}

/** The question, open while ``prompt`` is set. */
export function KeyConsentDialog({ prompt, onAnswer }: KeyConsentDialogProps): React.JSX.Element {
  return (
    <Modal
      visible={prompt !== null}
      transparent
      animationType="fade"
      onRequestClose={() => onAnswer(false)}
    >
      {prompt === null ? null : <KeyConsentBody prompt={prompt} onAnswer={onAnswer} />}
    </Modal>
  );
}

/** The dialog surface, rendered only while it is asking. */
function KeyConsentBody({
  prompt,
  onAnswer,
}: {
  prompt: KeyConsentPrompt;
  onAnswer: (_useKey: boolean) => void;
}): React.JSX.Element {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const copy = keyConsentCopy(prompt.vendor, prompt.occasion);
  return (
    <View style={styles.overlay}>
      <View
        style={styles.dialog}
        role="dialog"
        aria-modal
        aria-label={copy.title}
        testID="key-consent-dialog"
      >
        <Text style={[t.heading, styles.title]} role="heading">
          {copy.title}
        </Text>
        <Text style={[t.body, styles.body]} testID="key-consent-body">
          {copy.body}
        </Text>
        <Text style={[t.body, styles.body]} testID="key-consent-cost">
          {copy.cost}
        </Text>
        <View style={styles.actions}>
          <Button
            label={copy.decline}
            variant="secondary"
            onPress={() => onAnswer(false)}
            testID="key-consent-not-now"
          />
          <Button
            label={copy.confirm}
            onPress={() => onAnswer(true)}
            testID="key-consent-use-key"
          />
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: SPACING.md,
    backgroundColor: colors.mystical.overlay,
  },
  dialog: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: surface.raised,
    borderRadius: BORDER_RADIUS.lg,
    padding: SPACING.lg,
    gap: SPACING.sm,
    ...surfaceShadow.card,
  },
  title: { color: ink.primary },
  body: { color: ink.soft },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    gap: SPACING.sm,
    marginTop: SPACING.sm,
  },
});
