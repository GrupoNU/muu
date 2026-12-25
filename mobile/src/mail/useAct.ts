import { useCallback } from "react";
import { Alert } from "react-native";

import { useStrings } from "../i18n/useStrings";
import type { Row } from "../state/rows";
import type { RowAction } from "../state/mailStore";
import { useMailStore } from "./MailProvider";

/**
 * Does something to some conversations, and then `after`. To erase what is in Trash
 * it asks first: that cannot be undone, and everywhere else the same button can.
 */
export function useAct(): (action: RowAction, rows: readonly Row[], after?: () => void) => void {
  const store = useMailStore();
  const { t, format } = useStrings();
  return useCallback(
    (action, rows, after) => {
      const act = (): void => {
        void store.act(action, rows);
        after?.();
      };
      const erased = action === "delete" ? store.erases(rows) : 0;
      if (erased === 0) {
        act();
        return;
      }
      Alert.alert(format("action.confirmDeleteForever", erased), undefined, [
        { text: t("action.cancel"), style: "cancel" },
        { text: t("action.confirm"), style: "destructive", onPress: act },
      ]);
    },
    [store, t, format],
  );
}
