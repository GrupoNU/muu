# Spike — the phone's mail store: expo-sqlite or op-sqlite, both with SQLCipher

Decides the library of epic M6 and gives [its spec](../../docs/specs/L2-mobile-store.md)
numbers to rest on. **The results are in [RESULTS.md](RESULTS.md).**

It is an app of its own (`com.example.muu.storebench`), not a part of Muu: it has no
accounts, talks to nobody, and has only mail invented by `src/mail.ts`, the
same on every phone. Delete the folder when the epic is built.

| Path | What |
|---|---|
| `src/mail.ts` | The messages, the schema and every query |
| `src/engines.ts` | One interface over each library. `op-plain` is op-sqlite without a key: what the encryption costs |
| `src/run.ts` | What is measured |
| `modules/bench/` | Memory, files, the Keystore. Kotlin |
| `tools/report.mjs` | The results as a table |

Both run on the OpenSSL that op-sqlite asks for (3.5.10). By itself expo-sqlite brings
3.3.2.

## Build it

The same as [`mobile/`](../../mobile/README.md):

```sh
npm install
node tools/build-apk.mjs --abi armeabi-v7a,x86_64
```

## Run it on a phone

```sh
adb -s <serial> install -r build/muu-store-bench-armeabi-v7a+x86_64.apk
```

1. Open **Muu store bench** and press **Run 100k**. It needs 1 GB free. Leave it alone,
   charging and with the screen on, until it says `DONE`: minutes on an emulator, perhaps
   half an hour on a small phone.
2. Close it from the list of recent apps and open it again, three times, waiting for
   `DONE`. Each one measures a new process: the true first screen.
3. **Share** sends the results as text. With a cable:

```sh
adb -s <serial> logcat -G 8M      # before step 1
adb -s <serial> logcat -d -s MuuBench:V | node tools/report.mjs
```

To give each library a process of its own, which is fairer, and takes the same:

```sh
for engine in expo op op-plain; do
  adb -s <serial> shell am force-stop com.example.muu.storebench
  adb -s <serial> shell am start -n com.example.muu.storebench/.MainActivity --es run 100000 --es engine $engine
  # wait for DONE
done
```

`--es run kill --es engine op` writes until it kills itself in the middle, and
`--es run killed --es engine op` says what was left. Uninstalling it erases everything.

## The server's half

`email_changes_test.go.txt` is what the spec's §7.1 was checked with: three tests that
fail today and one that tells what happens after a restore. To run them, copy it to
`internal/jmap/mail/mobile_probe_test.go`, add `mail.RegisterQueryMethods(registry, f.deps)`
to `call` in `integration_test.go`, and:

```sh
MUU_TEST_DATABASE_URL=… go test -run TestProbe -v ./internal/jmap/mail/
```
