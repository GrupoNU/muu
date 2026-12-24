import { Text as NativeText, type TextProps as NativeTextProps, type TextStyle } from "react-native";

import { useTheme } from "../theme/ThemeProvider";
import type { Colors } from "../theme/tokens";

/** Sizes and line heights of the approved screens, before the system's scale. */
const SIZES = {
  title: [21, 27],
  headline: [27, 33],
  bar: [20, 26],
  body: [16, 22],
  message: [15.5, 24],
  subject: [14.5, 20],
  small: [14, 20],
  note: [13.5, 19],
  section: [12.5, 18],
  time: [12, 22],
} as const satisfies Record<string, readonly [number, number]>;

const WEIGHTS = { regular: "400", medium: "500", semibold: "600", bold: "700" } as const;

export interface TextProps extends Omit<NativeTextProps, "style"> {
  readonly size?: keyof typeof SIZES;
  readonly weight?: keyof typeof WEIGHTS;
  readonly color?: keyof Colors;
  readonly lines?: number | undefined;
  readonly style?: TextStyle | undefined;
}

/** Text that follows the size chosen in the system's settings. */
export function Text({
  size = "body",
  weight = "regular",
  color = "text",
  lines,
  style,
  ...rest
}: TextProps) {
  const { colors } = useTheme();
  const [fontSize, lineHeight] = SIZES[size];
  return (
    <NativeText
      {...rest}
      {...(lines === undefined ? {} : { numberOfLines: lines })}
      style={[{ fontSize, lineHeight, fontWeight: WEIGHTS[weight], color: colors[color] }, style]}
    />
  );
}
