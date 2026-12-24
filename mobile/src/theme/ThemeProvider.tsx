import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useColorScheme, useWindowDimensions } from "react-native";

import { colorsFor, INK, LARGE_TEXT, type Colors } from "./tokens";

export interface Theme {
  readonly scheme: "light" | "dark";
  readonly colors: Colors;
  /** The person asked the system for much larger text. */
  readonly largeText: boolean;
}

const ThemeContext = createContext<Theme | undefined>(undefined);

export interface ThemeProviderProps {
  readonly children: ReactNode;
  /** The company's colour. Without one, Muu's black. */
  readonly primary?: string | undefined;
  readonly onPrimary?: string | undefined;
}

export function ThemeProvider({ children, primary, onPrimary }: ThemeProviderProps) {
  const scheme = useColorScheme() === "dark" ? "dark" : "light";
  const largeText = useWindowDimensions().fontScale >= LARGE_TEXT;
  const theme = useMemo(
    () => ({ scheme, colors: colorsFor(scheme, primary ?? INK, onPrimary), largeText }) as const,
    [scheme, primary, onPrimary, largeText],
  );
  return <ThemeContext value={theme}>{children}</ThemeContext>;
}

export function useTheme(): Theme {
  const theme = useContext(ThemeContext);
  if (theme === undefined) throw new Error("useTheme needs a ThemeProvider above it");
  return theme;
}
