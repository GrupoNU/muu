import { linkKind } from "@muu/core/mail/html/elementRules";
import type { EmailBodyPart } from "@muu/core/mail/types";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { ActivityIndicator, Linking, StyleSheet, View } from "react-native";

import { MailWebView } from "../../modules/muu-mail";
import { useStrings } from "../i18n/useStrings";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { Text } from "../ui/Text";
import { ImagesBar } from "./cautions";
import type { PartSource } from "./files";
import { mailDocument } from "./html/document";
import { useNear, useNearnessChanged } from "./nearness";
import { QuotedToggle } from "./QuotedToggle";
import { proxyOf, useMailDocument } from "./useMailDocument";

export interface MailHtmlProps {
  /** As the stranger wrote it. */
  readonly html: string;
  readonly attachments: readonly EmailBodyPart[];
  readonly source: PartSource | undefined;
  readonly server: string;
  /**
   * "show": with the message. "ask": when the person says so. "never": in Spam
   * nobody can ask for them.
   */
  readonly images: "show" | "ask" | "never";
  /** In Spam a link goes nowhere. */
  readonly links: boolean;
  readonly onNotice: (text: string) => void;
  readonly onDrawn: (cids: ReadonlySet<string>) => void;
  /** Shown when the design cannot be: the message as text. */
  readonly fallback: (text: string) => ReactNode;
}

/**
 * The design of a message, through the three layers: what the server already
 * cleaned is cleaned again here (html/sanitize.ts), put in a document with its
 * own policy (html/document.ts), and drawn by a WebView that runs nothing and has
 * no network (modules/muu-mail). When any of them says no, there is only text.
 */
export function MailHtml(props: MailHtmlProps) {
  const { html, attachments, source, server, images, links, onNotice, onDrawn, fallback } = props;
  const { colors, scheme } = useTheme();
  const { t } = useStrings();
  const [asked, setAsked] = useState(false);
  const [quoted, setQuoted] = useState(false);
  const [height, setHeight] = useState<number>();
  const [failed, setFailed] = useState(MailWebView === undefined);
  const place = useRef<ComponentRef<typeof View>>(null);
  const near = useNear(place);
  const changed = useNearnessChanged();
  const dark = scheme === "dark";
  const mail = useMailDocument({
    html,
    attachments,
    remoteImages: images === "show" || (images === "ask" && asked),
    dark,
    source,
    server,
    near,
  });
  const ready = mail.status === "ready" ? mail : undefined;

  const page = useMemo(
    () =>
      ready === undefined
        ? ""
        : mailDocument(ready.visible, {
            quoted: quoted ? ready.quoted : "",
            dark,
            colors: { ...colors, link: dark ? colors.image : "#1857b3" },
          }),
    // The document of the same halves is the same document.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ready?.visible, ready?.quoted, quoted, dark, colors],
  );

  const drawn = ready === undefined ? "" : [...ready.drawn].join("\n");
  useEffect(() => {
    onDrawn(new Set(failed || drawn === "" ? [] : drawn.split("\n")));
  }, [drawn, failed, onDrawn]);

  const follow = useCallback(
    (url: string): void => {
      if (!links) {
        onNotice(t("phone.linkInSpam"));
        return;
      }
      // Looked at again: this came out of a WebView with a stranger in it.
      if (linkKind(url) === "none") return;
      Linking.openURL(url).catch(() => {
        onNotice(t("phone.noAppForLink"));
      });
    },
    [links, onNotice, t],
  );

  if (failed || mail.status === "failed") {
    return (
      <View style={styles.text}>
        <Text size="note" color="muted">
          {t("phone.asText")}
        </Text>
        {fallback(ready?.text ?? "")}
      </View>
    );
  }
  return (
    <View>
      {ready !== undefined && ready.blockedImages > 0 && (
        <ImagesBar
          count={ready.blockedImages}
          onShow={
            images === "ask" && !asked
              ? () => {
                  setAsked(true);
                }
              : undefined
          }
        />
      )}
      {ready?.imagesFailed === true && (
        <Text size="note" color="muted" accessibilityLiveRegion="polite" style={styles.note}>
          {t("phone.imagesFailed")}
        </Text>
      )}
      <View ref={place} collapsable={false} onLayout={changed} style={{ height: height ?? WAITING }}>
        {(height === undefined || mail.status === "working") && (
          <ActivityIndicator accessibilityLabel={t("reader.loading")} color={colors.muted} style={styles.waiting} />
        )}
        {ready !== undefined && near && MailWebView !== undefined && (
          <MailWebView
            document={page}
            proxy={proxyOf(server)}
            images={ready.places}
            ground={colors.background}
            onHeight={({ nativeEvent }) => {
              setHeight(nativeEvent.height);
            }}
            onLink={({ nativeEvent }) => {
              follow(nativeEvent.url);
            }}
            onFail={() => {
              setFailed(true);
            }}
            style={StyleSheet.absoluteFill}
          />
        )}
      </View>
      {ready !== undefined && ready.quoted !== "" && (
        <View style={styles.quoted}>
          <QuotedToggle
            open={quoted}
            onPress={() => {
              setQuoted(!quoted);
            }}
          />
        </View>
      )}
    </View>
  );
}

/** Before the document says how tall it is. */
const WAITING = 96;

const styles = StyleSheet.create({
  text: { paddingHorizontal: MARGIN, gap: 12 },
  note: { paddingHorizontal: MARGIN, paddingBottom: 8 },
  waiting: { position: "absolute", top: 24, alignSelf: "center" },
  quoted: { paddingHorizontal: MARGIN, paddingTop: 8 },
});
