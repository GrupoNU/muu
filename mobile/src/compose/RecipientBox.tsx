import { isValidEmail, parseAddressList } from "@muu/core/mail/addresses";
import type { IndexedAddress } from "@muu/core/mail/addressIndex";
import { useEffect, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { Pressable, StyleSheet, TextInput, View } from "react-native";

import { useStrings } from "../i18n/useStrings";
import { useTheme } from "../theme/ThemeProvider";
import { MARGIN } from "../theme/tokens";
import { Avatar } from "../ui/Avatar";
import { Dialog } from "../ui/Dialog";
import { SettingRow } from "../ui/SettingRow";
import { Card } from "../ui/Card";
import { Text } from "../ui/Text";
import type { Person } from "./draft";

export interface RecipientBoxProps {
  readonly label: string;
  readonly people: readonly Person[];
  /** What is written and is not an address yet. */
  readonly typed: string;
  readonly onChange: (people: readonly Person[], typed: string) => void;
  readonly suggest: (typed: string) => readonly IndexedAddress[];
  /** Addresses that nobody here chose. They are shown whole. */
  readonly strangers?: readonly string[];
  readonly end?: ReactNode;
  readonly autoFocus?: boolean;
  /** One more each time that a key asks to write here. */
  readonly aimed?: number;
  readonly onFocus?: () => void;
}

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Adds the addresses of a text. Those that are not one stay, marked, for the person to correct. */
export function withAddresses(people: readonly Person[], text: string): readonly Person[] {
  const added = parseAddressList(text).map(({ name, email }): Person => ({ name: name ?? null, email }));
  return added.reduce((all, one) => (all.some(({ email }) => same(email, one.email)) ? all : [...all, one]), people);
}

/** The people of To, Cc or Bcc, and the box where another one is written. */
export function RecipientBox({ label, people, typed, onChange, suggest, strangers = [], end, autoFocus = false, aimed = 0, onFocus }: RecipientBoxProps) {
  const { colors } = useTheme();
  const { t, format } = useStrings();
  const [chosen, setChosen] = useState<Person>();
  const [focused, setFocused] = useState(false);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  useEffect(() => {
    if (aimed > 0) input.current?.focus();
  }, [aimed]);
  const write = (text: string): void => {
    // A comma ends an address, and so does a space after one that is whole. A
    // pasted list comes with several.
    if (/[,;\n]/.test(text) || (/\s$/.test(text) && isValidEmail(text))) onChange(withAddresses(people, text.replace(/\n/g, ",")), "");
    else onChange(people, text);
  };
  const finish = (): void => {
    if (typed.trim() !== "") onChange(withAddresses(people, typed), "");
  };
  const found = focused ? suggest(typed) : [];
  const close = (): void => {
    setChosen(undefined);
  };
  return (
    <View style={{ borderBottomColor: colors.line, borderBottomWidth: 1 }}>
      <View style={styles.field}>
        <Text size="message" color="muted" style={styles.label}>
          {label}
        </Text>
        <View style={styles.people}>
          {people.map((person) => (
            <Chip key={person.email} person={person} whole={strangers.includes(person.email) || people.some((one) => one !== person && firstName(one) === firstName(person))} onPress={() => { setChosen(person); }} />
          ))}
          <TextInput
            ref={input}
            accessibilityLabel={label}
            autoFocus={autoFocus}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            keyboardType="email-address"
            submitBehavior="submit"
            returnKeyType="next"
            value={typed}
            onChangeText={write}
            onSubmitEditing={finish}
            onFocus={() => {
              setFocused(true);
              onFocus?.();
            }}
            onBlur={() => {
              setFocused(false);
              finish();
            }}
            onKeyPress={({ nativeEvent }) => {
              if (nativeEvent.key === "Backspace" && typed === "" && people.length > 0) onChange(people.slice(0, -1), "");
            }}
            style={[styles.input, { color: colors.strong }]}
          />
        </View>
        {end}
      </View>
      {found.length > 0 && (
        <View accessibilityLabel={t("compose.suggestions.label")} style={{ backgroundColor: colors.field }}>
          {found.map(({ email, displayName }) => (
            <Pressable
              key={email}
              accessibilityRole="button"
              accessibilityLabel={format("phone.write.person", displayName ?? "", email)}
              android_ripple={{ color: colors.line }}
              onPress={() => {
                onChange(withAddresses(people, "").concat(people.some((one) => same(one.email, email)) ? [] : [{ name: displayName ?? null, email }]), "");
              }}
              style={styles.suggestion}
            >
              <Avatar name={displayName ?? email} size={36} />
              <View style={styles.fill}>
                {displayName !== undefined && !same(displayName, email) && (
                  <Text size="message" color="strong" lines={1}>
                    {displayName}
                  </Text>
                )}
                {/* Whole, always: two people can have the same name. */}
                <Text size={displayName === undefined || same(displayName, email) ? "message" : "note"} color={displayName === undefined || same(displayName, email) ? "strong" : "muted"}>
                  {email}
                </Text>
              </View>
            </Pressable>
          ))}
        </View>
      )}
      <Dialog open={chosen !== undefined} onClose={close} from="bottom">
        <View style={styles.who}>
          <Text weight="semibold" color="strong">
            {chosen?.name ?? ""}
          </Text>
          <Text selectable color={chosen !== undefined && !isValidEmail(chosen.email) ? "danger" : "text"}>
            {chosen?.email}
          </Text>
        </View>
        <Card>
          <SettingRow
            first
            icon="edit"
            title={t("phone.write.edit")}
            onPress={() => {
              close();
              if (chosen !== undefined) onChange(people.filter((one) => one !== chosen), chosen.email);
            }}
          />
          <SettingRow
            icon="close"
            title={t("phone.write.remove")}
            onPress={() => {
              close();
              onChange(people.filter((one) => one !== chosen), typed);
            }}
          />
        </Card>
      </Dialog>
    </View>
  );
}

/** A name with an address in it may be there to pass for that address. */
const firstName = ({ name, email }: Person): string =>
  name === null || name.trim() === "" || name.includes("@") ? email : (name.trim().split(/\s+/)[0] ?? email);

/** A person already added. The first name is enough, unless there are two, or it is somebody else who gives it. */
function Chip({ person, whole, onPress }: { readonly person: Person; readonly whole: boolean; readonly onPress: () => void }) {
  const { colors } = useTheme();
  const { format } = useStrings();
  const valid = isValidEmail(person.email);
  const shown = !valid || whole ? person.email : firstName(person);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={valid ? format("phone.write.person", person.name ?? "", person.email) : format("phone.write.badPerson", person.email)}
      hitSlop={7}
      onPress={onPress}
      style={[styles.chip, { borderColor: valid ? colors.outline : colors.danger }]}
    >
      <Avatar name={person.name ?? person.email} size={26} unknown={!valid} />
      <Text size="subject" color={valid ? "strong" : "danger"} lines={1} style={styles.shrink}>
        {shown}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1 },
  field: { flexDirection: "row", alignItems: "flex-start", minHeight: 52, paddingLeft: MARGIN, paddingRight: 4 },
  label: { paddingTop: 14, paddingRight: 8 },
  people: { flex: 1, flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 8, rowGap: 2, paddingVertical: 4 },
  chip: { flexDirection: "row", alignItems: "center", gap: 7, minHeight: 34, maxWidth: "100%", borderWidth: 1, borderRadius: 17, paddingLeft: 4, paddingRight: 13, marginVertical: 5 },
  input: { flexGrow: 1, minWidth: 100, minHeight: 44, padding: 0, fontSize: 15.5 },
  suggestion: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 60, paddingHorizontal: MARGIN, paddingVertical: 8 },
  who: { paddingHorizontal: 34, paddingTop: 22, paddingBottom: 14, gap: 2 },
});
