import { useEffect, type ComponentProps, type ReactNode } from "react";
import { StyleSheet, View, type ViewStyle } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import { useTheme } from "../theme/ThemeProvider";
import type { Colors } from "../theme/tokens";
import { Icon } from "../ui/Icon";
import type { IconName } from "../ui/iconPaths";
import { Text } from "../ui/Text";

export interface SwipeRowProps {
  /** Changes when the list reuses this view for another conversation. */
  readonly rowKey: string;
  /** What each side does. Without it, the row does not go that way. */
  readonly right: SwipeSide | undefined;
  readonly left: SwipeSide | undefined;
  readonly onSwipe: (side: "left" | "right") => void;
  readonly children: ReactNode;
}

export interface SwipeSide {
  readonly icon: IconName;
  readonly label: string;
  readonly color: keyof Colors;
  /** The row goes with the finger, because it leaves the list. Otherwise it comes back. */
  readonly leaves: boolean;
}

/** How much of the row's width, or how fast, counts as meaning it. */
const DISTANCE = 0.35;
const VELOCITY = 900;
/** By then the list has taken the row away. One that is still here has to be seen. */
const BACK_MS = 600;

/**
 * Drag a row to either side to act on it.
 *
 * The finger is followed on the interface's own thread, so it keeps up while
 * JavaScript is busy. Everything this gesture does is also an accessible
 * action of the row and a button in the selection bar (decision A-M3).
 */
export function SwipeRow({ rowKey, left, right, onSwipe, children }: SwipeRowProps) {
  const { colors } = useTheme();
  const reducedMotion = useReducedMotion();
  const offset = useSharedValue(0);
  const width = useSharedValue(360);

  useEffect(() => {
    offset.set(0);
  }, [rowKey, offset]);

  const goesRight = right !== undefined;
  const goesLeft = left !== undefined;
  const rightLeaves = right?.leaves === true;
  const leftLeaves = left?.leaves === true;
  const gone = (side: "left" | "right"): void => {
    onSwipe(side);
    // It was not taken after all, or somebody undid it at once.
    setTimeout(() => {
      if (Math.abs(offset.get()) === width.get()) offset.set(0);
    }, BACK_MS);
  };

  const pan = usePanGesture({
    enabled: goesLeft || goesRight,
    // Sideways first: a finger going down the list must scroll it.
    activeOffsetX: [-16, 16],
    failOffsetY: [-12, 12],
    onUpdate: (event) => {
      "worklet";
      offset.set(Math.min(goesRight ? width.get() : 0, Math.max(goesLeft ? -width.get() : 0, event.translationX)));
    },
    onDeactivate: (event) => {
      "worklet";
      const far = Math.abs(event.translationX) > width.get() * DISTANCE;
      const fast =
        Math.abs(event.velocityX) > VELOCITY && event.velocityX * event.translationX > 0;
      const toRight = event.translationX > 0;
      const meant = !event.canceled && (far || fast) && (toRight ? goesRight : goesLeft);
      if (meant && (toRight ? rightLeaves : leftLeaves)) {
        offset.set(
          withTiming(toRight ? width.get() : -width.get(), { duration: reducedMotion ? 0 : 160 }, (finished) => {
            if (finished === true) scheduleOnRN(gone, toRight ? "right" : "left");
          }),
        );
        return;
      }
      offset.set(withTiming(0, { duration: reducedMotion ? 0 : 180 }));
      if (meant) scheduleOnRN(onSwipe, toRight ? "right" : "left");
    },
  });

  const moving = useAnimatedStyle(() => {
    const active = offset.get() !== 0;
    return { transform: [{ translateX: offset.get() }], borderRadius: active ? 16 : 0 };
  });
  // Where the finger goes, what is behind comes out from the other end.
  const behindRight = useAnimatedStyle(() => ({ opacity: offset.get() > 0 ? 1 : 0 }));
  const behindLeft = useAnimatedStyle(() => ({ opacity: offset.get() < 0 ? 1 : 0 }));

  return (
    <View
      onLayout={(event) => {
        width.set(event.nativeEvent.layout.width);
      }}
    >
      {right !== undefined && <Behind side={right} style={behindRight} place={styles.left} />}
      {left !== undefined && <Behind side={left} style={behindLeft} place={styles.right} />}
      <GestureDetector gesture={pan}>
        <Animated.View style={[styles.front, { backgroundColor: colors.background }, moving]}>
          {children}
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

function Behind({ side, style, place }: { readonly side: SwipeSide; readonly style: ComponentProps<typeof Animated.View>["style"]; readonly place: ViewStyle }) {
  const { colors } = useTheme();
  return (
    <Animated.View
      style={[StyleSheet.absoluteFill, { backgroundColor: colors[side.color] }, style]}
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden
    >
      <View style={[styles.hint, place]}>
        <Icon name={side.icon} size={26} color="onArchive" />
        <Text weight="semibold" color="onArchive">
          {side.label}
        </Text>
      </View>
    </Animated.View>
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
