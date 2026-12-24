import { StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { useTheme } from "../theme/ThemeProvider";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { Text } from "../ui/Text";

export interface Doubt {
  readonly address: string;
  /** What the text of the link shows, when it shows another place. */
  readonly shown: string | undefined;
  /** Where it goes. */
  readonly real: string;
}

export interface LinkDoubtProps {
  readonly doubt: Doubt | undefined;
  readonly onClose: () => void;
  readonly onOpen: (address: string) => void;
}

/** A link that shows one place and goes to another: it is said, and asked. */
export function LinkDoubt({ doubt, onClose, onOpen }: LinkDoubtProps) {
  const { colors } = useTheme();
  const { t, format } = useStrings();
  if (doubt === undefined) return null;
  const { address, shown, real } = doubt;
  return (
    <Dialog open onClose={onClose} from="bottom">
      <View style={styles.page}>
        <Text accessibilityRole="header" size="bar" weight="bold" color="strong">
          {t("phone.linkElsewhere")}
        </Text>
        <Text>
          {shown === undefined ? format("phone.linkUnknownBody", real) : format("phone.linkElsewhereBody", shown, real)}
        </Text>
        <Text size="note" selectable lines={4} style={{ ...styles.address, backgroundColor: colors.field }}>
          {address}
        </Text>
        <Button label={t("phone.cancel")} onPress={onClose} />
        <Button
          outlined
          label={format("phone.linkOpen", real)}
          onPress={() => {
            onClose();
            onOpen(address);
          }}
        />
      </View>
    </Dialog>
  );
}

const styles = StyleSheet.create({
  page: { padding: 24, gap: 14 },
  address: { padding: 12, borderRadius: 12, overflow: "hidden" },
});
