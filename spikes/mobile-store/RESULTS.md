# Results, 2026-12-25 and 2026-12-30

**Verdict.** Either library is fast enough on this machine, and the difference in speed does
not decide. What decides is in the [spec](../../docs/specs/L2-mobile-store.md) §3.3.

**Under what conditions.** An Android 15 emulator, x86_64, 2 cores and 2 GB, on a Windows PC
that was doing other things. It is not a phone, and much less one of 32 bits with a slow
disk. **The machine is noisy:** the same work took from 25 to 62 s for one library. Only
differences that are the same in the three runs mean something, and those are in the first
table. Runs: A, the three libraries one after another in one process, without warming up;
B and C, each library in its own process, in opposite orders. Three new processes after each run.

**On a real phone:** a Galaxy A01, on 2026-12-30, at the end of this page. It confirmed op-sqlite.

## What was the same in every run

| | expo-sqlite | op-sqlite | op-sqlite without a key |
|---|---|---|---|
| A page of the list, 40 conversations and who is in them, median (A / B / C), ms | 10.1 / 18.4 / 7.5 | 2.6 / 7.3 / 2.3 | 2.1 / 1.0 / 1.5 |
| — 95 of 100 under, ms | 20.4 / 36.1 / 11.6 | 4.5 / 20.5 / 7.0 | 4.5 / 2.7 / 3.9 |
| 2,000 rows, one by one, ms | 1,103 / 2,895 / 1,241 | 96 / 134 / 102 | 68 / 77 / 65 |
| 2,000 rows in one JSON parameter, ms | 79 / 113 / 52 | 56 / 148 / 140 | 49 / 63 / 46 |
| File for 100,000 messages, 10,000 with body, MB | 151.4 | 151.4 | 144.2 |
| Killed six times while writing: half transactions, `integrity_check` | 0, ok | 0, ok | — |

That last row kills the process, not the power: it says that a transaction is whole or is not
there, and nothing about whether a commit survives a power cut.

expo-sqlite makes four trips between JavaScript and native code for each query, and
op-sqlite one. With one statement for a whole page of rows (`json_each`), it stops mattering
for writing.

## What the noise covers

| ms | expo-sqlite | op-sqlite | op-sqlite without a key |
|---|---|---|---|
| Filling with 100,000 messages, s | 44 / 62 / 25 | 19 / 35 / 32 | 12 / 22 / 13 |
| A delta of 100 messages in one transaction, median | 75 / 278 / 85 | 93 / 163 / 201 | 39 / 28 / 44 |
| A page of the list meanwhile, 95 of 100 under | 18 / 111 / 33 | 26 / 38 / 44 | 21 / 36 / 19 |
| Longest pause of the JavaScript thread meanwhile | 33 / 148 / 32 | 62 / 84 / 84 | 43 / 42 / 50 |
| New process: open + first list, 9 starts | 36 to 431 | 8 to 103 | 5 to 74 |
| Memory of the app after searching, MB | 91 / 68 / 83 | 69 / 83 / 86 | 76 / 87 / 84 |

## What it says about the design

| | Measured | So |
|---|---|---|
| The list grouping messages by conversation when it is asked for | 350 to 3,000 ms with encryption, against 2 to 18 with the table `convo` | Conversations are counted when mail arrives |
| Counting unread by reading the folder | 20 to 365 ms | The server's counters are stored, and nothing is counted to open |
| Search, newest first, 50 results: words, accents, capitals, an address, three words | 0.2 to 16 ms, median; the first time, up to 62 | The number of the row is the date. "reunion", "reunión" and "REUNIÓN" find the same 36,443 |
| — the beginning of a word (25,312 messages) | 8 to 21 ms | |
| — two letters (46,837 messages) | 32 to 64 ms | No index of prefixes (below) |
| — by relevance, a word that is almost everywhere | 169 to 660 ms | By date, as Gmail does |
| Opening with a pass phrase, stretched 256,000 times | 270 to 640 ms | A random key, given as it is |
| Opening the key with the Keystore | 4 to 106 ms | Once for each start |

**The index of words**, on the PC with SQLite 3.50.3 and the same messages: 44 MB; with
indexes for prefixes of 2 and 3 letters, 96 MB, and 70% more time to fill. Without
positions (`detail=column`), 35 MB, and an address cannot be searched, because it is a
phrase.

**On the wire**, by the size of the JSON: the headers of a message, 569 bytes, 140 with
gzip; only what changes, 161 and 45. Real mail compresses otherwise.

## When something is wrong

| | expo-sqlite | op-sqlite |
|---|---|---|
| No room | `Error code 13: database or disk is full`, in the text | `code: 13` |
| Another key | `Error code 26: file is not a database` | `code: 26` |
| 64 bytes turned over in page 41 | `Error code 11: database disk image is malformed` | `code: 11` |
| The same without encryption | — | **Nothing: it gave the data, changed** |

After "no room" the transaction left nothing, and the database went on working.

## What they add to the APK

For `armeabi-v7a`, the same app built with op-sqlite and without either library: 20.98 MB
against 15.70, **5.3 MB more**. It is `libcrypto.so`, 3.9 MB, and `libop-sqlite.so`, 1.3.
They go uncompressed in the APK; compressed, as a store sends them, 2.6 MB.

expo-sqlite was not built alone. Its file is 1.25 MB, and with the same OpenSSL it comes to
5.2 MB. For `arm64-v8a` OpenSSL is about a third larger, and it was not built.

Each library compiles SQLite whole, one file of ten megabytes. With one compiler and one
Gradle worker, on the PC of these runs: 10 min 37 s for one kind of phone with op-sqlite, 6 min 57 s without it.

## The whole tables

### Run A

Google sdk_gphone64_x86_64, Android 15, x86_64, 2 cores, 2473 MB; 100000 messages, 10000 with body; key opened in 5.2 ms; app idle 49 MB

| ms unless it says otherwise | expo | op | op-plain |
|---|---|---|---|
| Filling, total | 43737.4 | 18641 | 12335.2 |
| — messages / conversations / bodies / words | 10695.5 / 6102.7 / 1775.4 / 25163.8 | 3912.3 / 1515.9 / 1388.4 / 11824.4 | 3269.9 / 1245.3 / 839.2 / 6980.8 |
| — page of 500, p50 / p95 / max | 155.4 / 604.1 / 860.3 | 59.8 / 380.5 / 672.1 | 42.2 / 204.3 / 295.7 |
| Opening again + list + counts | 15.1 + 18.6 + 270.9 | 6.6 + 2.8 + 43.5 | 5.5 + 6.1 + 16.8 |
| New process 1 (app up in 924, key 106.2): open + list + counts | 406.1 + 24.7 + 328.5 | 6 + 2.1 + 112.7 | 4.4 + 1.4 + 10.8 |
| New process 2 (app up in 795, key 4): open + list + counts | 145.7 + 11.7 + 67.1 | 52.6 + 24 + 41.9 | 4.1 + 1.1 + 14 |
| New process 3 (app up in 807, key 40.8): open + list + counts | 78.6 + 8.2 + 68.8 | 10.4 + 4.9 + 68.1 | 58 + 16.4 + 45.3 |
| Page of the list, p50 / p95 / max | 10.1 / 20.4 / 32.9 | 2.6 / 4.5 / 16.9 | 2.1 / 4.5 / 14 |
| List without the table of conversations | 1698.7 | 366.2 | 105.4 |
| Delta of 100, p50 / p95 / max | 74.5 / 127.4 / 127.4 | 92.6 / 165.2 / 165.2 | 39.4 / 105 / 105 |
| — page of the list meanwhile | 8.8 / 17.9 / 43.5 | 4.1 / 26.3 / 44.3 | 4.2 / 20.9 / 23.9 |
| — JavaScript thread: longest pause, over 50, over 100 | 32.5, 0, 0 | 62.4, 1, 0 | 43.3, 0, 0 |
| Search: one word, with its accent | 11.7, then 3.8 / 5.1 / 5.1 (50 of 36443) | 5.7, then 1.5 / 2 / 2 (50 of 36443) | 3, then 1.6 / 4.5 / 4.5 (50 of 36443) |
| Search: the same, without it | 2.2, then 3 / 4.1 / 4.1 (50 of 36443) | 1.3, then 1.3 / 4.1 / 4.1 (50 of 36443) | 1.1, then 0.4 / 1 / 1 (50 of 36443) |
| Search: the same, in capitals | 2.7, then 3.8 / 4.5 / 4.5 (50 of 36443) | 1.6, then 0.8 / 1.5 / 1.5 (50 of 36443) | 0.6, then 0.4 / 0.6 / 0.6 (50 of 36443) |
| Search: ñ and ü | 14, then 3.6 / 4.3 / 4.3 (50 of 2147) | 4.8, then 1.4 / 1.5 / 1.5 (50 of 2147) | 1.4, then 1.5 / 1.7 / 1.7 (50 of 2147) |
| Search: beginning of a word | 15.3, then 8.2 / 10.2 / 10.2 (50 of 25312) | 11.5, then 8.9 / 9.2 / 9.2 (50 of 25312) | 6.2, then 7.7 / 9.4 / 9.4 (50 of 25312) |
| Search: two letters | 33.9, then 33.9 / 39.7 / 39.7 (50 of 46837) | 41.7, then 44.1 / 44.9 / 44.9 (50 of 46837) | 34.2, then 33.7 / 36.1 / 36.1 (50 of 46837) |
| Search: three words | 11.4, then 4 / 4.9 / 4.9 (50 of 3174) | 4.6, then 1.8 / 2.6 / 2.6 (50 of 3174) | 0.9, then 1.4 / 2 / 2 (50 of 3174) |
| Search: a person | 5.8, then 3.3 / 4 / 4 (50 of 6305) | 2.4, then 1.4 / 1.7 / 1.7 (50 of 6305) | 0.7, then 0.5 / 1 / 1 (50 of 6305) |
| Search: an address | 15.6, then 3.9 / 4.6 / 4.6 (50 of 371) | 10.4, then 3.1 / 3.9 / 3.9 (50 of 371) | 2, then 1.8 / 2.2 / 2.2 (50 of 371) |
| Search: in almost every message | 7.1, then 4.5 / 4.9 / 4.9 (50 of 78267) | 2.4, then 1.2 / 1.6 / 1.6 (50 of 78267) | 1, then 0.5 / 1.4 / 1.4 (50 of 78267) |
| Search: a rare word | 2.6, then 1.2 / 2 / 2 (0 of 0) | 1, then 0.6 / 2.9 / 2.9 (0 of 0) | 0.4, then 0.2 / 0.2 / 0.2 (0 of 0) |
| Search: in almost every message, by relevance | 197 | 225.6 | 134.6 |
| 2,000 rows one by one | 1103.1 | 96.1 | 67.5 |
| 2,000 rows in one parameter | 78.7 | 55.9 | 49.2 |
| Checkpoint | 3.4 | 27.2 | 1.3 |
| File, MB | 151.4 | 151.4 | 144.2 |
| Memory of the app after filling / after searching, MB | 95 / 91 | 96 / 69 | 95 / 76 |
| Opening with a pass phrase | 389.5 | 270.5 | — |

### Run B

Google sdk_gphone64_x86_64, Android 15, x86_64, 2 cores, 2473 MB; 100000 messages, 10000 with body; key opened in 48.2 ms; app idle 75 MB

| ms unless it says otherwise | expo | op | op-plain |
|---|---|---|---|
| Filling, total | 61609.2 | 34816.3 | 22430.2 |
| — messages / conversations / bodies / words | 15741.7 / 8060.7 / 2733.9 / 35072.9 | 8172 / 3255.4 / 2298.2 / 21090.7 | 6731.2 / 2266.5 / 1377.1 / 12055.4 |
| — page of 500, p50 / p95 / max | 236.9 / 926.7 / 1913.5 | 125.7 / 621.2 / 906.3 | 85 / 299.8 / 715.2 |
| Opening again + list + counts | 79.8 + 37.5 + 327.5 | 7.8 + 1.2 + 364.1 | 4.2 + 1.2 + 21.6 |
| New process 1 (app up in 1101, key 50.7): open + list + counts | 290.5 + 86.1 + 350.5 | 4.3 + 20.4 + 212.3 | 4.3 + 0.6 + 50.4 |
| New process 2 (app up in 819, key 16.6): open + list + counts | 17.6 + 18.3 + 43.9 | 74.3 + 28.7 + 156.1 | 35.5 + 20.1 + 210.6 |
| New process 3 (app up in 1019, key 26.5): open + list + counts | 125.2 + 40.4 + 82.1 | 32 + 4.4 + 43.2 | 33.4 + 4 + 53.1 |
| Page of the list, p50 / p95 / max | 18.4 / 36.1 / 80.4 | 7.3 / 20.5 / 33.7 | 1 / 2.7 / 6.9 |
| — with the JavaScript thread waiting | 2.2 / 10.5 / 18.3 | 0.9 / 5.5 / 6.8 | 0.7 / 1.3 / 3.5 |
| List without the table of conversations | 2861.1 | 2959.9 | 94.2 |
| Delta of 100, p50 / p95 / max | 278.4 / 560.5 / 560.5 | 163.2 / 301.8 / 301.8 | 27.6 / 86.3 / 86.3 |
| — page of the list meanwhile | 32.7 / 111.1 / 205.2 | 7.8 / 37.7 / 61.6 | 4.8 / 35.7 / 42.4 |
| — JavaScript thread: longest pause, over 50, over 100 | 147.9, 8, 1 | 84, 6, 0 | 41.8, 0, 0 |
| Search: one word, with its accent | 61.7, then 11 / 13.6 / 13.6 (50 of 36443) | 24.7, then 2.3 / 3.7 / 3.7 (50 of 36443) | 4.1, then 1.3 / 25.9 / 25.9 (50 of 36443) |
| Search: the same, without it | 5.8, then 8.1 / 20.6 / 20.6 (50 of 36443) | 0.8, then 0.6 / 1.4 / 1.4 (50 of 36443) | 0.7, then 1 / 1.1 / 1.1 (50 of 36443) |
| Search: the same, in capitals | 6.8, then 10.6 / 23 / 23 (50 of 36443) | 0.6, then 0.8 / 0.9 / 0.9 (50 of 36443) | 0.7, then 1 / 1.1 / 1.1 (50 of 36443) |
| Search: ñ and ü | 44.6, then 15.9 / 19.3 / 19.3 (50 of 2147) | 17.4, then 1.3 / 2 / 2 (50 of 2147) | 1.5, then 1 / 1.1 / 1.1 (50 of 2147) |
| Search: beginning of a word | 32.5, then 21.2 / 30.7 / 30.7 (50 of 25312) | 13.7, then 8.1 / 10.7 / 10.7 (50 of 25312) | 9.1, then 8.4 / 8.9 / 8.9 (50 of 25312) |
| Search: two letters | 57.2, then 64.4 / 73.5 / 73.5 (50 of 46837) | 47.8, then 40.9 / 66 / 66 (50 of 46837) | 39.2, then 39.7 / 40.5 / 40.5 (50 of 46837) |
| Search: three words | 17.6, then 5.4 / 11.9 / 11.9 (50 of 3174) | 13.2, then 1.4 / 3.4 / 3.4 (50 of 3174) | 1.8, then 0.8 / 5.7 / 5.7 (50 of 3174) |
| Search: a person | 7.5, then 3 / 9.1 / 9.1 (50 of 6305) | 4, then 1.3 / 6.1 / 6.1 (50 of 6305) | 1.1, then 0.5 / 2.8 / 2.8 (50 of 6305) |
| Search: an address | 55.2, then 10.9 / 21.6 / 21.6 (50 of 371) | 25.4, then 4.7 / 6.1 / 6.1 (50 of 371) | 2, then 1.3 / 8.2 / 8.2 (50 of 371) |
| Search: in almost every message | 5.9, then 4.8 / 9.4 / 9.4 (50 of 78267) | 10, then 2.3 / 6 / 6 (50 of 78267) | 0.5, then 0.6 / 0.8 / 0.8 (50 of 78267) |
| Search: a rare word | 5.5, then 1.2 / 2.7 / 2.7 (0 of 0) | 2.6, then 0.8 / 2.7 / 2.7 (0 of 0) | 0.4, then 0.3 / 0.5 / 0.5 (0 of 0) |
| Search: in almost every message, by relevance | 659.6 | 263.9 | 143.2 |
| 2,000 rows one by one | 2894.8 | 133.6 | 76.5 |
| 2,000 rows in one parameter | 112.9 | 148.1 | 63.3 |
| Checkpoint | 7.4 | 41.3 | 0.5 |
| File, MB | 151.4 | 151.4 | 144.2 |
| Memory of the app after filling / after searching, MB | 86 / 68 | 101 / 83 | 93 / 87 |
| Opening with a pass phrase | 638.4 | 567 | — |

### Run C

Google sdk_gphone64_x86_64, Android 15, x86_64, 2 cores, 2473 MB; 100000 messages, 10000 with body; key opened in 59.2 ms; app idle 76 MB

| ms unless it says otherwise | expo | op | op-plain |
|---|---|---|---|
| Filling, total | 25231.7 | 31587.1 | 13352.6 |
| — messages / conversations / bodies / words | 6151.2 / 3682.4 / 1119.5 / 14278.6 | 8120.4 / 2507.4 / 1426.4 / 19532.9 | 3874.8 / 1251 / 840.9 / 7385.9 |
| — page of 500, p50 / p95 / max | 98 / 348 / 521.1 | 114.1 / 478.7 / 1187.4 | 46.3 / 192 / 346.8 |
| Opening again + list + counts | 21.6 + 12.1 + 20.4 | 4.5 + 1.8 + 131.3 | 3.3 + 2.5 + 40.6 |
| New process 1 (app up in 553, key 30.4): open + list + counts | 235.5 + 60.1 + 56.2 | 22.2 + 17.9 + 343.9 | 3.9 + 9.3 + 251.5 |
| New process 2 (app up in 567, key 4.1): open + list + counts | 48.9 + 17.6 + 70.5 | 60.3 + 10.1 + 126.9 | 13.8 + 1.2 + 51.2 |
| New process 3 (app up in 630, key 7.3): open + list + counts | 149.3 + 25.6 + 59.9 | 6.8 + 2.3 + 56.5 | 7.6 + 1.3 + 20.3 |
| Page of the list, p50 / p95 / max | 7.5 / 11.6 / 19.2 | 2.3 / 7 / 15.7 | 1.5 / 3.9 / 14.8 |
| — with the JavaScript thread waiting | 3.3 / 4.7 / 7.3 | 1.1 / 2.7 / 4.4 | 0.6 / 2 / 2.8 |
| List without the table of conversations | 351.4 | 1335.4 | 95 |
| Delta of 100, p50 / p95 / max | 84.8 / 172.8 / 172.8 | 200.7 / 283.3 / 283.3 | 43.8 / 147.4 / 147.4 |
| — page of the list meanwhile | 10.5 / 32.9 / 39.4 | 8.6 / 44 / 94.4 | 4.8 / 18.8 / 40.5 |
| — JavaScript thread: longest pause, over 50, over 100 | 32.4, 0, 0 | 83.7, 9, 0 | 50.1, 1, 0 |
| Search: one word, with its accent | 23.8, then 6.5 / 8.9 / 8.9 (50 of 36443) | 3.5, then 1.4 / 8.6 / 8.6 (50 of 36443) | 5.4, then 5.7 / 6.9 / 6.9 (50 of 36443) |
| Search: the same, without it | 4.9, then 4.3 / 4.7 / 4.7 (50 of 36443) | 1.5, then 0.8 / 4.6 / 4.6 (50 of 36443) | 4.8, then 3.3 / 3.6 / 3.6 (50 of 36443) |
| Search: the same, in capitals | 4.2, then 2.5 / 3.5 / 3.5 (50 of 36443) | 1.3, then 1.3 / 1.8 / 1.8 (50 of 36443) | 1.3, then 2.1 / 6 / 6 (50 of 36443) |
| Search: ñ and ü | 4.9, then 3.2 / 8.1 / 8.1 (50 of 2147) | 10.7, then 2.5 / 5.5 / 5.5 (50 of 2147) | 7.7, then 2.6 / 3.9 / 3.9 (50 of 2147) |
| Search: beginning of a word | 13.8, then 13.7 / 15.4 / 15.4 (50 of 25312) | 17.4, then 7.6 / 11.9 / 11.9 (50 of 25312) | 13.8, then 12.2 / 19.9 / 19.9 (50 of 25312) |
| Search: two letters | 46.7, then 32.4 / 34.6 / 34.6 (50 of 46837) | 34.7, then 37.2 / 48.2 / 48.2 (50 of 46837) | 51.4, then 57.3 / 60.4 / 60.4 (50 of 46837) |
| Search: three words | 5.4, then 3.1 / 4.3 / 4.3 (50 of 3174) | 8.3, then 5.1 / 9.8 / 9.8 (50 of 3174) | 1, then 1.8 / 3.5 / 3.5 (50 of 3174) |
| Search: a person | 3.1, then 4.5 / 7.4 / 7.4 (50 of 6305) | 4.2, then 1.2 / 5.8 / 5.8 (50 of 6305) | 3.6, then 0.7 / 1.6 / 1.6 (50 of 6305) |
| Search: an address | 7.3, then 3.5 / 5.3 / 5.3 (50 of 371) | 11, then 3.1 / 5.7 / 5.7 (50 of 371) | 5.3, then 3.7 / 6.9 / 6.9 (50 of 371) |
| Search: in almost every message | 3.1, then 3.8 / 4.1 / 4.1 (50 of 78267) | 7.6, then 2 / 4.4 / 4.4 (50 of 78267) | 1, then 0.6 / 5.3 / 5.3 (50 of 78267) |
| Search: a rare word | 2.1, then 1.4 / 1.7 / 1.7 (0 of 0) | 1.7, then 0.2 / 0.4 / 0.4 (0 of 0) | 0.4, then 0.4 / 4.9 / 4.9 (0 of 0) |
| Search: in almost every message, by relevance | 169.1 | 365.7 | 147.2 |
| 2,000 rows one by one | 1241.3 | 102.1 | 65.1 |
| 2,000 rows in one parameter | 51.5 | 140.4 | 46.3 |
| Checkpoint | 22.5 | 35.9 | 0.6 |
| File, MB | 151.4 | 151.4 | 144.2 |
| Memory of the app after filling / after searching, MB | 103 / 83 | 107 / 86 | 106 / 84 |
| Opening with a pass phrase | 297.9 | 441.5 | — |

## On a Galaxy A01, 2026-12-30

Android 12, 32 bits, 8 cores, 1.8 GB; 100,000 messages, 10,000 with body. Its hardware key
opened in 26 to 50 ms. Three new processes with op-sqlite: open 12.4 / 14.5 / 6.8 ms, and the
first list 7.0 / 6.1 / 7.1 ms after it. Full, wrong key and damaged said what they say on the
emulator: 13, 26 and 11, and without a key a damaged page is not noticed.

Within the goals of the spec (§15, 31 to 34), but for one: with a delta of 100 messages the
JavaScript thread stopped for up to 143 ms, four times over 100. Smaller batches on a small phone.

| ms unless it says otherwise | expo | op | op-plain |
|---|---|---|---|
| Filling, total | 63454.2 | 62335.7 | 49623 |
| — messages / conversations / bodies / words | 16142.2 / 6749.6 / 2607.1 / 37955.3 | 14661.4 / 4636.9 / 3110.4 / 39927 | 13259.5 / 5008.2 / 3714.2 / 27641.1 |
| — page of 500, p50 / p95 / max | 241.1 / 974.8 / 1447.8 | 225.8 / 885.5 / 2722.9 | 160.1 / 783.4 / 2154.2 |
| Opening again + list + counts | 35.8 + 21.3 + 207.5 | 24.4 + 6.2 + 91.1 | 18.7 + 5 + 144.8 |
| Page of the list, p50 / p95 / max | 37.9 / 45 / 48.9 | 13.4 / 15 / 31.3 | 10.9 / 14.2 / 35.2 |
| — with the JavaScript thread waiting | 11.5 / 15.1 / 29.1 | 4 / 8.2 / 12 | 3.1 / 6.6 / 8.7 |
| List without the table of conversations | 3102.4 | 1154.3 | 1156 |
| Delta of 100, p50 / p95 / max | 226.1 / 871.4 / 871.4 | 182.1 / 664.2 / 664.2 | 103.3 / 227.3 / 227.3 |
| — page of the list meanwhile | 18.1 / 95 / 142.8 | 6 / 12.8 / 112 | 4.7 / 80.1 / 98.2 |
| — JavaScript thread: longest pause, over 50, over 100 | 133.1, 20, 3 | 143, 20, 4 | 139.6, 20, 5 |
| Search: one word, with its accent | 75.1, then 7.1 / 11.4 / 11.4 (50 of 36443) | 30.3, then 5.4 / 5.8 / 5.8 (50 of 36443) | 22.8, then 7.3 / 10.4 / 10.4 (50 of 36443) |
| Search: the same, without it | 9.5, then 7.2 / 7.5 / 7.5 (50 of 36443) | 4.2, then 3.9 / 4.8 / 4.8 (50 of 36443) | 4.5, then 2.7 / 2.9 / 2.9 (50 of 36443) |
| Search: the same, in capitals | 7.3, then 7.2 / 8.8 / 8.8 (50 of 36443) | 3.2, then 3.1 / 4.4 / 4.4 (50 of 36443) | 3.8, then 2.9 / 3 / 3 (50 of 36443) |
| Search: ñ and ü | 23.8, then 10.8 / 11 / 11 (50 of 2147) | 16.1, then 6.6 / 7 / 7 (50 of 2147) | 7.1, then 4.2 / 4.4 / 4.4 (50 of 2147) |
| Search: beginning of a word | 45.3, then 27.2 / 29.7 / 29.7 (50 of 25312) | 44.3, then 24.3 / 27.3 / 27.3 (50 of 25312) | 33.6, then 21.6 / 22.8 / 22.8 (50 of 25312) |
| Search: two letters | 67.6, then 49 / 59.3 / 59.3 (50 of 46837) | 50.2, then 43.8 / 43.8 / 43.8 (50 of 46837) | 47.5, then 44.2 / 44.5 / 44.5 (50 of 46837) |
| Search: three words | 21.1, then 11.1 / 12 / 12 (50 of 3174) | 9.3, then 4.1 / 4.8 / 4.8 (50 of 3174) | 10, then 3.6 / 3.9 / 3.9 (50 of 3174) |
| Search: a person | 15.4, then 11 / 11.7 / 11.7 (50 of 6305) | 6.1, then 2.9 / 6.3 / 6.3 (50 of 6305) | 4.3, then 2.4 / 2.9 / 2.9 (50 of 6305) |
| Search: an address | 34.1, then 21.2 / 23.4 / 23.4 (50 of 371) | 28.7, then 10.7 / 11 / 11 (50 of 371) | 18.5, then 10.9 / 14.7 / 14.7 (50 of 371) |
| Search: in almost every message | 12, then 6.7 / 7.2 / 7.2 (50 of 78267) | 4.9, then 2.4 / 2.6 / 2.6 (50 of 78267) | 4.8, then 2.4 / 4 / 4 (50 of 78267) |
| Search: a rare word | 4.8, then 1.5 / 1.7 / 1.7 (0 of 0) | 2.6, then 0.8 / 0.9 / 0.9 (0 of 0) | 2.6, then 0.8 / 0.9 / 0.9 (0 of 0) |
| Search: in almost every message, by relevance | 1023.8 | 801.1 | 793.4 |
| 2,000 rows one by one | 1394.6 | 291.1 | 263.5 |
| 2,000 rows in one parameter | 314.1 | 262.3 | 238.2 |
| Checkpoint | 5.3 | 3 | 2.7 |
| File, MB | 151.4 | 151.4 | 144.2 |
| Memory of the app after filling / after searching, MB | 76 / 74 | 88 / 74 | 87 / 69 |
| Opening with a pass phrase | 782.2 | 793.5 | — |
