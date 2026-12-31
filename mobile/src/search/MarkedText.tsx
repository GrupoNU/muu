import { useTheme } from "../theme/ThemeProvider";
import { Text, type TextProps } from "../ui/Text";
import type { Pieces } from "./marks";

/** Text with some words marked. Each piece is text and nothing else: no message can draw here. */
export function MarkedText({ pieces, ground = false, ...rest }: Omit<TextProps, "children"> & { readonly pieces: Pieces; /** Also behind the words, for a text that is bold already. */ readonly ground?: boolean }) {
  const { colors } = useTheme();
  return (
    <Text {...rest}>
      {pieces.map(({ text, isMatch }, at) =>
        isMatch ? (
          <Text key={at} {...(rest.size === undefined ? {} : { size: rest.size })} weight="bold" color="strong" style={ground ? { backgroundColor: colors.pill } : undefined}>
            {text}
          </Text>
        ) : (
          text
        ),
      )}
    </Text>
  );
}
