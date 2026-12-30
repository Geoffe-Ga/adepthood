/**
 * ``ReturnLeaveDialog`` — the one beat before a running Return is left (#3950).
 *
 * The Settings "Return mode" switch turning off is a leave (owner decision,
 * sheet 2026-12-03-return-mode), and leaving closes the arc's weeks so far, so
 * it waits behind this confirm. It names where the arc stands, what leaving
 * ends, and what it never touches; the cancel and the scrim both keep the
 * Return going at no cost. Presentational: the caller owns the lifecycle.
 */
import React from 'react';

import ReturnChoiceDialog from './ReturnChoiceDialog';
import type { ReturnChoiceCopy } from './ReturnChoiceDialog';
import {
  RETURN_LEAVE_BODY,
  RETURN_LEAVE_CANCEL,
  RETURN_LEAVE_CANCEL_A11Y,
  RETURN_LEAVE_CONFIRM,
  RETURN_LEAVE_CONFIRM_A11Y,
  RETURN_LEAVE_GUARANTEE,
  RETURN_LEAVE_HEADING,
  RETURN_LEAVE_SCRIM_A11Y,
} from './returnModeCopy';

const LEAVE_COPY: ReturnChoiceCopy = {
  heading: RETURN_LEAVE_HEADING,
  body: RETURN_LEAVE_BODY,
  guarantee: RETURN_LEAVE_GUARANTEE,
  confirm: RETURN_LEAVE_CONFIRM,
  confirmA11y: RETURN_LEAVE_CONFIRM_A11Y,
  cancel: RETURN_LEAVE_CANCEL,
  cancelA11y: RETURN_LEAVE_CANCEL_A11Y,
  scrimA11y: RETURN_LEAVE_SCRIM_A11Y,
};

export interface ReturnLeaveDialogProps {
  visible: boolean;
  /** Where the running arc stands, e.g. "Week 2 · Someone who has held you". */
  weekLine: string | null;
  /** A leave is on its way: the confirm holds so a second press sends nothing. */
  pending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

function ReturnLeaveDialog({
  visible,
  weekLine,
  pending,
  onConfirm,
  onCancel,
}: ReturnLeaveDialogProps): React.JSX.Element {
  return (
    <ReturnChoiceDialog
      visible={visible}
      copy={LEAVE_COPY}
      testID="return-leave-confirm"
      place={weekLine}
      pending={pending}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}

export default ReturnLeaveDialog;
