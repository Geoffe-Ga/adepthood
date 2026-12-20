/**
 * The navigation section pinned at the top of every screen drawer: one row per
 * enabled primary destination (from ``NAV_DESTINATIONS``), the current screen
 * highlighted, followed by a hairline divider that separates it from the screen's
 * own drawer contents. Each destination appears only while its screen is on (#4017),
 * subscribed live so a flip adds or removes its row without a manual refresh.
 */
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import React from 'react';
import { View } from 'react-native';

import DrawerDivider from './DrawerDivider';
import DrawerItem from './DrawerItem';
import { NAV_ICON_SIZE, NAV_ICON_STROKE } from './navIcon';

import { accent, ink } from '@/design/tokens';
import type { RootTabParamList } from '@/navigation/BottomTabs';
import { visibleDestinations } from '@/navigation/destinations';
import { navigateToTab } from '@/navigation/navigateToTab';
import type { RootStackParamList } from '@/navigation/RootStack';
import { useScreenFlags } from '@/navigation/useScreenFlags';

type RootStackNavigation = NativeStackNavigationProp<RootStackParamList>;

export interface DrawerNavSectionProps {
  /** The screen the drawer belongs to; its row renders selected. */
  currentScreen: keyof RootTabParamList;
  /** Called after a row navigates, so the host can close the drawer. */
  onNavigate: () => void;
}

/**
 * Renders the drawer's primary-navigation rows plus a trailing hairline divider.
 * Only destinations whose screen is on are shown, and the ``currentScreen`` row
 * is marked selected.
 */
export default function DrawerNavSection({
  currentScreen,
  onNavigate,
}: DrawerNavSectionProps): React.JSX.Element {
  const navigation = useNavigation<RootStackNavigation>();
  const visible = visibleDestinations(useScreenFlags());

  return (
    <View>
      {visible.map((destination) => {
        const Icon = destination.icon;
        const isCurrent = destination.name === currentScreen;
        return (
          <DrawerItem
            key={destination.name}
            testID={`drawer-nav-${destination.name}`}
            label={destination.label}
            selected={isCurrent}
            icon={
              <Icon
                color={isCurrent ? accent.primary : ink.muted}
                size={NAV_ICON_SIZE}
                strokeWidth={NAV_ICON_STROKE}
              />
            }
            onPress={() => {
              navigateToTab(navigation, destination.name);
              onNavigate();
            }}
          />
        );
      })}
      <DrawerDivider testID="drawer-nav-divider" />
    </View>
  );
}
