import { memo } from "react";
import Svg, { Path } from "react-native-svg";

import { useTheme } from "../theme/ThemeProvider";
import type { Colors } from "../theme/tokens";
import { ICON_PATHS, ICON_VIEW_BOX, type IconName } from "./iconPaths";

export interface IconProps {
  readonly name: IconName;
  readonly size?: number;
  readonly color?: keyof Colors;
}

/** Decoration: whatever it means is said by the element around it. */
export const Icon = memo(function Icon({ name, size = 24, color = "text" }: IconProps) {
  const { colors } = useTheme();
  return (
    <Svg width={size} height={size} viewBox={ICON_VIEW_BOX}>
      <Path d={ICON_PATHS[name]} fill={colors[color]} />
    </Svg>
  );
});
