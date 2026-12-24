import { Pressable, StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN, TOUCH } from "../theme/tokens";
import { Icon } from "../ui/Icon";
import { Text } from "../ui/Text";

export interface CautionProps {
  readonly title: string;
  readonly body: string;
  /** What can be done about it, one next to the other. */
  readonly actions?: readonly { readonly label: string; readonly onPress: () => void }[];
}

/** Something about this message asks for care: it is spam, or nobody knows who sent it. */
export function Caution({ title, body, actions = [] }: CautionProps) {
  const { colors } = useTheme();
  return (
    <View style={[styles.caution, { backgroundColor: colors.caution, borderColor: colors.cautionLine }]}>
      <Icon name="gpp_maybe" color="star" />
      <View style={styles.fill}>
        <Text accessibilityRole="alert" size="message" weight="semibold" color="strong">
          {title}
        </Text>
        <Text size="message">{body}</Text>
        {actions.length > 0 && (
          <View style={styles.actions}>
            {actions.map(({ label, onPress }) => (
              <Pressable key={label} accessibilityRole="button" onPress={onPress} style={styles.action}>
                <Text size="message" weight="semibold" color="strong">
                  {label}
                </Text>
              </Pressable>
            ))}
          </View>
        )}
      </View>
    </View>
  );
}

export interface ImagesBarProps {
  readonly count: number;
  /** Without it, nobody can ask for them here. */
  readonly onShow: (() => void) | undefined;
}

export function ImagesBar({ count, onShow }: ImagesBarProps) {
  const { colors } = useTheme();
  const { t, format } = useStrings();
  return (
    <View style={[styles.images, { backgroundColor: colors.field }]}>
      <Icon name="hide_image" color="muted" />
      <Text size="message" style={styles.fill}>
        {format("phone.imagesWaiting", count)}
      </Text>
      {onShow !== undefined && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("reader.showImages")}
          onPress={onShow}
          style={styles.show}
        >
          <Text size="message" weight="semibold" color="strong">
            {t("phone.showImages")}
          </Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  caution: {
    flexDirection: "row",
    gap: 14,
    marginHorizontal: MARGIN,
    marginBottom: 10,
    paddingTop: 14,
    paddingHorizontal: 18,
    paddingBottom: 14,
    borderWidth: 1,
    borderRadius: 18,
  },
  actions: { flexDirection: "row", flexWrap: "wrap", columnGap: 24, marginBottom: -12 },
  action: { minHeight: TOUCH, justifyContent: "center" },
  images: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    minHeight: 56,
    marginHorizontal: MARGIN,
    marginBottom: 14,
    paddingLeft: 18,
    borderRadius: 18,
  },
  show: { minHeight: TOUCH, justifyContent: "center", paddingHorizontal: 18 },
});
