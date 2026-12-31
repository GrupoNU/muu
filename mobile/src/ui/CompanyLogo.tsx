import { AVATAR_CIRCLE } from "@muu/core/branding/branding";
import { derivePalette } from "@muu/core/branding/palette";
import { initialsFor } from "@muu/core/mail/format";
import { contrastRatio } from "@muu/core/mail/labelPalette";
import { useState } from "react";
import { Image, StyleSheet, View } from "react-native";
import Svg, { Path } from "react-native-svg";

import type { Account } from "../state/accounts";
import { useTheme } from "../theme/ThemeProvider";
import { Icon } from "./Icon";
import type { IconName } from "./iconPaths";
import { Text } from "./Text";

/**
 * The logos of the demonstration's two companies. Real ones are images the
 * company's own server hands out.
 */
function Glyph({ name, size }: { readonly name: string; readonly size: number }) {
  const line = { stroke: "#ffffff", strokeLinecap: "round" } as const;
  switch (name) {
    case "sunrise":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M5 15.5a7 7 0 0 1 14 0z" fill="#ffffff" />
          <Path d="M4 18.2h16M12 3.4v2.4M4.9 6.5l1.6 1.6M19.1 6.5l-1.6 1.6" {...line} strokeWidth={1.7} />
        </Svg>
      );
    case "waves":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path
            d="M3.5 9.2c2.1-2 4.2-2 6.3 0s4.3 2 6.4 0 2.8-1.5 4.3-1M3.5 14.8c2.1-2 4.2-2 6.3 0s4.3 2 6.4 0 2.8-1.5 4.3-1"
            {...line}
            fill="none"
            strokeWidth={2.3}
          />
        </Svg>
      );
    default:
      return null;
  }
}

export interface CompanyLogoProps {
  readonly account: Pick<Account, "name" | "brand">;
  readonly size: number;
  /** What happens to this account, on a corner of its logo. */
  readonly badge?: IconName;
}

/** A ground this near to what is behind it does not show where the circle ends. */
const TOO_NEAR = 1.3;

/**
 * A company: a circle, like any person, with its logo or its initials. The picture is
 * made for it on the server: its inner circle is all that is shown, and nothing of the
 * logo is outside of that.
 */
export function CompanyLogo({ account, size, badge }: CompanyLogoProps) {
  const { colors } = useTheme();
  const { primary, onPrimary, glyph, picture, plate } = account.brand;
  // Until it arrives, and if it never does, the initials are what is seen.
  const [arrived, setArrived] = useState<string>();
  const { accent, onAccent } = derivePalette(primary, onPrimary).light;
  const shown = picture !== undefined && arrived === picture;
  const ground = shown ? (plate ?? "#ffffff") : accent;
  const isLost = [colors.background, colors.raised, colors.field].some((behind) => contrastRatio(ground, behind) < TOO_NEAR);
  const circle = { width: size, height: size, borderRadius: size / 2 };
  // One from an older server is shown whole: it does not say what may be left out.
  const side = plate === undefined ? size : size / AVATAR_CIRCLE;
  const drawing = (
    // Once the picture is there nothing is painted behind it: it would show as a line
    // around the circle.
    <View testID="company-logo" style={[styles.circle, circle, !shown && { backgroundColor: accent }]}>
      {shown ? null : glyph === undefined ? (
        <Text
          allowFontScaling={false}
          weight="semibold"
          style={{ color: onAccent, fontSize: size * 0.36, lineHeight: size * 0.5 }}
        >
          {initialsFor(account.name).toLocaleUpperCase()}
        </Text>
      ) : (
        <Glyph name={glyph} size={size * 0.66} />
      )}
      {picture !== undefined && (
        <Image
          testID="company-picture"
          source={{ uri: picture }}
          accessible={false}
          onLoad={() => {
            setArrived(picture);
          }}
          style={[styles.picture, { width: side, height: side, left: (size - side) / 2, top: (size - side) / 2 }, !shown && styles.unseen]}
        />
      )}
      {isLost && <View testID="company-edge" style={[StyleSheet.absoluteFill, { borderRadius: size / 2, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.outline }]} />}
    </View>
  );
  if (badge === undefined) return drawing;
  return (
    <View style={{ width: size + 8, height: size + 8 }}>
      {drawing}
      <View style={[styles.badge, { backgroundColor: colors.strong, borderColor: colors.background }]}>
        <Icon name={badge} size={17} color="background" />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  circle: { alignItems: "center", justifyContent: "center", overflow: "hidden" },
  picture: { position: "absolute" },
  unseen: { opacity: 0 },
  badge: {
    position: "absolute",
    right: 0,
    bottom: 0,
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
});
