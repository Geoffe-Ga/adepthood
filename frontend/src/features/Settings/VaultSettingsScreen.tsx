/**
 * ``VaultSettingsScreen`` — "Where your writing lives", reached from the Your
 * corpus group in Settings, and the only place a person can attach a space of
 * their own to their account.
 *
 * Two things live here under one promise. The deck at the top describes a vault
 * to somebody who may never run one, and it renders on every path — including a
 * dead network — because the floor it states ("Adepthood is complete without a
 * vault") is true whether or not the server answered. Below it is the form,
 * which is the part that touches a credential.
 *
 * **The form is folded behind "Advanced" (#3007).** Most people will never run
 * a vault of their own, so the fold explains what it is, who it is for and what
 * it is not before it shows two fields. It starts closed, except for somebody
 * whose own vault is connected, who should find Disconnect without a press. It
 * is remembered for this visit only. The feedback line sits outside it, so a
 * read that failed is still said while the fold is closed.
 *
 * **The key is write-only across the whole seam.** It goes out on one body and
 * comes back on no response: it is never persisted on the device, never logged,
 * and never echoed into a status line, a refusal or the connected card. The
 * field is cleared as soon as a connection has been *accepted*, and the reveal
 * is dropped on every send — but a refused key is deliberately kept, behind the
 * mask, so the address can be corrected without fetching it again. Most
 * refusals on this seam are about the address, and clearing the key on those
 * would charge a re-paste for every typo.
 *
 * **The address is judged by the server alone.** This screen checks only that
 * the two fields are non-empty; every verdict on an address — on its shape, and
 * on where it points — comes back as one of seven codes, which is why there are
 * seven different sentences rather than one "something went wrong". A screen
 * that collapsed them would leave somebody re-pasting the same address forever.
 *
 * **What the read found is a three-state answer.** A read that failed is not a
 * report that nothing is attached, so the screen says so and a connect made
 * from that state asks before it sends. See ``vaultConnectionState``.
 *
 * **A managed vault can be checked on demand (#3406).** "Check now" beside it
 * runs one handshake per press and says whether the vault answered; nothing
 * checks on open. See ``ManagedVaultReachability``.
 *
 * **Agents come last (#3534).** Below the connection, "Agents that may read
 * your vault" lists every agent the person approved and lets them stop one;
 * see ``ConnectedAgentsSection``. It reads its own list and is handed the
 * connection this screen already read, so the address to give an agent comes
 * from the same one answer.
 */
import { ChevronDown, ChevronRight } from 'lucide-react-native';
import React, { useCallback, useEffect, useState } from 'react';
import type { Dispatch, ReactNode, SetStateAction } from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  useWindowDimensions,
} from 'react-native';

import ConfirmDialog from '../Habits/components/ConfirmDialog';

import ConnectedAgentsSection from './ConnectedAgentsSection';
import CorpusReadersList from './CorpusReadersList';
import { ManagedVaultReachability } from './ManagedVaultReachability';
import { SettingsFeedbackBanner } from './shared/SettingsFeedbackBanner';
import {
  SETTINGS_BUTTON_PADDING,
  SETTINGS_CARD_LABEL_LETTER_SPACING,
  SETTINGS_MONOSPACE_FONT,
  settingsFormStyles,
} from './shared/settingsFormLayout';
import type { SettingsFormState } from './shared/useSettingsForm';
import { useSettingsFormState, useSettingsSubmit } from './shared/useSettingsForm';
import SupportAccessSection from './SupportAccessSection';
import { useVaultConnectionState } from './useVaultConnectionState';
import {
  NOTHING_CONNECTED,
  readConnectionState,
  type VaultConnectionState,
} from './vaultConnectionState';
import {
  VAULT_ADDRESS_EXTRA_PARTS,
  VAULT_ADDRESS_INCOMPLETE,
  VAULT_ADDRESS_INSECURE,
  VAULT_ADDRESS_LABEL,
  VAULT_ADDRESS_MISSING,
  VAULT_ADDRESS_NOT_FOUND,
  VAULT_ADDRESS_PLACEHOLDER,
  VAULT_ADDRESS_PRIVATE,
  VAULT_ADDRESS_UNREADABLE,
  VAULT_ADD_HEADING,
  VAULT_ADVANCED_EXPLAINER,
  VAULT_ADVANCED_LEARN_MORE,
  VAULT_ADVANCED_NOT,
  VAULT_ADVANCED_TITLE,
  VAULT_CANCEL,
  VAULT_CONNECTED_LABEL,
  VAULT_CONNECTING_BUTTON,
  VAULT_CONNECTION_UNKNOWN,
  VAULT_MANAGED_CONNECTED,
  VAULT_DEPLOYMENT_CONNECTED,
  VAULT_CONNECT_BUTTON,
  VAULT_CONNECT_FAILED,
  VAULT_CONNECT_INTRO,
  VAULT_DISCONNECTING_BUTTON,
  VAULT_DISCONNECT_BUTTON,
  VAULT_DISCONNECT_CONFIRM_BODY,
  VAULT_DISCONNECT_CONFIRM_TITLE,
  VAULT_DISCONNECT_FAILED,
  VAULT_EYEBROW,
  VAULT_FLOOR,
  VAULT_INTIMATE,
  VAULT_KEY_HIDE,
  VAULT_KEY_LABEL,
  VAULT_KEY_MISSING,
  VAULT_KEY_PLACEHOLDER,
  VAULT_KEY_REFUSED,
  VAULT_KEY_SHOW,
  VAULT_LOAD_FAILED,
  VAULT_MANAGED_UNAVAILABLE_BODY,
  VAULT_MANAGED_UNKNOWN_BODY,
  VAULT_NONE_CONNECTED,
  VAULT_ACTIVATION_TITLE,
  VAULT_PROMISE,
  VAULT_REPLACE_BUTTON,
  VAULT_REPLACE_CONFIRM_BODY,
  VAULT_REPLACE_CONFIRM_TITLE,
  VAULT_REPLACE_HEADING,
  VAULT_REPLACE_UNKNOWN_CONFIRM_BODY,
  VAULT_REPLACE_UNKNOWN_CONFIRM_TITLE,
  VAULT_STATUS_CONNECTED,
  VAULT_STATUS_DISCONNECTED,
  VAULT_TITLE,
  VAULT_WHAT_IT_IS,
  HIGHER_SELF_GAIN,
} from './vaultCopy';
import { VAULT_DASHBOARD_OPEN_LABEL } from './vaultDashboardCopy';
import { VAULT_RUN_YOUR_OWN_DOC_URL } from './vaultLinks';

import { ApiError, vault, vaultActivation, type VaultActivation } from '@/api';
import { decorativeHidden } from '@/components/a11yHidden';
import { Button } from '@/components/Button';
import { NAV_ICON_SIZE } from '@/components/drawer/navIcon';
import { ScreenHeader } from '@/components/layout/ScreenHeader';
import { ScreenScaffold } from '@/components/layout/ScreenScaffold';
import {
  BORDER_RADIUS,
  SPACING,
  accent,
  colors,
  editorialType,
  ink,
  rhythm,
  surface,
  touchTarget,
  type as typeRamp,
} from '@/design/tokens';
import type { RootStackParamList } from '@/navigation/RootStack';
import { openExternalUrl } from '@/utils/openExternalUrl';

/** The status every refusal on this seam arrives with; other faults are generic. */
const HTTP_UNPROCESSABLE = 422;

/**
 * The server's refusal vocabulary, mapped to the sentence written for each.
 *
 * Kept beside the screen that renders them rather than in ``vaultCopy`` (which
 * the copy guards sweep as strings) or in the shared ``errorMessages`` table:
 * these seven exist to answer one endpoint, and a second home for them is a
 * second place for them to drift out of step with it.
 *
 * Three questions, asked in this order and answered by the first that fails:
 * the four verdicts on the shape of the address, then the two on where it
 * points, then the one on whether the key could survive a header at all.
 *
 * Exported for the drift guard alone -- no other caller should reach for it,
 * and the screen reaches it through ``refusalMessage``. The map mirrors a
 * vocabulary three backend modules own, and a mirror is only honest while
 * something fails when it drifts: the guard reads these keys directly and
 * fails on the day a code is added or renamed on the server, on the backend
 * pull request that does it, rather than years later on somebody's screen.
 */
export const REFUSAL_SENTENCES = new Map<string, string>([
  ['vault_url_unparseable', VAULT_ADDRESS_UNREADABLE],
  ['vault_url_malformed', VAULT_ADDRESS_INCOMPLETE],
  ['vault_url_forbidden_components', VAULT_ADDRESS_EXTRA_PARTS],
  ['vault_url_insecure_transport', VAULT_ADDRESS_INSECURE],
  ['vault_url_private_address', VAULT_ADDRESS_PRIVATE],
  ['vault_url_unresolvable_host', VAULT_ADDRESS_NOT_FOUND],
  ['vault_key_unusable', VAULT_KEY_REFUSED],
]);

/** What one confirmation dialog asks. */
interface ConfirmPrompt {
  readonly title: string;
  readonly body: string;
}

/** Leaving a vault is asked about once, and always the same way. */
const DISCONNECT_PROMPT: ConfirmPrompt = {
  title: VAULT_DISCONNECT_CONFIRM_TITLE,
  body: VAULT_DISCONNECT_CONFIRM_BODY,
};

/**
 * What a connect asks before it sends, keyed on what the read established.
 *
 * A ``Map`` rather than a branch, and deliberately missing the ``none`` key: a
 * miss is the answer for a first connection, which replaces nothing and so is
 * charged no dialog. The unknown entry is the point of the whole state — the
 * read that failed may have been hiding a vault, and the only honest thing to
 * do with a binding nobody could see is to ask before overwriting it.
 */
const REPLACE_PROMPTS = new Map<VaultConnectionState['kind'], ConfirmPrompt>([
  ['connected', { title: VAULT_REPLACE_CONFIRM_TITLE, body: VAULT_REPLACE_CONFIRM_BODY }],
  ['managed', { title: VAULT_REPLACE_CONFIRM_TITLE, body: VAULT_REPLACE_CONFIRM_BODY }],
  // A vault of the account's own wins over the deployment binding (#3608), so
  // connecting one moves where copies go and is asked about like any swap.
  ['deployment', { title: VAULT_REPLACE_CONFIRM_TITLE, body: VAULT_REPLACE_CONFIRM_BODY }],
  [
    'unknown',
    { title: VAULT_REPLACE_UNKNOWN_CONFIRM_TITLE, body: VAULT_REPLACE_UNKNOWN_CONFIRM_BODY },
  ],
]);

/**
 * What to say about a failed connect.
 *
 * An unrecognised 422 code falls through to the generic sentence rather than
 * rendering the code: a refusal this client has not been taught yet is still
 * more likely to be worth a retry than a raw token nobody can act on.
 */
function refusalMessage(error: unknown): string {
  if (!(error instanceof ApiError) || error.status !== HTTP_UNPROCESSABLE) {
    return VAULT_CONNECT_FAILED;
  }
  return REFUSAL_SENTENCES.get(error.detail) ?? VAULT_CONNECT_FAILED;
}

/** Which field is blank, or ``null`` when both have something in them. */
function missingFieldMessage(address: string, key: string): string | null {
  if (!address.trim()) return VAULT_ADDRESS_MISSING;
  if (!key.trim()) return VAULT_KEY_MISSING;
  return null;
}

/**
 * The form's heading. Only a named vault earns "Replace"; the other two states
 * get the offer, which is an imperative rather than a claim about what is
 * attached. "Replace this vault" over a read that failed would assert the very
 * thing the read could not establish.
 */
function connectHeading(state: VaultConnectionState): string {
  return state.kind === 'connected' ? VAULT_REPLACE_HEADING : VAULT_ADD_HEADING;
}

/**
 * What pressing Connect must ask first, or ``undefined`` to send straight
 * through.
 *
 * A press with a blank field is never worth a dialog: it reaches the wire on no
 * path at all, so it goes through to be refused by the field check and told
 * which one is empty.
 */
function replacementPrompt(
  state: VaultConnectionState,
  address: string,
  key: string,
): ConfirmPrompt | undefined {
  if (missingFieldMessage(address, key) !== null) return undefined;
  return REPLACE_PROMPTS.get(state.kind);
}

// ---------------------------------------------------------------------------
// The deck
// ---------------------------------------------------------------------------

/** The part that renders whatever the network did. */
const VaultPromiseDeck = (): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  return (
    <>
      <ScreenHeader eyebrow={VAULT_EYEBROW} title={VAULT_TITLE} titleHidden testID="vault-header" />
      <Text style={[t.body, styles.body]} testID="vault-higher-self-gain">
        {HIGHER_SELF_GAIN}
      </Text>
      <Text style={[t.body, styles.body]} testID="vault-promise">
        {VAULT_PROMISE}
      </Text>
      <Text style={[t.body, styles.body]} testID="vault-what-it-is">
        {VAULT_WHAT_IT_IS}
      </Text>
      {/* No explicit label: the floor states its own optionality, and repeating
          the header's promise here would announce it twice in reading order. */}
      <Text style={[t.body, styles.body]} accessibilityRole="text" testID="vault-floor">
        {VAULT_FLOOR}
      </Text>
      <Text style={[t.caption, styles.caption]} testID="vault-intimate">
        {VAULT_INTIMATE}
      </Text>
    </>
  );
};

/**
 * What the fold says before the form: what it is, who it is for, what it is
 * not, where to read more, and that connecting can be undone.
 */
const VaultAdvancedExplanation = (): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  return (
    <>
      <Text style={[t.body, styles.body]} testID="vault-advanced-explainer">
        {VAULT_ADVANCED_EXPLAINER}
      </Text>
      <Text style={[t.caption, styles.caption]} testID="vault-advanced-not">
        {VAULT_ADVANCED_NOT}
      </Text>
      {/* A pressable around the words, as the app's other links are, so the
          target meets touchTarget.minimum rather than one line of text. */}
      <TouchableOpacity
        style={styles.linkTarget}
        accessibilityRole="link"
        accessibilityLabel={VAULT_ADVANCED_LEARN_MORE}
        onPress={() => void openExternalUrl(VAULT_RUN_YOUR_OWN_DOC_URL)}
        testID="vault-advanced-learn-more"
      >
        <Text style={styles.link}>{VAULT_ADVANCED_LEARN_MORE}</Text>
      </TouchableOpacity>
      <Text style={[t.caption, styles.caption]} testID="vault-connect-intro">
        {VAULT_CONNECT_INTRO}
      </Text>
    </>
  );
};

interface VaultAdvancedFoldProps {
  /** Whether the fold starts open. Read once, on mount; never persisted. */
  initiallyOpen: boolean;
  children: ReactNode;
}

/**
 * The Advanced section the bring-your-own form lives behind.
 *
 * Plain component state seeded once: it is not keyed on the connection, so a
 * disconnect made from inside it leaves it open on the form rather than
 * snapping shut, and a fresh visit starts from the seed again. The chevron is
 * decorative; the header's label is the section's name and its expanded state
 * says the rest.
 */
const VaultAdvancedFold = ({ initiallyOpen, children }: VaultAdvancedFoldProps) => {
  const [open, setOpen] = useState(initiallyOpen);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <View style={styles.fold}>
      <TouchableOpacity
        onPress={() => setOpen((previous) => !previous)}
        style={styles.foldHeader}
        accessibilityRole="button"
        accessibilityLabel={VAULT_ADVANCED_TITLE}
        accessibilityState={{ expanded: open }}
        testID="vault-advanced-toggle"
      >
        <Chevron color={accent.primary} size={NAV_ICON_SIZE} {...decorativeHidden()} />
        <Text style={styles.foldTitle}>{VAULT_ADVANCED_TITLE}</Text>
      </TouchableOpacity>
      {open ? (
        <View style={styles.foldBody} testID="vault-advanced-body">
          <VaultAdvancedExplanation />
          {children}
        </View>
      ) : null}
    </View>
  );
};

// ---------------------------------------------------------------------------
// The connection
// ---------------------------------------------------------------------------

interface ConnectedVaultCardProps {
  address: string;
  /** The server's sentence when the vault's sort is not finished (#3577). */
  classificationMessage?: string;
  busy: boolean;
  onRequestDisconnect: () => void;
}

/**
 * The server's own sentence saying the vault's sort is not finished (#3577),
 * or nothing. A partial sort must never read as the full one; a
 * finished sort is the norm and says nothing. No badge, no count, no button:
 * nothing is waiting on the person.
 */
const VaultSortNote = ({ message }: { message?: string }): React.JSX.Element | null =>
  message ? (
    <Text style={settingsFormStyles.body} testID="vault-classification-state">
      {message}
    </Text>
  ) : null;

/**
 * Where the copies go, and the way out.
 *
 * The address is shown verbatim because it is not a secret — the server hands
 * it back on every read — and in a monospace face because it is a value
 * somebody may want to compare character by character. The credential that
 * reaches it appears nowhere.
 */
const ConnectedVaultCard = ({
  address,
  classificationMessage,
  busy,
  onRequestDisconnect,
}: ConnectedVaultCardProps): React.JSX.Element => (
  <View style={styles.card} testID="vault-connected-card">
    <Text style={styles.cardLabel}>{VAULT_CONNECTED_LABEL}</Text>
    <Text style={styles.cardValue}>{address}</Text>
    <VaultSortNote message={classificationMessage} />
    <TouchableOpacity
      onPress={onRequestDisconnect}
      style={[styles.button, styles.destructiveButton]}
      disabled={busy}
      testID="disconnect-vault-button"
      accessibilityRole="button"
      accessibilityLabel={VAULT_DISCONNECT_BUTTON}
      accessibilityState={{ disabled: busy, busy }}
    >
      <Text style={styles.destructiveButtonText}>
        {busy ? VAULT_DISCONNECTING_BUTTON : VAULT_DISCONNECT_BUTTON}
      </Text>
    </TouchableOpacity>
  </View>
);

interface VaultKeyFieldProps {
  secret: string;
  reveal: boolean;
  onChangeSecret: (_value: string) => void;
  onToggleReveal: () => void;
}

/**
 * The credential field and the control that unmasks it.
 *
 * Masked by default and revealed only on request: the value is pasted from
 * somewhere else, so the reveal exists to check a paste rather than to read a
 * secret back, and nothing else on the screen ever shows it.
 */
const VaultKeyField = ({
  secret,
  reveal,
  onChangeSecret,
  onToggleReveal,
}: VaultKeyFieldProps): React.JSX.Element => (
  <>
    <Text style={settingsFormStyles.inputLabel}>{VAULT_KEY_LABEL}</Text>
    <View style={styles.inputRow}>
      <TextInput
        style={[styles.input, styles.inputInRow]}
        placeholder={VAULT_KEY_PLACEHOLDER}
        value={secret}
        onChangeText={onChangeSecret}
        autoCapitalize="none"
        autoCorrect={false}
        secureTextEntry={!reveal}
        accessibilityLabel={VAULT_KEY_LABEL}
        testID="vault-key-input"
      />
      <TouchableOpacity
        onPress={onToggleReveal}
        style={styles.revealButton}
        accessibilityRole="button"
        accessibilityLabel={reveal ? VAULT_KEY_HIDE : VAULT_KEY_SHOW}
      >
        <Text style={styles.revealButtonText}>{reveal ? VAULT_KEY_HIDE : VAULT_KEY_SHOW}</Text>
      </TouchableOpacity>
    </View>
  </>
);

interface VaultAddressFieldProps {
  address: string;
  onChangeAddress: (_value: string) => void;
}

/** Where the vault lives. Typed as an address, so none of the text helpers fire. */
const VaultAddressField = ({
  address,
  onChangeAddress,
}: VaultAddressFieldProps): React.JSX.Element => (
  <>
    <Text style={settingsFormStyles.inputLabel}>{VAULT_ADDRESS_LABEL}</Text>
    <TextInput
      style={styles.input}
      placeholder={VAULT_ADDRESS_PLACEHOLDER}
      value={address}
      onChangeText={onChangeAddress}
      autoCapitalize="none"
      autoCorrect={false}
      keyboardType="url"
      accessibilityLabel={VAULT_ADDRESS_LABEL}
      testID="vault-address-input"
    />
  </>
);

interface VaultConnectFormProps {
  heading: string;
  address: string;
  secret: string;
  reveal: boolean;
  submitting: boolean;
  onChangeAddress: (_value: string) => void;
  onChangeSecret: (_value: string) => void;
  onToggleReveal: () => void;
  onConnect: () => void;
}

/**
 * The two fields and the one button that sends them. The feedback line is
 * rendered by the section, after the fold, so it is seen with the fold closed.
 */
const VaultConnectForm = (props: VaultConnectFormProps): React.JSX.Element => (
  <View>
    <Text style={styles.formHeading} accessibilityRole="header">
      {props.heading}
    </Text>
    <VaultAddressField address={props.address} onChangeAddress={props.onChangeAddress} />
    <VaultKeyField
      secret={props.secret}
      reveal={props.reveal}
      onChangeSecret={props.onChangeSecret}
      onToggleReveal={props.onToggleReveal}
    />
    <TouchableOpacity
      onPress={props.onConnect}
      style={settingsFormStyles.primaryButton}
      disabled={props.submitting}
      testID="connect-vault-button"
      accessibilityRole="button"
      accessibilityLabel={VAULT_CONNECT_BUTTON}
      accessibilityState={{ disabled: props.submitting, busy: props.submitting }}
    >
      <Text style={settingsFormStyles.primaryButtonText}>
        {props.submitting ? VAULT_CONNECTING_BUTTON : VAULT_CONNECT_BUTTON}
      </Text>
    </TouchableOpacity>
  </View>
);

// ---------------------------------------------------------------------------
// Reading and writing the connection
// ---------------------------------------------------------------------------

interface ConnectArgs {
  form: SettingsFormState;
  secret: string;
  setSecret: Dispatch<SetStateAction<string>>;
  setReveal: Dispatch<SetStateAction<boolean>>;
  setState: Dispatch<SetStateAction<VaultConnectionState>>;
}

/**
 * Send the address and the key, then keep no more of the key than the next
 * attempt needs.
 *
 * Both values are trimmed: a pasted address or key arrives with the whitespace
 * the clipboard brought, and neither carries meaning at its edges.
 *
 * The re-mask is the first thing here rather than part of either outcome.
 * ``perform`` runs only once the field check has passed, so it marks exactly
 * the presses that put a key on the wire, and a key that has been sent has no
 * business still standing in the clear whichever way the request went. The
 * field itself is cleared only on acceptance: most refusals on this seam are
 * about the address, and clearing it on those would charge a fresh paste of the
 * key for every typo in the address.
 */
function useConnectSubmit({
  form,
  secret,
  setSecret,
  setReveal,
  setState,
}: ConnectArgs): () => Promise<void> {
  const { draft, setStatus } = form;
  const validate = useCallback(() => missingFieldMessage(draft, secret), [draft, secret]);
  const perform = useCallback(async () => {
    setReveal(false);
    const answer = await vault.connect({ vault_url: draft.trim(), api_key: secret.trim() });
    setSecret('');
    setState(readConnectionState(answer));
    setStatus(VAULT_STATUS_CONNECTED);
  }, [draft, secret, setReveal, setSecret, setState, setStatus]);
  const onError = useCallback((error: unknown) => refusalMessage(error), []);
  return useSettingsSubmit(form, { validate, perform, onError });
}

/** Detach the vault, and say what that did and did not change. */
function useDisconnectSubmit(
  form: SettingsFormState,
  setState: Dispatch<SetStateAction<VaultConnectionState>>,
): () => Promise<void> {
  const { setStatus } = form;
  const validate = useCallback(() => null, []);
  const perform = useCallback(async () => {
    await vault.disconnect();
    setState(NOTHING_CONNECTED);
    setStatus(VAULT_STATUS_DISCONNECTED);
  }, [setState, setStatus]);
  const onError = useCallback(() => VAULT_DISCONNECT_FAILED, []);
  return useSettingsSubmit(form, { validate, perform, onError });
}

/** A confirmation that has been asked and not yet answered. */
interface PendingConfirm {
  readonly prompt: ConfirmPrompt;
  readonly confirmLabel: string;
  readonly destructive: boolean;
  readonly onConfirm: () => Promise<void>;
}

interface ConfirmedActionArgs {
  /** What to ask, or ``undefined`` when this press needs no asking. */
  prompt: ConfirmPrompt | undefined;
  confirmLabel: string;
  destructive: boolean;
  onConfirm: () => Promise<void>;
  /** Raises the screen's one rendered dialog with this question. */
  ask: (_pending: PendingConfirm) => void;
}

/**
 * Ask before doing something that overwrites or undoes a binding.
 *
 * One hook for both the disconnect and the replace, because they are the same
 * gesture in different words, and two copies of a confirmation is a fix applied
 * to one of them. An absent ``prompt`` performs the action straight away:
 * whether there is anything to confirm is a fact about the data, not a second
 * code path for each caller to carry.
 *
 * The question is answered in the screen's one rendered ``ConfirmDialog``
 * rather than ``Alert.alert``, which react-native-web ships as an empty method:
 * on web its buttons never appear, so neither action could ever run (#2928).
 * The buttons are always [cancel, confirm] in that order, so the way out sits
 * in the same place on every dialog this screen raises.
 */
function useConfirmedAction({
  prompt,
  confirmLabel,
  destructive,
  onConfirm,
  ask,
}: ConfirmedActionArgs): () => void {
  return useCallback(() => {
    if (prompt === undefined) {
      void onConfirm();
      return;
    }
    ask({ prompt, confirmLabel, destructive, onConfirm });
  }, [prompt, confirmLabel, destructive, onConfirm, ask]);
}

interface PendingConfirmState {
  pendingConfirm: PendingConfirm | null;
  onCancelConfirm: () => void;
  onAcceptConfirm: () => void;
  ask: (_pending: PendingConfirm) => void;
}

/** The one open question, and the two ways of answering it. */
function usePendingConfirm(): PendingConfirmState {
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const onCancelConfirm = useCallback(() => setPendingConfirm(null), []);
  const onAcceptConfirm = useCallback(() => {
    setPendingConfirm(null);
    if (pendingConfirm !== null) void pendingConfirm.onConfirm();
  }, [pendingConfirm]);
  return { pendingConfirm, onCancelConfirm, onAcceptConfirm, ask: setPendingConfirm };
}

interface VaultController {
  state: VaultConnectionState;
  loading: boolean;
  form: SettingsFormState;
  secret: string;
  reveal: boolean;
  onChangeAddress: (_value: string) => void;
  onChangeSecret: (_value: string) => void;
  onToggleReveal: () => void;
  onConnect: () => void;
  onRequestDisconnect: () => void;
  pendingConfirm: PendingConfirm | null;
  onCancelConfirm: () => void;
  onAcceptConfirm: () => void;
}

type FieldEdits = Pick<VaultController, 'onChangeAddress' | 'onChangeSecret'>;

/**
 * Typing into either field, and the one thing both do besides.
 *
 * Editing clears the feedback banner: whatever the last attempt said was about
 * the values that were there then. What the *read* found is deliberately not
 * cleared with it — a keystroke changes nothing about whether a vault is
 * attached — which is why that notice lives outside the banner.
 */
function useFieldEdits(
  form: SettingsFormState,
  setSecret: Dispatch<SetStateAction<string>>,
): FieldEdits {
  const { setDraft, setError, setStatus } = form;
  const clearFeedback = useCallback(() => {
    setError(null);
    setStatus(null);
  }, [setError, setStatus]);
  const onChangeAddress = useCallback(
    (value: string) => {
      setDraft(value);
      clearFeedback();
    },
    [setDraft, clearFeedback],
  );
  const onChangeSecret = useCallback(
    (value: string) => {
      setSecret(value);
      clearFeedback();
    },
    [setSecret, clearFeedback],
  );
  return { onChangeAddress, onChangeSecret };
}

/**
 * Everything the connection half of the screen renders from.
 *
 * The shared settings form holds a single draft, so the address rides in it and
 * the key gets its own state beside it. Widening the shared hook to two drafts
 * would push a credential-shaped field into the screens that have no credential.
 */
function useVaultConnection(): VaultController {
  const form = useSettingsFormState('');
  const [secret, setSecret] = useState('');
  const [reveal, setReveal] = useState(false);
  const { setError } = form;
  const onLoadFailed = useCallback(() => setError(VAULT_LOAD_FAILED), [setError]);
  const { state, setState, loading } = useVaultConnectionState(onLoadFailed);
  const performConnect = useConnectSubmit({ form, secret, setSecret, setReveal, setState });
  const performDisconnect = useDisconnectSubmit(form, setState);
  const { ask, ...confirmation } = usePendingConfirm();
  const onConnect = useConfirmedAction({
    prompt: replacementPrompt(state, form.draft, secret),
    confirmLabel: VAULT_REPLACE_BUTTON,
    destructive: false,
    onConfirm: performConnect,
    ask,
  });
  const onRequestDisconnect = useConfirmedAction({
    prompt: DISCONNECT_PROMPT,
    confirmLabel: VAULT_DISCONNECT_BUTTON,
    destructive: true,
    onConfirm: performDisconnect,
    ask,
  });
  const edits = useFieldEdits(form, setSecret);
  const onToggleReveal = useCallback(() => setReveal((previous) => !previous), []);

  return {
    state,
    loading,
    form,
    secret,
    reveal,
    onToggleReveal,
    onConnect,
    onRequestDisconnect,
    ...confirmation,
    ...edits,
  };
}

/**
 * What the read found, outside the fold: a line, or the line that admits it
 * does not know. A vault of your own is answered by its card instead, inside
 * the fold that opens for it, so this says nothing for that state.
 *
 * Rendering the empty state over a read that failed tells somebody who has a
 * vault that they have none, which is the worst sentence this screen could say.
 */
const VaultConnectionNotice = ({
  state,
}: {
  state: VaultConnectionState;
}): React.JSX.Element | null => {
  if (state.kind === 'connected') return null;
  if (state.kind === 'managed') {
    return (
      <>
        <Text style={settingsFormStyles.body}>{VAULT_MANAGED_CONNECTED}</Text>
        <ManagedVaultReachability />
        <VaultSortNote message={state.classificationMessage} />
      </>
    );
  }
  if (state.kind === 'deployment') {
    // No card and so no disconnect: the binding is the operator's, and there is
    // no row of this account's own for a disconnect to remove.
    return (
      <>
        <Text style={settingsFormStyles.body} testID="vault-deployment-connected">
          {VAULT_DEPLOYMENT_CONNECTED}
        </Text>
        <VaultSortNote message={state.classificationMessage} />
      </>
    );
  }
  if (state.kind === 'unknown') {
    return (
      <Text style={settingsFormStyles.body} testID="vault-connection-unknown">
        {VAULT_CONNECTION_UNKNOWN}
      </Text>
    );
  }
  return (
    <Text style={styles.empty} testID="vault-none-connected">
      {VAULT_NONE_CONNECTED}
    </Text>
  );
};

interface VaultNavigation {
  navigate?: (_screen: keyof RootStackParamList) => void;
}

const ManagedActivationOffer = ({
  onOpen,
  continuing,
}: {
  onOpen: () => void;
  continuing: boolean;
}): React.JSX.Element => (
  <View style={styles.activationOffer} testID="managed-vault-offer">
    <Text style={styles.formHeading}>
      {continuing ? 'Continue managed storage setup' : 'Let Adepthood set it up'}
    </Text>
    <Text style={settingsFormStyles.body}>
      Ask Adepthood to set up optional storage for you, on Fly's servers. Fly, the people who run
      Adepthood, and the people at Creek (the software behind it) can read what is stored there;
      anything you mark Intimate never goes there. Your journal stays open the whole time it is
      being set up.
    </Text>
    <Button
      label={continuing ? 'Continue setup' : VAULT_ACTIVATION_TITLE}
      onPress={onOpen}
      testID="open-vault-activation"
      accessibilityLabel={
        continuing ? 'Continue managed storage setup' : 'Set up optional managed storage'
      }
    />
  </View>
);

const ManagedActivationUnavailable = ({ unknown }: { unknown: boolean }): React.JSX.Element => (
  <View
    style={styles.activationOffer}
    testID="managed-vault-unavailable"
    accessibilityRole="summary"
  >
    <Text style={styles.formHeading}>
      {unknown
        ? 'Adepthood could not check whether managed storage is on offer'
        : 'Managed storage is opening gradually'}
    </Text>
    <Text style={settingsFormStyles.body}>
      {unknown ? VAULT_MANAGED_UNKNOWN_BODY : VAULT_MANAGED_UNAVAILABLE_BODY}
    </Text>
  </View>
);

function useManagedActivationStatus(): VaultActivation | null | undefined {
  const [activation, setActivation] = useState<VaultActivation | null>();
  useEffect(() => {
    let mounted = true;
    void vaultActivation.status().then(
      (next) => {
        if (mounted) setActivation(next);
      },
      () => {
        if (mounted) setActivation(null);
      },
    );
    return () => {
      mounted = false;
    };
  }, []);
  return activation;
}

const ManagedActivationState = ({
  activation,
  onOpen,
}: {
  activation: VaultActivation | null | undefined;
  onOpen: () => void;
}): React.JSX.Element | null => {
  if (activation === undefined) return null;
  if (activation === null) return <ManagedActivationUnavailable unknown />;
  if (!activation.active && !activation.new_activation_available) {
    return <ManagedActivationUnavailable unknown={false} />;
  }
  return <ManagedActivationOffer continuing={activation.active} onOpen={onOpen} />;
};

/** The vault kinds there is something to see in: any vault this account writes to. */
const HAS_A_VAULT: ReadonlySet<VaultConnectionState['kind']> = new Set([
  'connected',
  'managed',
  'deployment',
]);

/**
 * The door to "Your vault" (#3776): what landed, what Creek did with it, and
 * the vault's shape. Only for an account that has a vault; an unread or absent
 * one has nothing to show there.
 */
const VaultDashboardDoor = ({
  state,
  navigation,
}: {
  state: VaultConnectionState;
  navigation?: VaultNavigation;
}): React.JSX.Element | null =>
  HAS_A_VAULT.has(state.kind) ? (
    <Button
      label={VAULT_DASHBOARD_OPEN_LABEL}
      variant="secondary"
      onPress={() => navigation?.navigate?.('VaultDashboard')}
      testID="vault-open-dashboard"
      style={styles.dashboardDoor}
    />
  ) : null;

/** A vault of your own, and the form that connects or replaces one. */
const VaultBringYourOwn = ({ controller }: { controller: VaultController }) => {
  const { state, form } = controller;
  return (
    <>
      {state.kind === 'connected' ? (
        <ConnectedVaultCard
          address={state.address}
          classificationMessage={state.classificationMessage}
          busy={form.submitting}
          onRequestDisconnect={controller.onRequestDisconnect}
        />
      ) : null}
      <VaultConnectForm
        heading={connectHeading(state)}
        address={form.draft}
        secret={controller.secret}
        reveal={controller.reveal}
        submitting={form.submitting}
        onChangeAddress={controller.onChangeAddress}
        onChangeSecret={controller.onChangeSecret}
        onToggleReveal={controller.onToggleReveal}
        onConnect={controller.onConnect}
      />
    </>
  );
};

/**
 * What the read found, then managed activation, then the Advanced fold with the
 * bring-your-own card and form, then the one feedback line -- outside the fold,
 * so a failed read is said while the fold is closed.
 */
const VaultConnectionSection = ({
  controller,
  navigation,
  managedActivation,
}: {
  controller: VaultController;
  navigation?: VaultNavigation;
  managedActivation: VaultActivation | null | undefined;
}): React.JSX.Element => {
  const { state, form } = controller;
  return (
    <>
      <VaultConnectionNotice state={state} />
      <VaultDashboardDoor state={state} navigation={navigation} />
      {state.kind === 'none' ? (
        <ManagedActivationState
          activation={managedActivation}
          onOpen={() => navigation?.navigate?.('VaultActivation')}
        />
      ) : null}
      <VaultAdvancedFold initiallyOpen={state.kind === 'connected'}>
        <VaultBringYourOwn controller={controller} />
      </VaultAdvancedFold>
      <SettingsFeedbackBanner idPrefix="vault" error={form.error} status={form.status} />
    </>
  );
};

/** The screen's one confirmation, showing whichever question is open. */
const VaultConfirmDialog = ({ controller }: { controller: VaultController }): React.JSX.Element => {
  const { pendingConfirm } = controller;
  return (
    <ConfirmDialog
      visible={pendingConfirm !== null}
      title={pendingConfirm?.prompt.title ?? ''}
      message={pendingConfirm?.prompt.body}
      cancelLabel={VAULT_CANCEL}
      confirmLabel={pendingConfirm?.confirmLabel}
      destructive={pendingConfirm?.destructive}
      testID="vault-confirm-dialog"
      cancelTestID="vault-confirm-cancel"
      confirmTestID="vault-confirm-confirm"
      onCancel={controller.onCancelConfirm}
      onConfirm={controller.onAcceptConfirm}
    />
  );
};

/** Whether the account has a vault whose readers there could be a record of (#3886). */
function hasAVault(state: VaultConnectionState): boolean {
  return state.kind === 'managed' || state.kind === 'deployment' || state.kind === 'connected';
}

const VaultSettingsScreen = ({
  navigation,
}: {
  navigation?: VaultNavigation;
}): React.JSX.Element => {
  const controller = useVaultConnection();
  const managedActivation = useManagedActivationStatus();
  return (
    <ScreenScaffold scroll testID="vault-settings-screen">
      <VaultPromiseDeck />
      {controller.loading ? (
        <View style={styles.loading} testID="vault-loading">
          <ActivityIndicator size="large" />
        </View>
      ) : (
        <>
          <VaultConnectionSection
            controller={controller}
            navigation={navigation}
            managedActivation={managedActivation}
          />
          <ConnectedAgentsSection vault={controller.state} />
          {hasAVault(controller.state) ? (
            <>
              <SupportAccessSection />
              <CorpusReadersList />
            </>
          ) : null}
        </>
      )}
      <VaultConfirmDialog controller={controller} />
    </ScreenScaffold>
  );
};

const styles = StyleSheet.create({
  body: {
    color: ink.primary,
    marginBottom: rhythm.sectionGap,
  },
  caption: {
    color: ink.soft,
    marginBottom: rhythm.blockGap,
  },
  loading: {
    alignItems: 'center',
    paddingVertical: rhythm.sectionGap,
  },
  dashboardDoor: {
    alignSelf: 'flex-start',
    marginBottom: SPACING.xl,
  },
  empty: {
    fontSize: 14,
    color: ink.muted,
    marginBottom: SPACING.xl,
    fontStyle: 'italic',
  },
  card: {
    borderWidth: 1,
    borderColor: surface.hairline,
    borderRadius: BORDER_RADIUS.lg,
    padding: SPACING.lg,
    marginBottom: SPACING.xl,
    backgroundColor: surface.raised,
  },
  activationOffer: {
    backgroundColor: surface.sunken,
    borderWidth: 1,
    borderColor: surface.hairline,
    borderRadius: BORDER_RADIUS.lg,
    padding: SPACING.lg,
    marginBottom: SPACING.xl,
  },
  cardLabel: {
    fontSize: 12,
    color: ink.muted,
    textTransform: 'uppercase',
    letterSpacing: SETTINGS_CARD_LABEL_LETTER_SPACING,
  },
  cardValue: {
    fontSize: 16,
    fontFamily: SETTINGS_MONOSPACE_FONT,
    marginTop: SPACING.sm,
    marginBottom: SPACING.lg,
    color: ink.primary,
  },
  formHeading: {
    fontSize: 18,
    fontWeight: '600',
    marginBottom: SPACING.md,
    color: ink.primary,
  },
  fold: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: surface.hairline,
    marginBottom: SPACING.xl,
  },
  foldHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.sm,
    minHeight: touchTarget.minimum,
    paddingVertical: SPACING.md,
  },
  foldTitle: {
    ...editorialType.heading,
    flex: 1,
    color: ink.primary,
  },
  foldBody: {
    paddingTop: SPACING.sm,
  },
  linkTarget: {
    minHeight: touchTarget.minimum,
    justifyContent: 'center',
    alignSelf: 'flex-start',
    marginBottom: rhythm.blockGap,
  },
  link: {
    ...editorialType.action,
    color: accent.primary,
    textDecorationLine: 'underline',
  },
  input: {
    borderWidth: 1,
    borderColor: surface.hairline,
    borderRadius: BORDER_RADIUS.md,
    padding: SPACING.md,
    fontSize: 16,
    backgroundColor: surface.raised,
    color: ink.primary,
    marginBottom: SPACING.md,
    minHeight: touchTarget.minimum,
  },
  inputRow: { flexDirection: 'row', alignItems: 'stretch' },
  inputInRow: { flex: 1 },
  revealButton: {
    borderWidth: 1,
    borderColor: surface.hairline,
    borderLeftWidth: 0,
    borderTopRightRadius: BORDER_RADIUS.md,
    borderBottomRightRadius: BORDER_RADIUS.md,
    paddingHorizontal: SPACING.md,
    justifyContent: 'center',
    marginBottom: SPACING.md,
    backgroundColor: surface.sunken,
  },
  revealButtonText: { fontSize: 14, color: ink.primary, fontWeight: '600' },
  button: {
    borderRadius: BORDER_RADIUS.md,
    padding: SETTINGS_BUTTON_PADDING,
    alignItems: 'center',
    minHeight: touchTarget.minimum,
  },
  destructiveButton: {
    backgroundColor: colors.destructive.background,
    borderWidth: 1,
    borderColor: colors.destructive.border,
  },
  destructiveButtonText: { color: colors.destructive.text, fontWeight: '600' },
});

export default VaultSettingsScreen;
