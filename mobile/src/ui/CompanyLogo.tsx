import { derivePalette } from "@muu/core/branding/palette";
import { initialsFor } from "@muu/core/mail/format";
import { StyleSheet, View } from "react-native";
import Svg, { Path } from "react-native-svg";

import type { Account } from "../state/accounts";
import { Text } from "./Text";

/**
 * The logos of the demonstration's two companies. Real ones are images the
 * company's own server hands out, and arrive with real accounts (epic M5).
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
}

/** A company: a rounded square in its colour, with its logo or its initials. */
export function CompanyLogo({ account, size }: CompanyLogoProps) {
  const { primary, onPrimary, glyph } = account.brand;
  const { accent, onAccent } = derivePalette(primary, onPrimary).light;
  return (
    <View
      style={[
        styles.square,
        { width: size, height: size, borderRadius: size * 0.29, backgroundColor: accent },
      ]}
    >
      {glyph === undefined ? (
        <Text
          allowFontScaling={false}
          weight="semibold"
          style={{ color: onAccent, fontSize: size * 0.36, lineHeight: size * 0.5 }}
        >
          {initialsFor(account.name).toLocaleUpperCase()}
        </Text>
      ) : (
        <Glyph name={glyph} size={size * 0.74} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({ square: { alignItems: "center", justifyContent: "center" } });
