import { useEffect, useRef, useState, type ReactElement } from "react";
import { Pressable, ScrollView, Share, StyleSheet, Text, View } from "react-native";

import bench from "../modules/bench";
import { ENGINES } from "./engines";
import { checkKilled, coldStart, killedWhileWriting, run } from "./run";

const SIZES = [100_000, 20_000];

export function App(): ReactElement {
  const [lines, setLines] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(true);
  const [result, setResult] = useState<string>();
  const started = useRef(false);

  const say = (line: string): void => {
    bench.log(line);
    setLines((before) => [...before.slice(-200), line]);
  };

  const work = async (job: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    try {
      const value = await job();
      if (value !== undefined) setResult(JSON.stringify(value, null, 1));
      say("DONE");
    } catch (error) {
      say(`FAILED ${String(error)} ${(error as Error).stack ?? ""}`);
    }
    setBusy(false);
  };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const asked = bench.asked("run");
    const engine = ENGINES.find(({ name }) => name === bench.asked("engine"));
    void work(async () => {
      if (asked === "kill" && engine !== undefined) return killedWhileWriting(engine);
      if (asked === "killed" && engine !== undefined) {
        const found = await checkKilled(engine);
        say(`KILLED ${engine.name} ${JSON.stringify(found)}`);
        return found;
      }
      if (asked !== null && Number(asked) > 0) return run(Number(asked), say, engine);
      for (const total of SIZES) {
        const found = await coldStart(total, say);
        if (found !== undefined) return found;
      }
      return undefined;
    });
  }, []);

  return (
    <View style={styles.screen}>
      <Text style={styles.title}>Muu store bench</Text>
      <Text style={styles.text}>
        Invented mail only. Run it, leave the screen on, and wait for DONE. Then close the app from the list of recent
        ones, open it again three times, and share the results.
      </Text>
      <View style={styles.row}>
        {SIZES.map((total) => (
          <Pressable key={total} disabled={busy} style={[styles.button, busy && styles.off]} onPress={() => void work(() => run(total, say))}>
            <Text style={styles.label}>Run {total / 1000}k</Text>
          </Pressable>
        ))}
        <Pressable disabled={busy || result === undefined} style={[styles.button, (busy || result === undefined) && styles.off]} onPress={() => void Share.share({ message: result ?? "" })}>
          <Text style={styles.label}>Share</Text>
        </Pressable>
      </View>
      <ScrollView style={styles.log}>
        {[...lines].reverse().map((line, at) => <Text key={lines.length - at} style={styles.mono}>{line}</Text>)}
        {!busy && result !== undefined && <Text selectable style={styles.mono}>{result}</Text>}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, padding: 16, paddingTop: 56, backgroundColor: "#fff" },
  title: { fontSize: 22, fontWeight: "600", color: "#111" },
  text: { fontSize: 14, color: "#333", marginVertical: 8 },
  row: { flexDirection: "row", gap: 8, marginBottom: 8 },
  button: { backgroundColor: "#111", borderRadius: 24, paddingHorizontal: 20, paddingVertical: 14 },
  off: { opacity: 0.35 },
  label: { color: "#fff", fontSize: 15 },
  log: { flex: 1 },
  mono: { fontFamily: "monospace", fontSize: 11, color: "#222" },
});
