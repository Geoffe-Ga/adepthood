/**
 * ``ReturnRelaunchDialog`` — the one beat before a finished Return begins the
 * course again at Beige (#3952).
 *
 * Beginning again moves the stage, so it waits behind this confirm (owner
 * decision, sheet 2026-12-03-return-mode: on completion, by accept). It says
 * the relaunch stays in this cycle and starts today, and what it never touches.
 * "Not yet" and the scrim both keep the finished Return as it is.
 * Presentational: the caller owns the call, its pending hold and its error.
 */
import React from 'react';

import ReturnChoiceDialog from './ReturnChoiceDialog';
import type { ReturnChoiceCopy } from './ReturnChoiceDialog';
import {
  RETURN_RELAUNCH_BODY,
  RETURN_RELAUNCH_CANCEL,
  RETURN_RELAUNCH_CANCEL_A11Y,
  RETURN_RELAUNCH_CONFIRM,
  RETURN_RELAUNCH_CONFIRM_A11Y,
  RETURN_RELAUNCH_GUARANTEE,
  RETURN_RELAUNCH_HEADING,
  RETURN_RELAUNCH_SCRIM_A11Y,
} from './returnCopy';

const RELAUNCH_COPY: ReturnChoiceCopy = {
  heading: RETURN_RELAUNCH_HEADING,
  body: RETURN_RELAUNCH_BODY,
  guarantee: RETURN_RELAUNCH_GUARANTEE,
  confirm: RETURN_RELAUNCH_CONFIRM,
  confirmA11y: RETURN_RELAUNCH_CONFIRM_A11Y,
  cancel: RETURN_RELAUNCH_CANCEL,
  cancelA11y: RETURN_RELAUNCH_CANCEL_A11Y,
  scrimA11y: RETURN_RELAUNCH_SCRIM_A11Y,
};

export interface ReturnRelaunchDialogProps {
  visible: boolean;
  /** The relaunch is on its way: the confirm holds so a second press sends nothing. */
  pending: boolean;
  /** The last attempt's failure, or null. */
  error: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}

function ReturnRelaunchDialog({
  visible,
  pending,
  error,
  onConfirm,
  onCancel,
}: ReturnRelaunchDialogProps): React.JSX.Element {
  return (
    <ReturnChoiceDialog
      visible={visible}
      copy={RELAUNCH_COPY}
      testID="return-relaunch-confirm"
      error={error}
      pending={pending}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}

export default ReturnRelaunchDialog;
