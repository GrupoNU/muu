import { apiErrorFromThrown } from "@muu/core/api/errors";
import { finalExtension } from "@muu/core/mail/blockedExtensions";
import { formatBytes } from "@muu/core/mail/format";
import type { EmailBodyPart } from "@muu/core/mail/types";
import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { FileIcon } from "../mail/MailRow";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { Icon } from "../ui/Icon";
import { IconButton } from "../ui/IconButton";
import { Text } from "../ui/Text";
import { download, fileName, isBlocked, isOnlyShared, type PartSource } from "./files";

export interface AttachmentsProps {
  readonly files: readonly EmailBodyPart[];
  /** Undefined where the app cannot keep a file. */
  readonly source: PartSource | undefined;
  readonly onNotice: (text: string) => void;
}

export function Attachments({ files, source, onNotice }: AttachmentsProps) {
  if (files.length === 0) return null;
  return (
    <View style={styles.files}>
      {files.map((file, index) => (
        <AttachmentCard key={file.blobId ?? index} file={file} source={source} onNotice={onNotice} />
      ))}
    </View>
  );
}

/** Nothing is downloaded until somebody asks to open it or to share it. */
function AttachmentCard({ file, source, onNotice }: Omit<AttachmentsProps, "files"> & { readonly file: EmailBodyPart }) {
  const { colors } = useTheme();
  const { t, format, region } = useStrings();
  const [done, setDone] = useState<number>();
  const running = useRef<AbortController>(undefined);
  const name = fileName(file);
  const size = formatBytes(file.size, region);
  const blocked = isBlocked(file);
  const onlyShared = isOnlyShared(file);
  const busy = done !== undefined;

  // Leaving the conversation is not waiting for it any more.
  useEffect(
    () => () => {
      running.current?.abort();
    },
    [],
  );

  const use = async (then: "open" | "share"): Promise<void> => {
    if (blocked) {
      onNotice(format("phone.fileBlocked", finalExtension(name) ?? ""));
      return;
    }
    if (source === undefined) {
      onNotice(t("phone.fileNotHere"));
      return;
    }
    if (onlyShared && then === "open") {
      onNotice(format("phone.fileOnlyShared", name));
      return;
    }
    const cancel = new AbortController();
    running.current = cancel;
    setDone(0);
    let shown = 0;
    try {
      const path = await download(
        file,
        source,
        (bytes) => {
          // Each hundredth, and not each piece: a phone has better things to draw.
          if (bytes - shown < file.size / 100 || cancel.signal.aborted) return;
          shown = bytes;
          setDone(bytes);
        },
        cancel.signal,
      );
      if (!cancel.signal.aborted) await source.files[then](path, file.type);
    } catch (error) {
      if (cancel.signal.aborted) return;
      const { code } = error as { readonly code?: unknown };
      onNotice(
        format(
          apiErrorFromThrown(error).kind === "network" ? "phone.fileOffline" : code === "ERR_ONLY_SHARED" ? "phone.fileOnlyShared" : code === "ERR_NO_APP" ? "phone.fileNoApp" : "phone.fileFailed",
          name,
        ),
      );
    } finally {
      if (running.current === cancel) setDone(undefined);
    }
  };

  const progress = busy ? format("phone.downloading", formatBytes(done, region), size) : size;
  return (
    <View style={[styles.file, { borderColor: colors.outline }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${name}, ${progress}`}
        accessibilityHint={blocked ? undefined : t(busy ? "phone.cancelDownload" : onlyShared ? "phone.shareFileHint" : "phone.openFileHint")}
        accessibilityState={{ busy, disabled: blocked }}
        android_ripple={{ color: colors.line }}
        onPress={() => {
          if (!busy) {
            void use("open");
            return;
          }
          running.current?.abort();
          running.current = undefined;
          setDone(undefined);
        }}
        style={styles.fill}
      >
        <View style={[styles.picture, { backgroundColor: colors.field }]}>
          {blocked || onlyShared ? <Icon name="gpp_maybe" size={40} color="star" /> : <FileIcon type={file.type} size={40} />}
        </View>
        {busy && (
          <View
            style={[styles.bar, { backgroundColor: colors.accent, width: `${Math.min(100, (done / Math.max(1, file.size)) * 100)}%` }]}
          />
        )}
        <View style={styles.caption}>
          <Text size="note" color="strong" lines={1} ellipsizeMode="middle">
            {name}
          </Text>
          <Text size="time" color="muted" lines={1} style={styles.bytes}>
            {progress}
          </Text>
        </View>
      </Pressable>
      {!blocked && !busy && (
        <View style={styles.share}>
          <IconButton icon="share" size={20} label={format("phone.shareFile", name)} onPress={() => void use("share")} />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  files: { flexDirection: "row", flexWrap: "wrap", gap: 12, paddingHorizontal: MARGIN, paddingTop: 18 },
  file: { flexGrow: 1, flexBasis: "45%", maxWidth: 260, borderWidth: 1, borderRadius: 14, overflow: "hidden" },
  picture: { height: 92, alignItems: "center", justifyContent: "center" },
  bar: { height: 3, marginTop: -3 },
  caption: { minHeight: 52, justifyContent: "center", paddingVertical: 8, paddingLeft: 12, paddingRight: 48 },
  bytes: { lineHeight: 16 },
  share: { position: "absolute", right: 0, bottom: 2 },
});
