import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { HappyCow } from "../ui/Cow";
import { Icon } from "../ui/Icon";
import type { IconName } from "../ui/iconPaths";
import { Text } from "../ui/Text";
import { useDemo } from "./MailProvider";

export interface BannerProps {
  readonly icon: IconName;
  readonly title: string;
  readonly body?: string;
  readonly onPress?: () => void;
}

/** Something true about the whole screen, said once, above the content. */
export function Banner({ icon, title, body, onPress }: BannerProps) {
  const { colors } = useTheme();
  const content = (
    <>
      <Icon name={icon} color="strong" />
      <View style={styles.fill}>
        <Text size="subject" weight="semibold" color="strong">
          {title}
        </Text>
        {body !== undefined && <Text size="subject">{body}</Text>}
      </View>
    </>
  );
  const style = [styles.banner, { backgroundColor: colors.field }];
  return onPress === undefined ? (
    <View accessible accessibilityRole="alert" style={style}>
      {content}
    </View>
  ) : (
    <Pressable accessibilityRole="button" onPress={onPress} style={style}>
      {content}
    </Pressable>
  );
}

export function OfflineBanner() {
  const { t } = useStrings();
  const demo = useDemo();
  // Until there is a copy on the phone (epic M6), what is on screen is all there is.
  return (
    <Banner icon="cloud_off" title={t("phone.offline")} body={t(demo.on ? "phone.offlineBody" : "phone.offlineLive")} />
  );
}

/** The mail on screen is good, and may not be the latest. */
export function NotUpdatedBanner() {
  const { t } = useStrings();
  return <Banner icon="refresh" title={t("phone.notUpdated")} body={t("phone.notUpdatedBody")} />;
}

/** Where Compose, or the reply buttons, would be. */
export function ReadOnlyBanner({ bottom }: { readonly bottom: number }) {
  const { t } = useStrings();
  return (
    <View style={{ paddingBottom: bottom }}>
      <Banner icon="menu_book" title={t("phone.readOnly")} body={t("phone.readOnlyBody")} />
    </View>
  );
}

/** Fills the list's place when there is nothing to list. */
export function Empty({
  title,
  body,
  children,
}: {
  readonly title: string;
  readonly body?: string | undefined;
  readonly children?: ReactNode;
}) {
  return (
    <View style={styles.empty}>
      {children}
      <Text accessibilityRole="header" size="title" weight="bold" color="strong" style={styles.emptyTitle}>
        {title}
      </Text>
      {body !== undefined && (
        <Text color="muted" style={styles.emptyBody}>
          {body}
        </Text>
      )}
    </View>
  );
}

/** Nothing left in the inbox: the only place the cow is happy. */
export function InboxZero() {
  const { t } = useStrings();
  return (
    <Empty title={t("phone.allDone")} body={t("phone.allDoneBody")}>
      <HappyCow />
    </Empty>
  );
}

const styles = StyleSheet.create({
  banner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    marginHorizontal: MARGIN,
    marginTop: 8,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: 16,
  },
  fill: { flex: 1 },
  empty: { alignItems: "center", paddingHorizontal: 40, paddingBottom: 120 },
  emptyTitle: { marginTop: 28, fontSize: 24, lineHeight: 30, textAlign: "center" },
  emptyBody: { marginTop: 6, textAlign: "center" },
});
