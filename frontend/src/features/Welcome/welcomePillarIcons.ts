/**
 * The icon each welcome pillar wears: the one its row wears in the navigation
 * drawer, so the walkthrough introduces a pillar by the mark the reader will
 * later find it under.
 *
 * Kept apart from ``welcomeContent.ts``, which the browser lane imports in
 * plain Node, where an icon library cannot load.
 */
import {
  BookOpen,
  Compass,
  Flower2,
  NotebookPen,
  Sprout,
  type LucideIcon,
} from 'lucide-react-native';

import type { WelcomePillarName } from './welcomeContent';

export const WELCOME_PILLAR_ICONS: Readonly<Record<WelcomePillarName, LucideIcon>> = {
  Habits: Sprout,
  Practice: Flower2,
  Course: BookOpen,
  Journal: NotebookPen,
  Map: Compass,
};
