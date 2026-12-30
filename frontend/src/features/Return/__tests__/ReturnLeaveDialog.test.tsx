/* eslint-env jest */
import { jest, describe, it, expect } from '@jest/globals';
import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';

import ReturnLeaveDialog from '../ReturnLeaveDialog';
import {
  RETURN_LEAVE_BODY,
  RETURN_LEAVE_CANCEL,
  RETURN_LEAVE_CONFIRM,
  RETURN_LEAVE_GUARANTEE,
  RETURN_LEAVE_HEADING,
} from '../returnModeCopy';

function renderDialog(visible = true): {
  onConfirm: jest.Mock;
  onCancel: jest.Mock;
} & ReturnType<typeof render> {
  const onConfirm = jest.fn();
  const onCancel = jest.fn();
  const utils = render(
    <ReturnLeaveDialog
      visible={visible}
      weekLine="Week 2 · Someone who has held you"
      pending={false}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />,
  );
  return { ...utils, onConfirm, onCancel };
}

describe('ReturnLeaveDialog (#3950)', () => {
  it('names where the arc stands, what leaving ends, and what it never touches', () => {
    const { getByText } = renderDialog();
    expect(getByText(RETURN_LEAVE_HEADING)).toBeTruthy();
    expect(getByText('Week 2 · Someone who has held you')).toBeTruthy();
    expect(getByText(RETURN_LEAVE_BODY)).toBeTruthy();
    expect(getByText(RETURN_LEAVE_GUARANTEE)).toBeTruthy();
  });

  it('leaves only on the confirm', () => {
    const { getByTestId, onConfirm, onCancel } = renderDialog();
    fireEvent.press(getByTestId('return-leave-confirm-accept'));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('the cancel and the scrim both close it at no cost', () => {
    const { getByTestId, getByText, onConfirm, onCancel } = renderDialog();
    expect(getByText(RETURN_LEAVE_CANCEL)).toBeTruthy();
    fireEvent.press(getByTestId('return-leave-confirm-cancel'));
    fireEvent.press(getByTestId('return-leave-confirm-scrim'));
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('holds the confirm while a leave is on its way', () => {
    const onConfirm = jest.fn();
    const { getByTestId } = render(
      <ReturnLeaveDialog
        visible
        weekLine={null}
        pending
        onConfirm={onConfirm}
        onCancel={jest.fn()}
      />,
    );
    const confirm = getByTestId('return-leave-confirm-accept');
    expect(confirm.props.accessibilityState).toEqual(expect.objectContaining({ disabled: true }));
    fireEvent.press(confirm);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('renders nothing while closed', () => {
    const { queryByText } = renderDialog(false);
    expect(queryByText(RETURN_LEAVE_CONFIRM)).toBeNull();
  });
});
