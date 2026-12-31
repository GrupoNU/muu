import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { ComponentType } from "react";
import type { ViewProps } from "react-native";

/**
 * What android/ and ios/ next to this file implement. Where there is neither, as in
 * tests, both are undefined, and the app shows messages as text (README, "HTML").
 *
 * Paths are inside one private folder of the app, and cannot leave it.
 */
export interface MuuMailModule {
  write(path: string, bytes: Uint8Array, append: boolean): Promise<void>;
  /** Its size in bytes, or -1 when there is no such file. It counts as just written. */
  use(path: string): Promise<number>;
  move(from: string, to: string): Promise<void>;
  /** Nobody draws it any more. It goes, unless another app has it. */
  release(path: string): Promise<void>;
  /** A file, or a folder with everything in it, whoever has it. True when nothing is left. */
  erase(path: string): Promise<boolean>;
  /** What there is at the top. */
  names(): Promise<string[]>;
  /** Everything not written nor used since then, but what was lent to another app within the hour. */
  clean(olderThanMs: number): Promise<void>;
  /**
   * Lends it to the system's viewer for it. Rejects with ERR_NO_APP when there is none, and
   * with ERR_ONLY_SHARED for what is not opened (openingFiles.ts in @muu/core).
   */
  open(path: string, type: string): Promise<void>;
  share(path: string, type: string): Promise<void>;
}

export interface MailWebViewProps extends ViewProps {
  /** Written by src/reader/html/. */
  readonly document: string;
  /** What the address of every remote image has to start with; empty for none. */
  readonly proxy: string;
  /** By number: an address of the proxy, a path of ours, or empty for "there is none". They can come later. */
  readonly images: Readonly<Record<string, string>>;
  readonly ground: string;
  readonly onHeight: (event: { readonly nativeEvent: { readonly height: number } }) => void;
  readonly onLink: (event: { readonly nativeEvent: { readonly url: string } }) => void;
  /** It shows nothing any more, and will not. "old": the WebView of the phone is. No iPhone this app runs on has such a one. */
  readonly onFail: (event: { readonly nativeEvent: { readonly reason: string } }) => void;
}

export const nativeMail = requireOptionalNativeModule<MuuMailModule>("MuuMail") ?? undefined;

export const MailWebView: ComponentType<MailWebViewProps> | undefined =
  nativeMail === undefined ? undefined : requireNativeView<MailWebViewProps>("MuuMail");
