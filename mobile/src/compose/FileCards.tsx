import { finalExtension } from "@muu/core/mail/blockedExtensions";
import { formatBytes } from "@muu/core/mail/format";
import { StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { useOffline, useWriting, useWritten } from "../mail/MailProvider";
import { FileIcon } from "../mail/MailRow";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { Icon } from "../ui/Icon";
import { IconButton } from "../ui/IconButton";
import { Text } from "../ui/Text";
import type { DraftFile, LocalDraft } from "./draft";

/** The files that go with the message. A picture inside the quotation is part of it, and not listed. */
export function FileCards({ draft }: { readonly draft: LocalDraft }) {
  const { t } = useStrings();
  const offline = useOffline();
  const files = draft.files.filter(({ cid, problem }) => cid === undefined || problem !== undefined);
  if (files.length === 0) return null;
  return (
    <View style={styles.files}>
      {files.map((file) => (
        <FileCard key={file.id} draft={draft} file={file} />
      ))}
      {offline && files.some(({ blobId, copy, problem }) => blobId !== undefined && copy === undefined && problem === undefined) && (
        <Text size="note" color="muted">
          {t("phone.write.filesThere")}
        </Text>
      )}
    </View>
  );
}

function FileCard({ draft, file }: { readonly draft: LocalDraft; readonly file: DraftFile }) {
  const { colors } = useTheme();
  const { t, format, region } = useStrings();
  const writing = useWriting();
  const offline = useOffline();
  const sent = useWritten((state) => state.progress[file.id]);
  const size = (bytes: number): string => formatBytes(bytes, region);
  const { each, together } = writing.limits(draft.account);
  const most = size(Math.min(each ?? Infinity, together ?? Infinity));

  const problem = ((): string | undefined => {
    switch (file.problem) {
      case undefined:
        return undefined;
      case "tooLarge":
        return format("phone.write.file.tooLarge", size(file.size), most);
      case "tooMuch":
        return format("phone.write.file.tooMuch", most);
      case "blocked":
        return format("phone.write.file.blocked", finalExtension(file.name) ?? "");
      default:
        return t(`phone.write.file.${file.problem}`);
    }
  })();
  const uploaded = file.blobId !== undefined;
  const line =
    problem ??
    (uploaded ? size(file.size) : offline ? format("phone.write.uploadWaits", size(file.size)) : format("phone.write.uploading", size(sent ?? 0), size(file.size)));
  return (
    <View style={[styles.card, { borderColor: problem === undefined ? colors.outline : colors.danger }]}>
      <View style={styles.row}>
        {file.type.startsWith("video/") ? <Icon name="movie" color="text" /> : <FileIcon type={file.type} size={24} />}
        <View accessible accessibilityLiveRegion={problem === undefined ? "none" : "polite"} style={styles.words}>
          <Text size="message" weight="semibold" color="strong" lines={1} ellipsizeMode="middle">
            {file.name}
          </Text>
          <Text size="note" color={problem === undefined ? "muted" : "text"}>
            {line}
          </Text>
          {file.located === true && problem === undefined && (
            <Text size="note" color="muted">
              {t("phone.write.file.located")}
            </Text>
          )}
        </View>
        <IconButton
          icon="close"
          label={format("compose.removeAttachment", file.name)}
          onPress={() => {
            writing.detach(draft.id, file.id);
          }}
        />
      </View>
      {!uploaded && problem === undefined && sent !== undefined && (
        <View style={[styles.bar, { backgroundColor: colors.accent, width: `${Math.min(100, (sent / Math.max(1, file.size)) * 100)}%` }]} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  files: { paddingHorizontal: MARGIN, paddingTop: 10, gap: 10 },
  card: { borderWidth: 1, borderRadius: 16, overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 64, paddingLeft: 16, paddingRight: 4, paddingVertical: 8 },
  words: { flex: 1, minWidth: 0 },
  bar: { height: 3 },
});
