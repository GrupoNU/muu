import * as Linking from "expo-linking";
import { useRouter } from "expo-router";
import { useState } from "react";
import { Platform, StyleSheet, View } from "react-native";

import { APP_COMMIT, APP_SOURCE, APP_VERSION } from "../../build/appInfo";
import { useStrings } from "../../i18n/useStrings";
import { useTheme } from "../../theme/ThemeProvider";
import { MARGIN } from "../../theme/tokens";
import { Lockup } from "../../ui/Cow";
import { Icon } from "../../ui/Icon";
import { Screen } from "../../ui/Screen";
import { SettingRow } from "../../ui/SettingRow";
import { Text } from "../../ui/Text";

/**
 * Whose code this is and where to read it. The link goes to the exact commit
 * the app was built from: the AGPL's source offer is for this version, not for
 * whatever the repository says today.
 */
export default function AboutScreen() {
  const { colors } = useTheme();
  const { t, format } = useStrings();
  const router = useRouter();
  const [privacy, setPrivacy] = useState(false);
  const outside = <Icon name="open_in_new" size={22} color="muted" />;
  const arrow = <Icon name="chevron_right" size={20} color="muted" />;

  return (
    <Screen title={t("phone.about")}>
      <View style={styles.mark}>
        <Lockup />
        <Text size="message" color="muted" selectable>
          {format("phone.version", APP_VERSION)}
        </Text>
        <Text size="section" color="muted" selectable>
          {format("legal.sourceCommit", APP_COMMIT.slice(0, 7))}
        </Text>
      </View>
      <View style={[styles.card, { borderColor: colors.outline }]}>
        <SettingRow
          first
          icon="code"
          title={t("legal.sourceCode")}
          body={t("phone.about.sourceBody")}
          end={outside}
          role="link"
          hint={t("phone.opensBrowser")}
          onPress={() => void Linking.openURL(APP_SOURCE)}
        />
        <SettingRow
          icon="license"
          title={t("phone.about.license")}
          body={t("phone.about.licenseBody")}
          end={outside}
          role="link"
          hint={t("phone.opensBrowser")}
          onPress={() => void Linking.openURL("https://www.gnu.org/licenses/agpl-3.0.html")}
        />
        <SettingRow
          icon="inventory_2"
          title={t("phone.about.thirdParty")}
          body={t("phone.about.thirdPartyBody")}
          end={arrow}
          onPress={() => {
            router.push("/settings/licenses");
          }}
        />
        <SettingRow
          icon="shield_person"
          title={t("legal.privacy")}
          body={privacy ? format("phone.about.privacyText", Platform.OS === "ios" ? "Apple" : "Google") : t("phone.about.privacyBody")}
          end={<Icon name="keyboard_arrow_down" size={20} color="muted" />}
          onPress={() => {
            setPrivacy(!privacy);
          }}
        />
      </View>
      <View style={styles.maker}>
        <Text size="small" color="muted">
          NU Desarrollos Conscientes
        </Text>
        <Text size="small" color="muted">
          {t("legal.madeIn")}
        </Text>
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  mark: { alignItems: "center", paddingTop: 26, paddingBottom: 34, gap: 4 },
  card: { borderWidth: 1, borderRadius: 22, marginHorizontal: MARGIN, overflow: "hidden" },
  maker: { flexGrow: 1, justifyContent: "flex-end", alignItems: "center", paddingTop: 40 },
});
