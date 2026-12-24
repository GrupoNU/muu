import { useEffect, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import { useTheme } from "../theme/ThemeProvider";
import { Icon } from "../ui/Icon";
import type { IconName } from "../ui/iconPaths";
import { Text } from "../ui/Text";

export interface SwipeRowProps {
  /** Changes when the list reuses this view for another conversation. */
  readonly rowKey: string;
  readonly enabled: boolean;
  readonly icon: IconName;
  readonly label: string;
  readonly onSwipe: () => void;
  readonly children: ReactNode;
}

/** How much of the row's width, or how fast, counts as meaning it. */
const DISTANCE = 0.35;
const VELOCITY = 900;

/**
 * Drag a row to either side to act on it.
 *
 * The finger is followed on the interface's own thread, so it keeps up while
 * JavaScript is busy. Everything this gesture does is also an accessible
 * action of the row and a button in the selection bar (decision A-M3).
 */
export function SwipeRow({ rowKey, enabled, icon, label, onSwipe, children }: SwipeRowProps) {
  const { colors } = useTheme();
  const reducedMotion = useReducedMotion();
  const offset = useSharedValue(0);
  const width = useSharedValue(360);

  useEffect(() => {
    offset.set(0);
  }, [rowKey, offset]);

  const pan = usePanGesture({
    enabled,
    // Sideways first: a finger going down the list must scroll it.
    activeOffsetX: [-16, 16],
    failOffsetY: [-12, 12],
    onUpdate: (event) => {
      "worklet";
      offset.set(event.translationX);
    },
    onDeactivate: (event) => {
      "worklet";
      const far = Math.abs(event.translationX) > width.get() * DISTANCE;
      const fast =
        Math.abs(event.velocityX) > VELOCITY && event.velocityX * event.translationX > 0;
      if (!event.canceled && (far || fast)) {
        const end = Math.sign(event.translationX) * width.get();
        offset.set(
          withTiming(end, { duration: reducedMotion ? 0 : 160 }, (finished) => {
            if (finished === true) scheduleOnRN(onSwipe);
          }),
        );
      } else {
        offset.set(withTiming(0, { duration: reducedMotion ? 0 : 180 }));
      }
    },
  });

  const moving = useAnimatedStyle(() => {
    const active = offset.get() !== 0;
    return { transform: [{ translateX: offset.get() }], borderRadius: active ? 16 : 0 };
  });
  const behind = useAnimatedStyle(() => ({ opacity: offset.get() === 0 ? 0 : 1 }));
  const left = useAnimatedStyle(() => ({ opacity: offset.get() > 0 ? 1 : 0 }));
  const right = useAnimatedStyle(() => ({ opacity: offset.get() < 0 ? 1 : 0 }));

  const hint = (
    <>
      <Icon name={icon} size={26} color="onArchive" />
      <Text weight="semibold" color="onArchive">
        {label}
      </Text>
    </>
  );

  return (
    <View
      onLayout={(event) => {
        width.set(event.nativeEvent.layout.width);
      }}
    >
      <Animated.View
        style={[StyleSheet.absoluteFill, { backgroundColor: colors.archive }, behind]}
        importantForAccessibility="no-hide-descendants"
        accessibilityElementsHidden
      >
        <Animated.View style={[styles.hint, styles.left, left]}>{hint}</Animated.View>
        <Animated.View style={[styles.hint, styles.right, right]}>{hint}</Animated.View>
      </Animated.View>
      <GestureDetector gesture={pan}>
        <Animated.View style={[styles.front, { backgroundColor: colors.background }, moving]}>
          {children}
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

const styles = StyleSheet.create({
  front: { overflow: "hidden" },
  hint: {
    position: "absolute",
    top: 0,
    bottom: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  left: { left: 26 },
  right: { right: 26, flexDirection: "row-reverse" },
});
