/**
 * Settings › Account › Workshop account (#4058).
 *
 * Absent unless the server says this deployment accepts Workshop accounts, and
 * while it has not answered: nobody is shown a door that may not be there.
 * Nothing is joined without being asked for, and unlinking asks once.
 */
import { Link2 } from 'lucide-react-native';
import React from 'react';
import { StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { SETTINGS_ROW_TEXT_INSET, SettingsRow } from './shared/SettingsRow';
import { useLinking, useUnlinking, useWorkshopLink, type WorkshopLink } from './useWorkshopLink';
import {
  WORKSHOP_LINK_DESCRIPTION,
  WORKSHOP_LINK_LABEL,
  WORKSHOP_LINKED_DESCRIPTION,
  WORKSHOP_LINKING_DESCRIPTION,
  WORKSHOP_UNLINK_BODY,
  WORKSHOP_UNLINK_CANCEL,
  WORKSHOP_UNLINK_CANCEL_A11Y,
  WORKSHOP_UNLINK_CONFIRM,
  WORKSHOP_UNLINK_CONFIRM_A11Y,
  WORKSHOP_UNLINK_GUARANTEE,
  WORKSHOP_UNLINK_HEADING,
  WORKSHOP_UNLINK_SCRIM_A11Y,
} from './workshopLinkCopy';

import type { WorkshopSignInOffer } from '@/api';
import { colors, rhythm, surface, type as typeRamp } from '@/design/tokens';
import ReturnChoiceDialog, { type ReturnChoiceCopy } from '@/features/Return/ReturnChoiceDialog';

const ROW_TEST_ID = 'settings-row-workshop';

const UNLINK_COPY: ReturnChoiceCopy = {
  heading: WORKSHOP_UNLINK_HEADING,
  body: WORKSHOP_UNLINK_BODY,
  guarantee: WORKSHOP_UNLINK_GUARANTEE,
  confirm: WORKSHOP_UNLINK_CONFIRM,
  confirmA11y: WORKSHOP_UNLINK_CONFIRM_A11Y,
  cancel: WORKSHOP_UNLINK_CANCEL,
  cancelA11y: WORKSHOP_UNLINK_CANCEL_A11Y,
  scrimA11y: WORKSHOP_UNLINK_SCRIM_A11Y,
};

const UnlinkedRow = ({
  link,
  offer,
}: {
  link: WorkshopLink;
  offer: WorkshopSignInOffer;
}): React.JSX.Element => {
  const linking = useLinking(offer, link);
  return (
    <SettingsRow
      icon={Link2}
      label={WORKSHOP_LINK_LABEL}
      description={linking.pending ? WORKSHOP_LINKING_DESCRIPTION : WORKSHOP_LINK_DESCRIPTION}
      onPress={linking.start}
      testID={ROW_TEST_ID}
      ruled={link.error === null}
    />
  );
};

const LinkedRow = ({ link }: { link: WorkshopLink }): React.JSX.Element => {
  const unlinking = useUnlinking(link);
  return (
    <>
      <SettingsRow
        icon={Link2}
        label={WORKSHOP_LINK_LABEL}
        description={WORKSHOP_LINKED_DESCRIPTION}
        onPress={unlinking.ask}
        testID={ROW_TEST_ID}
        ruled={link.error === null}
      />
      <ReturnChoiceDialog
        visible={unlinking.open}
        copy={UNLINK_COPY}
        testID="workshop-unlink-confirm"
        error={unlinking.error}
        pending={unlinking.pending}
        onConfirm={unlinking.confirm}
        onCancel={unlinking.cancel}
      />
    </>
  );
};

/**
 * Why the last link did not go through: under the row's own words, inside its
 * hairline. The live region stays mounted while empty, so its text is announced
 * when it arrives.
 */
const LinkError = ({ error }: { error: string | null }): React.JSX.Element => {
  const t = typeRamp(useWindowDimensions().width);
  return (
    <View style={error === null ? null : styles.error} accessibilityLiveRegion="polite">
      {error === null ? null : (
        <Text style={[t.caption, styles.errorText]} testID="workshop-link-error">
          {error}
        </Text>
      )}
    </View>
  );
};

/** The row for this account, or nothing where there is nothing to do. */
function rowFor(link: WorkshopLink): React.JSX.Element | null {
  const { status } = link;
  if (status === null || !status.available) return null;
  if (status.linked) return <LinkedRow link={link} />;
  return status.sign_in === null ? null : <UnlinkedRow link={link} offer={status.sign_in} />;
}

const WorkshopLinkRow = (): React.JSX.Element | null => {
  const link = useWorkshopLink();
  const row = rowFor(link);
  if (row === null) return null;
  return (
    <>
      {row}
      <LinkError error={link.error} />
    </>
  );
};

const styles = StyleSheet.create({
  error: {
    paddingLeft: SETTINGS_ROW_TEXT_INSET,
    paddingBottom: rhythm.blockGap,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: surface.hairline,
  },
  errorText: {
    color: colors.destructive.text,
  },
});

export default WorkshopLinkRow;
