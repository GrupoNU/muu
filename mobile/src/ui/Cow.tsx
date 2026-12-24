import Svg, { Path } from "react-native-svg";

import { useTheme } from "../theme/ThemeProvider";
import { INK, MUZZLE } from "../theme/tokens";

/*
 * Muu's mark, from docs/assets/brand/ (symbol.svg, lockup-stacked.svg). The
 * patches take the theme's strong text colour, as the brand guide asks; the
 * pink stays on the muzzle.
 */
const PATCHES =
  "M118 33V113A40 40 0 0 1 78 153V113A64 64 0 0 1 8 83A64 64 0 0 1 78 53V33ZM138 33V113A40 40 0 0 0 178 153V113A64 64 0 0 0 248 83A64 64 0 0 0 178 53V33Z";
const SNOUT = "M98 163H158A30 30 0 0 1 158 223H98A30 30 0 0 1 98 163Z";
const NOSTRILS =
  "M94 193A9 9 0 1 0 112 193A9 9 0 1 0 94 193ZM144 193A9 9 0 1 0 162 193A9 9 0 1 0 144 193Z";
const WORD =
  "M0 293.9L0 224L74.56 224A23.3 23.3 0 0 1 97.86 247.3L97.86 293.9L76.89 293.9L76.89 253.71A8.74 8.74 0 0 0 59.42 253.71L59.42 293.9L38.45 293.9L38.45 253.71A8.74 8.74 0 0 0 20.97 253.71L20.97 293.9ZM109.51 224L130.49 224L130.49 264.19A8.74 8.74 0 0 0 147.96 264.19L147.96 224L168.93 224L168.93 293.9L132.82 293.9A23.3 23.3 0 0 1 109.51 270.6ZM180.58 224L201.55 224L201.55 264.19A8.74 8.74 0 0 0 219.03 264.19L219.03 224L240 224L240 293.9L203.88 293.9A23.3 23.3 0 0 1 180.58 270.6Z";

/**
 * The face with its eyes closed: for the empty inbox, and nowhere else. It is
 * the one exception docs/brand.md allows.
 */
export function HappyCow({ width = 180 }: { readonly width?: number }) {
  const { colors } = useTheme();
  return (
    <Svg width={width} height={(width * 190) / 240} viewBox="8 33 240 190">
      <Path d={PATCHES} fill={colors.strong} />
      <Path
        d="M84 101Q98 82 112 101M144 101Q158 82 172 101"
        fill="none"
        stroke={colors.background}
        strokeWidth={8}
        strokeLinecap="round"
      />
      <Path d={SNOUT} fill={MUZZLE} />
      <Path d={NOSTRILS} fill={INK} />
    </Svg>
  );
}

/** The face as it is on the icon, for small places. */
export function Cow({ width }: { readonly width: number }) {
  const { colors } = useTheme();
  return (
    <Svg width={width} height={(width * 190) / 240} viewBox="8 33 240 190">
      <Path d={PATCHES} fill={colors.strong} />
      <Path d={SNOUT} fill={MUZZLE} />
      <Path d={NOSTRILS} fill={INK} />
    </Svg>
  );
}

/** Face above word: the "about" and "add account" screens. */
export function Lockup({ width = 104 }: { readonly width?: number }) {
  const { colors } = useTheme();
  return (
    <Svg width={width} height={(width * 294) / 240} viewBox="0 0 240 294" accessibilityLabel="Muu" accessibilityRole="image">
      <Path d={PATCHES} fill={colors.strong} transform="translate(-8 -33)" />
      <Path d={SNOUT} fill={MUZZLE} transform="translate(-8 -33)" />
      <Path d={NOSTRILS} fill={INK} transform="translate(-8 -33)" />
      <Path d={WORD} fill={colors.strong} />
    </Svg>
  );
}
