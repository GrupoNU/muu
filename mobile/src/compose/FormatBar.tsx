import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN, TOUCH } from "../theme/tokens";
import { Button } from "../ui/Button";
import { Card, GroupTitle } from "../ui/Card";
import { Dialog } from "../ui/Dialog";
import { Icon } from "../ui/Icon";
import type { IconName } from "../ui/iconPaths";
import { SettingRow } from "../ui/SettingRow";
import { Text } from "../ui/Text";
import type { BodyEditorRef, EditorState } from "./BodyEditor";
import { linkAddress, TEXT_COLORS } from "./richText";

export interface FormatBarProps {
  readonly onToggle: BodyEditorRef["toggle"];
  readonly state: EditorState;
  readonly bottom: number;
}

const TOGGLES = [
  ["bold", "format_bold", "compose.bold"],
  ["italic", "format_italic", "compose.italic"],
  ["underline", "format_underlined", "compose.underline"],
  ["bullet", "format_list_bulleted", "compose.bulletList"],
] as const;

/** The styles of the message, over the keyboard. */
export function FormatBar({ onToggle, state, bottom }: FormatBarProps) {
  const { colors } = useTheme();
  const { t, format } = useStrings();
  const [asking, setAsking] = useState<"link" | "color">();
  const [address, setAddress] = useState("");
  const link = linkAddress(address);
  const close = (): void => {
    setAsking(undefined);
  };
  const give = (style: "link" | "color", value: string | null): void => {
    close();
    onToggle(style, value);
  };
  return (
    <View style={[styles.bar, { borderTopColor: colors.line, paddingBottom: bottom }]}>
      <ScrollView horizontal keyboardShouldPersistTaps="always" showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tools}>
        {TOGGLES.map(([style, icon, label]) => (
          <Tool key={style} icon={icon} label={t(label)} on={state.styles.includes(style)} onPress={() => { onToggle(style); }} />
        ))}
        <Tool
          icon="link"
          label={t("compose.link")}
          on={state.link !== ""}
          onPress={() => {
            setAddress(state.link);
            setAsking("link");
          }}
        />
        <Tool icon="format_color_text" label={t("phone.write.color")} on={state.styles.includes("color")} onPress={() => { setAsking("color"); }} />
      </ScrollView>
      <Dialog open={asking === "color"} onClose={close} from="bottom">
        <GroupTitle>{t("phone.write.color")}</GroupTitle>
        <Card>
          <SettingRow first icon="format_color_text" iconColor="strong" title={t("phone.write.colorAuto")} onPress={() => { give("color", null); }} />
          {TEXT_COLORS.map((color, index) => (
            <Pressable
              key={color}
              accessibilityRole="button"
              accessibilityLabel={format("phone.write.colors", index)}
              onPress={() => { give("color", color); }}
              style={styles.color}
            >
              <View style={[styles.dot, { backgroundColor: color, borderColor: colors.outline }]} />
              <Text color="strong">{format("phone.write.colors", index)}</Text>
            </Pressable>
          ))}
        </Card>
      </Dialog>
      <Dialog open={asking === "link"} onClose={close} from="top">
        <View style={styles.ask}>
          <Text accessibilityRole="header" size="bar" weight="semibold" color="strong">
            {t("compose.linkTitle")}
          </Text>
          <TextInput
            autoFocus
            accessibilityLabel={t("compose.linkPrompt")}
            placeholder={t("compose.linkPlaceholder")}
            placeholderTextColor={colors.muted}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            value={address}
            onChangeText={setAddress}
            style={[styles.address, { color: colors.strong, borderColor: colors.outline }]}
          />
          {address.trim() !== "" && link === undefined && (
            <Text size="note" color="danger">
              {t("compose.linkInvalid")}
            </Text>
          )}
          <Button label={t("compose.linkTitle")} disabled={link === undefined} onPress={() => { give("link", link ?? null); }} />
          {state.link !== "" && state.selected && (
            <Button outlined label={t("phone.write.removeLink")} onPress={() => { give("link", null); }} />
          )}
        </View>
      </Dialog>
    </View>
  );
}

function Tool({ icon, label, on, onPress }: { readonly icon: IconName; readonly label: string; readonly on: boolean; readonly onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="togglebutton"
      accessibilityLabel={label}
      accessibilityState={{ checked: on }}
      android_ripple={{ color: colors.outline, borderless: true, radius: 22 }}
      onPress={onPress}
      style={[styles.tool, on && { backgroundColor: colors.pill }]}
    >
      <Icon name={icon} color={on ? "strong" : "text"} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  bar: { borderTopWidth: 1 },
  tools: { flexGrow: 1, justifyContent: "space-around", paddingHorizontal: 8, paddingVertical: 2 },
  tool: { width: TOUCH, height: TOUCH, borderRadius: 14, alignItems: "center", justifyContent: "center" },
  color: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 52, paddingHorizontal: 18 },
  dot: { width: 24, height: 24, borderRadius: 12, borderWidth: 1 },
  ask: { padding: 20, gap: 14 },
  address: { minHeight: 52, borderWidth: 1, borderRadius: 14, paddingHorizontal: MARGIN, fontSize: 16 },
});
