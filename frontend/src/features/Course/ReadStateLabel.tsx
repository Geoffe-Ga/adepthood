import { Check } from 'lucide-react-native';
import React from 'react';
import { Text } from 'react-native';

import styles from './Course.styles';

import { IconLabel } from '@/components/IconLabel';

/** What an unread chapter's or resource's button asks for. */
export const MARK_READ_LABEL = 'Mark as Read';
/** The settled button's words; a drawn tick leads them. */
export const READ_LABEL = 'Read';

/**
 * The words on a mark-as-read button: the ask while unread, a tick and "Read"
 * once it is. Shared by the chapter reader and the Start Here resource viewer
 * so the two buttons settle to the same face.
 */
export function ReadStateLabel({ isRead }: { isRead: boolean }): React.JSX.Element {
  if (!isRead) return <Text style={styles.buttonLabelOnAccent}>{MARK_READ_LABEL}</Text>;
  return (
    <IconLabel icon={Check} textStyle={[styles.buttonLabelOnAccent, styles.markReadTextDone]}>
      {READ_LABEL}
    </IconLabel>
  );
}
