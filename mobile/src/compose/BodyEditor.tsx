import { useEffect, useImperativeHandle, useRef, useState, type ComponentRef, type Ref } from "react";
import { StyleSheet, TextInput } from "react-native";

import { NativeRichEditor, type RichEditorRef } from "../../modules/muu-write";
import { useTheme } from "../theme/ThemeProvider";
import { plain, readRichText, type RichText, type Style } from "./richText";

export interface EditorState {
  readonly styles: readonly string[];
  /** Something is selected, and styles go on it. */
  readonly selected: boolean;
  /** The address of the link the caret is in. */
  readonly link: string;
}

export interface BodyEditorRef {
  readonly toggle: (style: Style | "bullet", value?: string | null) => void;
  readonly focus: () => void;
}

export interface BodyEditorProps {
  readonly ref: Ref<BodyEditorRef>;
  readonly placeholder: string;
  /** What it starts with. From then on, what is on the field is what counts. */
  readonly initial: RichText;
  /** Only when the screen opens. */
  readonly autoFocus: boolean;
  readonly onChange: (rich: RichText) => void;
  readonly onState: (state: EditorState) => void;
  readonly onFocus: () => void;
}

const LEAST = 160;
export const canStyle = NativeRichEditor !== undefined;

/** Where the message is written. On a phone without the native field, as plain text. */
export function BodyEditor({ ref, placeholder, initial, autoFocus, onChange, onState, onFocus }: BodyEditorProps) {
  const { colors, scheme } = useTheme();
  const [content] = useState(() => ({ key: "start", ...initial }));
  const [height, setHeight] = useState(LEAST);
  const native = useRef<RichEditorRef>(null);
  const field = useRef<ComponentRef<typeof TextInput>>(null);
  useImperativeHandle(ref, () => ({
    toggle: (style, value = null) => void native.current?.toggle(style, value),
    focus: () => {
      if (native.current === null) field.current?.focus();
      else void native.current.focus();
    },
  }));
  const [focusFirst] = useState(autoFocus);
  useEffect(() => {
    if (focusFirst) void native.current?.focus();
  }, [focusFirst]);
  if (NativeRichEditor === undefined) {
    return (
      <TextInput
        ref={field}
        accessibilityLabel={placeholder}
        placeholder={placeholder}
        placeholderTextColor={colors.muted}
        multiline
        autoFocus={focusFirst}
        scrollEnabled={false}
        textAlignVertical="top"
        defaultValue={initial.text}
        onChangeText={(text) => {
          onChange(plain(text));
        }}
        onFocus={onFocus}
        style={[styles.field, { color: colors.strong }]}
      />
    );
  }
  return (
    <NativeRichEditor
      ref={native}
      content={content}
      placeholder={placeholder}
      ink={colors.strong}
      placeholderInk={colors.muted}
      linkInk={colors.link}
      dark={scheme === "dark"}
      fontSize={15.5}
      onWrite={({ nativeEvent }) => {
        onChange(readRichText(nativeEvent));
      }}
      onStyles={({ nativeEvent }) => {
        onState(nativeEvent);
      }}
      onHeight={({ nativeEvent }) => {
        setHeight(Math.max(LEAST, nativeEvent.height));
      }}
      onFocusChange={({ nativeEvent }) => {
        if (nativeEvent.focused) onFocus();
      }}
      style={{ height }}
    />
  );
}

const styles = StyleSheet.create({ field: { minHeight: LEAST, padding: 0, fontSize: 15.5, lineHeight: 24 } });
