/**
 * Settings › Session › Sign out everywhere: the way to end a session on a device
 * that is lost, borrowed or somebody else's. The row only asks; the confirm says
 * that this device is included.
 */
import { MonitorSmartphone } from 'lucide-react-native';
import React from 'react';

import { SettingsRow } from './shared/SettingsRow';
import {
  SIGN_OUT_EVERYWHERE_BODY,
  SIGN_OUT_EVERYWHERE_CANCEL,
  SIGN_OUT_EVERYWHERE_CANCEL_A11Y,
  SIGN_OUT_EVERYWHERE_CONFIRM,
  SIGN_OUT_EVERYWHERE_CONFIRM_A11Y,
  SIGN_OUT_EVERYWHERE_DESCRIPTION,
  SIGN_OUT_EVERYWHERE_GUARANTEE,
  SIGN_OUT_EVERYWHERE_HEADING,
  SIGN_OUT_EVERYWHERE_LABEL,
  SIGN_OUT_EVERYWHERE_SCRIM_A11Y,
} from './signOutEverywhereCopy';
import { useSignOutEverywhere } from './useSignOutEverywhere';

import ReturnChoiceDialog, { type ReturnChoiceCopy } from '@/features/Return/ReturnChoiceDialog';

const COPY: ReturnChoiceCopy = {
  heading: SIGN_OUT_EVERYWHERE_HEADING,
  body: SIGN_OUT_EVERYWHERE_BODY,
  guarantee: SIGN_OUT_EVERYWHERE_GUARANTEE,
  confirm: SIGN_OUT_EVERYWHERE_CONFIRM,
  confirmA11y: SIGN_OUT_EVERYWHERE_CONFIRM_A11Y,
  cancel: SIGN_OUT_EVERYWHERE_CANCEL,
  cancelA11y: SIGN_OUT_EVERYWHERE_CANCEL_A11Y,
  scrimA11y: SIGN_OUT_EVERYWHERE_SCRIM_A11Y,
};

const SignOutEverywhereRow = (): React.JSX.Element => {
  const signOut = useSignOutEverywhere();
  return (
    <>
      <SettingsRow
        icon={MonitorSmartphone}
        label={SIGN_OUT_EVERYWHERE_LABEL}
        description={SIGN_OUT_EVERYWHERE_DESCRIPTION}
        onPress={signOut.ask}
        testID="settings-row-sign-out-everywhere"
        destructive
      />
      <ReturnChoiceDialog
        visible={signOut.open}
        copy={COPY}
        testID="sign-out-everywhere-confirm"
        error={signOut.error}
        pending={signOut.pending}
        onConfirm={() => void signOut.confirm()}
        onCancel={signOut.cancel}
      />
    </>
  );
};

export default SignOutEverywhereRow;
