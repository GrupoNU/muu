import { mergeBranding } from "@muu/core/branding/branding";
import { fireEvent, render, screen } from "@testing-library/react-native";
import { StyleSheet, Text } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { pictureOf } from "../state/mailStore";
import { ThemeProvider } from "../theme/ThemeProvider";
import { BottomVeil } from "./BottomVeil";
import { CompanyLogo } from "./CompanyLogo";

// The first screen of a file loads much of React Native.
jest.setTimeout(20_000);

const SERVER = "https://mail.example.com";
const brandOf = (doc: Record<string, unknown>) => pictureOf(SERVER, mergeBranding({ name: "Acme", default: false, logoUrl: "/branding/assets/acme/logo.png", ...doc }));
const PICTURE = `${SERVER}/branding/icons/icon-maskable-192.png?v=1`;

async function show(brand: Record<string, unknown>): Promise<void> {
  await render(
    <ThemeProvider primary="#14286e" onPrimary="#ffffff">
      <CompanyLogo size={40} account={{ name: "Acme Obras", brand: { primary: "#14286e", ...brand } }} />
    </ThemeProvider>,
  );
}
const styleOf = (id: string) => StyleSheet.flatten(screen.getByTestId(id, { includeHiddenElements: true }).props.style) as Record<string, unknown>;

describe("the picture of a company", () => {
  it("is the one the server made for a circle, by its own address", () => {
    expect(brandOf({ avatar: { url: "/branding/icons/icon-maskable-192.png?v=1", plate: "#14286e" } })).toEqual({ picture: PICTURE, plate: "#14286e" });
  });

  it("is not there when it would not be read", () => {
    expect(brandOf({ avatar: { url: "", plate: "" } })).toEqual({});
  });

  it("comes from an older server too, and never from elsewhere", () => {
    const old = { picture: `${SERVER}/branding/icons/icon-maskable-192.png` };
    expect(brandOf({})).toEqual(old);
    expect(brandOf({ avatar: { url: "https://other.example/x.png", plate: "#ffffff" } })).toEqual(old);
    expect(pictureOf(SERVER, mergeBranding({ name: "Acme", default: false }))).toEqual({});
    expect(pictureOf(SERVER, mergeBranding({ default: true }))).toEqual({});
  });
});

describe("a company on the screen", () => {
  it("is a circle with its initials until the picture comes, and then nothing is behind it", async () => {
    await show({ picture: PICTURE, plate: "#14286e" });
    expect(styleOf("company-logo")).toMatchObject({ borderRadius: 20, overflow: "hidden", backgroundColor: expect.any(String) as string });
    expect(screen.getByText("AO")).toBeTruthy();
    await fireEvent(screen.getByTestId("company-picture", { includeHiddenElements: true }), "load");
    expect(styleOf("company-logo").backgroundColor).toBeUndefined();
    expect(screen.queryByText("AO")).toBeNull();
    // The inner circle of 80% of the picture is the whole of this one.
    expect(styleOf("company-picture")).toMatchObject({ width: 50, height: 50, left: -5, top: -5 });
    expect(screen.queryByTestId("company-edge")).toBeNull();
  });

  it("has an edge where its ground is that of the screen", async () => {
    await show({ picture: PICTURE, plate: "#ffffff" });
    await fireEvent(screen.getByTestId("company-picture", { includeHiddenElements: true }), "load");
    expect(screen.getByTestId("company-edge", { includeHiddenElements: true })).toBeTruthy();
  });

  it("shows whole the picture of an older server", async () => {
    await show({ picture: PICTURE });
    expect(styleOf("company-picture")).toMatchObject({ width: 40, height: 40, left: 0, top: 0 });
  });
});

describe("what is behind the buttons of the system", () => {
  const withBottom = (bottom: number) =>
    render(
      <SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width: 360, height: 780 }, insets: { top: 24, left: 0, right: 0, bottom } }}>
        <ThemeProvider primary={undefined} onPrimary={undefined}>
          <Text>mail</Text>
          <BottomVeil />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

  it("lets the three of them be read, and takes no touch", async () => {
    await withBottom(48);
    expect(styleOf("bottom-veil")).toMatchObject({ height: 48, bottom: 0 });
    expect(screen.getByTestId("bottom-veil").props.pointerEvents).toBe("none");
  });

  it("is not there with gestures", async () => {
    await withBottom(24);
    expect(screen.queryByTestId("bottom-veil")).toBeNull();
  });
});
