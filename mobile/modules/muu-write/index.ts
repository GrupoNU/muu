import { requireNativeView, requireOptionalNativeModule, type EventSubscription } from "expo";
import type { ComponentType, Ref } from "react";
import type { ViewProps } from "react-native";

/**
 * What android/ and ios/ next to this file implement. Where there is neither, as in tests,
 * both are undefined, messages are written as plain text, nothing is attached, and
 * what is being written is not kept on the phone (README, "How a message is sent").
 *
 * Paths are inside one private folder of the app, and cannot leave it. The first
 * part of a path is a sign-in, and the text of each one has a key of its own.
 */
export interface MuuWriteModule {
  seal(path: string, text: string): Promise<void>;
  unseal(path: string): Promise<string | null>;
  list(folder: string): Promise<string[]>;
  erase(path: string): Promise<boolean>;
  move(from: string, to: string): Promise<void>;
  size(path: string): Promise<number>;
  /** Bytes, as text with one character for each. */
  search(path: string, texts: readonly string[]): Promise<number[]>;
  read(path: string, at: number, length: number): Promise<string>;
  write(path: string, at: number, bytes: string): Promise<void>;

  /** Each rejects with ERR_NO_APP when the phone has none for it, and is empty when nothing was chosen. */
  pickPhotos(): Promise<PickedFile[]>;
  pickFiles(): Promise<PickedFile[]>;
  /** Into this file of the folder "camera", the only one it can lend. True when there is a picture in it. */
  takePhoto(path: string): Promise<boolean>;
  /** Brings a chosen file here. Rejects with ERR_TOO_LARGE past `most` bytes, and with ERR_NO_ROOM. */
  copyIn(uri: string, path: string, most: number): Promise<number>;
  /** A day and an hour, from this one on. Null when the person goes back on it. */
  pickMoment(start: number): Promise<number | null>;

  upload(
    id: string,
    path: string,
    url: string,
    headers: Readonly<Record<string, string>>,
  ): Promise<{ readonly status: number; readonly headers: Record<string, string>; readonly body: string }>;
  cancelUpload(id: string): void;

  /** What other apps asked to be written and is not a draft yet, as JSON (src/compose/arrivals.ts). */
  arrivals(): string;
  /** Erases one of those, with its files. */
  closeArrival(id: string): void;
  /** Erases all of them, also what was not read from the disk yet, but these. */
  closeArrivals(but: readonly string[]): void;
  /** How many were not taken since the app was opened, because too many wait. */
  arrivalsTurnedAway(): number;
  addListener(event: "onArrivals", listener: () => void): EventSubscription;
  addListener(event: "onUpload", listener: (event: { readonly id: string; readonly bytes: number }) => void): EventSubscription;
}

export interface PickedFile {
  readonly uri: string;
  readonly name: string;
  readonly type: string;
  /** -1 when whoever offers it does not say. */
  readonly size: number;
}

export interface RichEditorRef {
  toggle(style: string, value: string | null): Promise<void>;
  focus(): Promise<void>;
}

type Event<T> = (event: { readonly nativeEvent: T }) => void;

export interface RichEditorProps extends ViewProps {
  readonly ref?: Ref<RichEditorRef>;
  /** Read when `key` changes, and never otherwise. */
  readonly content: { readonly key: string; readonly text: string; readonly spans: readonly object[]; readonly caretAtEnd?: boolean };
  readonly placeholder: string;
  readonly ink: string;
  readonly placeholderInk: string;
  readonly linkInk: string;
  readonly dark: boolean;
  readonly fontSize: number;
  readonly onWrite: Event<{ readonly text: string; readonly spans: readonly object[] }>;
  readonly onStyles: Event<{ readonly styles: readonly string[]; readonly selected: boolean; readonly link: string }>;
  readonly onHeight: Event<{ readonly height: number }>;
  readonly onFocusChange: Event<{ readonly focused: boolean }>;
}

export const nativeWrite = requireOptionalNativeModule<MuuWriteModule>("MuuWrite") ?? undefined;

export const NativeRichEditor: ComponentType<RichEditorProps> | undefined =
  nativeWrite === undefined ? undefined : requireNativeView<RichEditorProps>("MuuWrite");
