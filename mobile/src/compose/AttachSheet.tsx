import { formatBytes } from "@muu/core/mail/format";
import { useState } from "react";
import { StyleSheet, View } from "react-native";

import { nativeWrite, type MuuWriteModule, type PickedFile } from "../../modules/muu-write";
import { newName } from "../device/random";
import { useStrings } from "../i18n/useStrings";
import { useDraftFiles, useWriting } from "../mail/MailProvider";
import { fileName } from "../reader/files";
import { useTheme } from "../theme/ThemeProvider";
import { Card, GroupNote } from "../ui/Card";
import { Dialog } from "../ui/Dialog";
import { SettingRow } from "../ui/SettingRow";
import { Text } from "../ui/Text";
import type { LocalDraft } from "./draft";

export interface AttachSheetProps {
  readonly open: boolean;
  readonly draft: LocalDraft;
  readonly onClose: () => void;
  readonly onNotice: (text: string) => void;
}

export function AttachSheet({ open, draft, onClose, onNotice }: AttachSheetProps) {
  const { colors } = useTheme();
  const { t, format, region } = useStrings();
  const attach = useAttach(draft, onNotice);
  const { together } = useWriting().limits(draft.account);
  const choose = (from: "photos" | "camera" | "files"): void => {
    onClose();
    void attach(from);
  };
  return (
    <Dialog open={open} onClose={onClose} from="bottom">
      <View style={[styles.grab, { backgroundColor: colors.outline }]} />
      <Text accessibilityRole="header" size="bar" weight="bold" color="strong" style={styles.title}>
        {t("phone.write.attachTitle")}
      </Text>
      <Card>
        <SettingRow first icon="photo_library" iconColor="text" title={t("phone.write.photos")} onPress={() => { choose("photos"); }} />
        <SettingRow icon="photo_camera" iconColor="text" title={t("phone.write.camera")} onPress={() => { choose("camera"); }} />
        <SettingRow icon="folder" iconColor="text" title={t("phone.write.files")} onPress={() => { choose("files"); }} />
      </Card>
      {together !== undefined && <GroupNote>{format("phone.write.upTo", formatBytes(together, region))}</GroupNote>}
    </Dialog>
  );
}

function useAttach(draft: LocalDraft, onNotice: (text: string) => void): (from: "photos" | "camera" | "files") => Promise<void> {
  const writing = useWriting();
  const folder = useDraftFiles();
  const { t, format } = useStrings();
  const [busy, setBusy] = useState(false);

  const photograph = async (native: MuuWriteModule): Promise<void> => {
    // On a phone with little memory the system closes this app behind the camera.
    // The message is stored first, and says where the picture is going to be.
    const id = newName();
    const path = folder.copyPath(draft, id);
    const name = format("phone.write.photoName", new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-"));
    await writing.expectPhoto(draft.id, { id, path, name });
    const taken = await native.takePhoto(path).catch((error: unknown) => {
      void writing.photoTaken(draft.id, -1);
      throw error;
    });
    await writing.photoTaken(draft.id, taken ? await native.size(path) : -1);
  };

  return async (from) => {
    if (nativeWrite === undefined) {
      onNotice(t("phone.write.noAttach"));
      return;
    }
    if (busy) return;
    setBusy(true);
    const native = nativeWrite;
    try {
      if (from === "camera") {
        await photograph(native);
        return;
      }
      await writing.flush();
      const picked: readonly PickedFile[] = await (from === "photos" ? native.pickPhotos() : native.pickFiles());
      for (const { uri, name, type, size } of picked) {
        // One after another: each one counts against the room the ones before left.
        await writing.attach(draft.id, { name: fileName({ name, type }), type, size }, (path, most) =>
          native.copyIn(uri, path, Math.min(most, Number.MAX_SAFE_INTEGER)),
        );
      }
    } catch (error) {
      onNotice(t((error as { readonly code?: unknown }).code === "ERR_NO_APP" ? "phone.write.noApp" : "phone.write.file.unreadable"));
    } finally {
      setBusy(false);
    }
  };
}

const styles = StyleSheet.create({
  grab: { width: 36, height: 4, borderRadius: 2, alignSelf: "center", marginTop: 10, marginBottom: 14 },
  title: { paddingHorizontal: 36, paddingBottom: 14 },
});
