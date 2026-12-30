/**
 * Loads React Native's components while the test file itself is loading.
 *
 * `react-native` exports each component through a getter, so nothing behind
 * `Text` or `Modal` is loaded until something reads it. In a screen suite the
 * first reader is the first test's render, and with an empty Jest cache that
 * read also compiles some 200 files: about five seconds of work inside that
 * one test's own five-second limit (#4084). CI always starts with an empty
 * cache, and nothing times how long a file takes to load, so the work belongs
 * here:
 *
 *     import '@/testing/loadReactNative';
 *
 * Import it from the suite, never from `jest.setup.js`. Setup runs before a
 * suite's `jest.mock` calls, so a mock of a React Native module would come too
 * late to take effect.
 */
import {
  ActivityIndicator,
  Animated,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Modal,
  Pressable,
  ScrollView,
  SectionList,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';

/** Listed so that each getter is read: an import alone reads none of them. */
export const LOADED_COMPONENTS = [
  ActivityIndicator,
  Animated.View,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Modal,
  Pressable,
  ScrollView,
  SectionList,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
];
