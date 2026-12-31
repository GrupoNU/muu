import { followTheme } from "./theme";
import { PhoneSettingsStore, swipeOf, type Keep } from "./phoneSettings";

function kept(text: string | null = null): Keep & { text: string | null } {
  const keep = {
    text,
    read: () => keep.text,
    write: (next: string) => {
      keep.text = next;
    },
  };
  return keep;
}

it("both gestures do what removing means, until somebody chooses", () => {
  const settings = new PhoneSettingsStore(kept());
  expect([swipeOf(settings.getState(), "left"), swipeOf(settings.getState(), "right")]).toEqual(["archive", "archive"]);
  settings.change({ removal: "delete" });
  settings.setSwipe("left", "read");
  expect([swipeOf(settings.getState(), "left"), swipeOf(settings.getState(), "right")]).toEqual(["read", "delete"]);
});

it("is the same after the app was closed", () => {
  const keep = kept();
  new PhoneSettingsStore(keep).setSwipe("right", "snooze");
  const again = new PhoneSettingsStore(keep);
  expect(again.getState()).toEqual({ removal: "archive", swipes: { right: "snooze" }, theme: "system", density: "default", unsentSeen: [] });
  expect(again.getState()).toBe(again.getState());
});

it.each(["", "null", "[]", '{"removal":"burn","swipes":{"left":"fly","right":"mute"},"theme":"pink","density":3,"unsentSeen":[3]}', "{"])("opens with whatever it finds: %s", (text) => {
  const { removal, swipes, theme, density, unsentSeen } = new PhoneSettingsStore(kept(text)).getState();
  expect(unsentSeen).toEqual([]);
  expect([theme, density]).toEqual(["system", "default"]);
  expect(removal).toBe("archive");
  expect(swipes).toEqual(text.includes("mute") ? { right: "mute" } : {});
});

it("opens, and changes, when the phone cannot keep anything", () => {
  const broken = (): never => {
    throw new Error("the keystore is broken");
  };
  const settings = new PhoneSettingsStore({ read: broken, write: broken });
  const told = jest.fn();
  settings.subscribe(told);
  settings.setSwipe("left", "none");
  expect(settings.getState().swipes).toEqual({ left: "none" });
  expect(told).toHaveBeenCalledTimes(1);
});

it("puts the theme on the whole app, dialogs of the system included, and gives it back to the system", () => {
  const wear = jest.fn();
  const settings = new PhoneSettingsStore(kept('{"theme":"dark"}'));
  followTheme(settings, wear);
  settings.change({ theme: "light" });
  settings.change({ density: "compact" });
  settings.change({ theme: "system" });
  expect(wear.mock.calls).toEqual([["dark"], ["light"], ["auto"]]);
});
