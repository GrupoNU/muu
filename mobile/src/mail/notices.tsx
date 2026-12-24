import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { HappyCow } from "../ui/Cow";
import { Icon } from "../ui/Icon";
import type { IconName } from "../ui/iconPaths";
import { Text } from "../ui/Text";

export interface BannerProps {
  readonly icon: IconName;
  readonly title: string;
  readonly body: string;
}

/** Something true about the whole screen, said once, above the content. */
export function Banner({ icon, title, body }: BannerProps) {
  const { colors } = useTheme();
  return (
    <View accessible accessibilityRole="alert" style={[styles.banner, { backgroundColor: colors.field }]}>
      <Icon name={icon} color="strong" />
      <View style={styles.fill}>
        <Text size="subject" weight="semibold" color="strong">
          {title}
        </Text>
        <Text size="subject">{body}</Text>
      </View>
    </View>
  );
}

export function OfflineBanner() {
  const { t } = useStrings();
  return <Banner icon="cloud_off" title={t("phone.offline")} body={t("phone.offlineBody")} />;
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
