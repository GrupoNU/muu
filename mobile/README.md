# Muu for phones

The Android and iOS app: React Native 0.88 on Expo SDK 58, with the New
Architecture. It shares its mail logic with the PWA through
[`@muu/core`](../packages/core/README.md) and talks standard JMAP to a Muu
server.

**In development.** It adds real accounts, reads their mail and puts it in
order, with undo, live while the app is open, with its design, images and attachments,
searches it, and writes, answers, passes on and schedules it. It keeps
the mail on the phone, encrypted, and works without a connection. On Android it can also
tell of new mail while it is closed, in a build that has where to get notices from. The iPhone
has only been tried in a simulator so far. The
[mobile plan](../docs/specs/L3-mobile-app-plan.md) (in Spanish) says what comes next. A
demonstration with invented mail is one tap away on the first screen, and later
in Settings.

The server needs `MUU_OAUTH=1` ([deploy/README.md](../deploy/README.md)).

## What you need

| | |
|---|---|
| Node | 22.18 or later (`node --version`) |
| Android | JDK 17, and an Android SDK with platform 37, build tools 37.0.0, NDK 27.1.12297006 and CMake 3.22.1. Android Studio installs them all |
| iOS | A Mac with Xcode 26.4 or later |

Set `JAVA_HOME` to the JDK and `ANDROID_HOME` to the SDK. The app runs on
Android 7 (API 24) and iOS 16.7, and later.

## Run it

```sh
cd mobile
npm ci
npm run android   # or: npm run ios
```

That generates the native project, builds a development version of the app and
starts Metro. After that, `npm start` is enough until native code changes. This
is our own development build: Expo Go cannot run it.

To get an APK to install on any Android phone:

```sh
npm run apk                        # 32 and 64 bit phones
npm run apk -- --abi arm64-v8a     # faster: only one kind
```

It is a release build signed with a debug key made on your machine, so no store
accepts it. The script uses little memory on purpose and downloads no SDK
packages. If you have another Android platform than 37, name it with
`MUU_ANDROID_COMPILE_SDK=36`.

On Windows the C++ build runs into the 260 character limit of a path unless the
checkout is near the drive's root. Give it a short folder of its own:
`MUU_CXX_DIR=C:\cxx`.

## Check it

```sh
npm run typecheck
npm run lint
npm test
npm run licenses:check
```

After changing a dependency, run `npm run licenses`: it rewrites the list the
app shows in "Components by others", and stops at a license the AGPL cannot
take in.

## Where things are

| Path | Contents |
|---|---|
| `app.config.ts` | The native projects, as configuration. `android/` and `ios/` are generated from it and never edited or committed |
| `src/app/` | One file per screen (Expo Router) |
| `src/accounts/` | Adding an account, its session, what can go wrong, taking it off the phone |
| `src/device/`, `modules/muu-device/` | The key in the phone's security chip, the keychain, SRV records. The module is ours, in Kotlin and Swift |
| `src/store/`, `modules/muu-store/` | The folders, keys and databases of what is kept on the phone: the mail, what somebody is writing, and what was done and its server does not have |
| `src/push/`, `modules/muu-push/` | Notices with the app closed: subscribing, and what is done from them. The module opens and shows them, without JavaScript. In Kotlin and Swift |
| `src/live/` | The event stream, while the app is in front |
| `src/state/` | The mail store: accounts, views, lists, actions and undo. No React in it |
| `src/mail/`, `src/reader/` | The list with its menu and accounts; the conversation. `useTriage.tsx` has everything that can be done to conversations, for every screen |
| `src/search/`, `src/state/search.ts` | Suggestions, filters, marks, and what a search says when it finds nothing; what a search asks a server for |
| `src/settings/` | What is set on this phone, for every account, and the last searches of each one |
| `src/reader/html/`, `modules/muu-mail/` | The HTML of a message: cleaning it, its document, and the WebView with nothing in it. In Kotlin and Swift |
| `src/compose/`, `modules/muu-write/` | Writing and sending. The native half has the text field with styles, the system's pickers, the uploads, the encrypted drafts and the door for other apps. In Kotlin and Swift |
| `src/keyboard/`, `modules/muu-keys/` | The keys of an external keyboard. In Kotlin only, so far |
| `modules/ios-test/` | An Xcode project that tries the Swift of the modules without React Native, and uses the app in a simulator |
| `src/ui/`, `src/theme/` | Components, icons, colours and text sizes |
| `src/demo/` | The invented mail, and the JMAP server in memory that serves it |
| `src/net/` | The platform's `fetch`, adapted to what `@muu/core` expects |

### How an account works

The wire is [app-sign-in-contract.md](../docs/specs/app-sign-in-contract.md), and
the protocol is in `@muu/core` (`signin/`). In the app:

- `accounts/signIns.ts` has every sign-in of the phone: adding, renewing, ending,
  erasing. Its rules matter more than its code. Only `invalid_grant`, or
  `sessionRevoked` on a request, ends a session: a network that fails never does.
  Only `wipe: true` erases, apart from the person removing the account. New
  tokens are read back from the phone before they are used, and one renewal runs
  at a time.
- `accounts/records.ts` says what is stored and where. No password ever is.
- `accounts/mailroom.ts` keeps the mail store showing the sign-ins there are.
- On a phone with little memory the system closes the app behind the browser. The
  sign-in is stored before the page opens and goes on when it answers.

### What is kept, and what erases it

[L2-mobile-store.md](../docs/specs/L2-mobile-store.md) is the design.
`SignIns.keepMail` makes what keeps the mail, and `MailProvider` puts it in front of the servers. With a server that
does not say exactly what changes the mail is not kept.

- **What somebody was writing is erased by an order and by nothing else**: `wipe: true` from
  its server, the person, or the terms the person was told. A key, a record or an account that
  is missing *sets it aside*, by renaming its folder. `StoreFolders.kt` does it, and
  `src/store/keeper.ts` decides it.
- **An order is on the disk before the first thing goes.** `EraseFirst` finishes it when the
  process starts, before anything else of the app.
- **What is outside of the stores does not wait for them**: tokens, keys and copied files are gone
  five seconds after an order, although the Keystore never answers. Nothing says that it is done
  until all of it is, and the next start finishes.
- **A call that fails decides nothing.** `Stores` never answers "none" for "I cannot say".

- **The text of a message is kept as the server gave it, and never cleaned.** Whatever gives one says
  so, and there is one way to the screen: `useMailDocument.ts`, that cleans it each time.
- **What a message brought is sealed** (`SealedFiles.kt`), and in clear only where another app or the
  WebView takes it from (`MailFiles`), for a while.

- **What fails in the stores never stops the app.** With a connection it goes on as on a phone that keeps
  nothing: a store that does not open, a Keystore that never answers, a full disk. Only damage seen twice
  erases a copy, and only an order erases what somebody wrote (`src/state/badDays.test.ts`).

The rules of the folders have tests with a disk that stops at each step, as when the app is
closed and as when the power goes, and a script that breaks them one by one. Then, on a phone:

```sh
gradle -p modules/muu-store/jvm-test test          # or android/gradlew
node modules/muu-store/jvm-test/mutate.mjs         # breaks each rule, and expects to be caught
node modules/muu-store/android-test/run.mjs        # the real Keystore; kills the process at each step
```

`tools/store-check` puts the library to the test inside the app, with invented data, on an
emulator that can be thrown away:

```sh
EXPO_PUBLIC_MUU_STORE_CHECK=1 npm run apk -- --abi x86_64
node tools/store-check/run.mjs --serial emulator-5554
```

`tools/kept-check` is a Muu with invented mail, for the app itself: what it does without a connection,
when it is closed halfway and when the disk is full is seen from the other side.

```sh
MUU_KEPT_LISTEN=8099 npx jest tools/kept-check     # says what to ask it, at the top of the file
MUU_OPEN_BUILD=1 MUU_CLIENT_NAME="Test build" EXPO_PUBLIC_MUU_TEST_TUNNEL="mail.example.com=8099" npm run apk -- --abi x86_64
adb -s emulator-5554 reverse tcp:8099 tcp:8099
```

As a real server does, it keeps the name "Muu" for the published app, and refuses it to any other: a
build with an app id of its own needs another `MUU_CLIENT_NAME`. `MUU_KEPT_COUNT=100000` is a
full mailbox, and `MUU_KEPT_LARGE=100` puts a file of 100 MB in the newest message.

Sign in with `ana@example.com`. Airplane mode does not cut `adb reverse`: take it off too
(`adb reverse --remove tcp:8099`). That build can be looked into with `run-as`, so it is for nobody's mail: `OPEN-not-for-real-mail` is in the
name of its file, and it says so on the screen.

`tools/speed-check` says how fast the app is on a phone: from the tap to the list, the frames while it
scrolls, and a search. It takes two minutes, on the same server and the same kind of build, **without
`MUU_OPEN_BUILD`**:

```sh
MUU_KEPT_LISTEN=8099 MUU_KEPT_COUNT=100000 npx jest tools/kept-check
MUU_CLIENT_NAME="Test build" EXPO_PUBLIC_MUU_TEST_TUNNEL="mail.example.com=8099" npm run apk -- --abi armeabi-v7a
adb -s <serial> reverse tcp:8099 tcp:8099          # install it, sign in with ana@example.com, and then:
node tools/speed-check/run.mjs --serial <serial>
node tools/speed-check/run.mjs --serial <serial> --only search --offline
curl http://127.0.0.1:8099/check/pace              # how the first download goes
```

**Never measure a build that can be debugged**, which is what `MUU_OPEN_BUILD` makes. Android checks
each call between its two languages in it, and compiles almost nothing ahead: on one same emulator it
took four times as long to start. The other one can be looked into with the system's profilers
(`simpleperf record --app`, `atrace -a`), that do not slow it down.

What keeps it fast, and is easy to undo without noticing:

- **A module runs when something of it is first used** (`metro.config.js`). A screen, and what it
  imports, costs nothing until it opens. What has to run at the start is imported without a name.
- **What the phone has to say is asked for before the first screen** (`accounts/first.ts`,
  `PhoneMail.begin`), because it answers while that one is being made.
- **A row of the list is drawn with what changed**: a stable function for each thing that can be done, a
  gesture that is made once for each view and not for each conversation (`SwipeRow.tsx`), and no
  `Intl` of its own (`formatDate` of `@muu/core`).
- **Whoever works on the thread of the screen gives way by the clock, and not after each thing**: a timer
  of zero waits for the next frame.

The library of the databases is in `src/store/opSqlite.ts` and nowhere else. `npm ci` changes
two places of its native code (`tools/patch-native.mjs`), so that no database can load code,
and OpenSSL, which encrypts, is one file by its checksum (`tools/openssl.json`). Both are looked
at again in what was built: `db.ts` opens nothing where SQL can load code, and `npm run apk`
keeps no APK whose `libcrypto.so` loads anything else than that file does. To change
either version, look at what changed first; then the checksums are the ones of Maven Central.

### How the demonstration works

`src/demo/server.ts` answers JMAP requests inside the app. The real client of
`@muu/core` talks to it through its `fetchImpl` option, so the screens and the
store do not know there is no network.

### How an action works

[L2-mobile-list.md](../docs/specs/L2-mobile-list.md) is the design. A verb becomes
*wishes* (`@muu/core/mail/wishes`): which messages, the ones the person saw, and how
they have to end up. They are painted at once, and `src/state/source.ts` asks the server
for them, in order, and again when no answer comes: asking twice gives the same, except for
erasing, that is asked for once and only from Trash, and for waking what was snoozed.
What the server refuses goes back to how it was. When nobody answers, nobody knows, and
the bar at the bottom says that and nothing else; what was acted on is read again. The
same bar takes back what was done. A new verb needs its line in `wishesFor`, `withWish` and
`inverseOf`, and in `VERBS`: the gestures, the menus and the actions for a screen reader
come from there.

With the mail kept on the phone (`src/state/keptMail.ts`) a wish waits in
`own.db` until its server has it (`src/store/wishes.ts`), also with the app closed, and is
painted over what the phone shows until then. *What building S5 changed* in
[L2-mobile-store.md](../docs/specs/L2-mobile-store.md) has the rules.

### How a search works

[L2-mobile-search.md](../docs/specs/L2-mobile-search.md) is the design. The text of the
box is the whole search: a filter only writes its operator there. A search is a view of the
list, and what was on the list waits in `MailState.behind`: the screen under the search goes
on drawing that. **What somebody looks for is private.** It is in the body of a request, in
memory, and in the encrypted storage of the phone, by sign-in. Never put it in a route, in a
log or in the text of an error. When the server does not answer, the mail kept on the phone does
(`src/state/foundHere.ts`, `src/store/question.ts`), and says what it looked through.
What was typed is only ever a value in SQL, and between quotes in the language of FTS5.

### How a message is drawn

The HTML of a message was written by a stranger who may have read this. Three
layers, as in the PWA, and each one assumes that the others failed:

1. **The server** sanitizes every HTML body it serves (`internal/mailhtml`).
2. **`src/reader/html/sanitize.ts`** does it again with the same policy, over
   [parse5](https://github.com/inikulin/parse5), and writes the result from the
   tree. The rules for links and images are the PWA's own
   (`@muu/core/mail/html/elementRules`), and it has to pass the PWA's corpus of
   attacks.
3. **`MailWebView.kt`** shows the document `src/reader/html/document.ts` wrote:

| | |
|---|---|
| JavaScript | Off, and `sandbox` in the policy header |
| Network | None. `blockNetworkLoads`, the policy, and every request answered by the app with the document, an image, or a 403 |
| Images | The document has `https://image.invalid/3`. The app knows which one that is, and gets it from the image proxy of the account's server, or from a part of the message. Neither the sender's address nor the signed one is in the document |
| Files, cookies, storage, cache | Off |
| Links | The WebView never leaves its document. A tap reaches `MailHtml.tsx`, which opens web, and telephone addresses in another app, begins a message to a mail address, and nothing else. When the text of a link shows another host than the one it goes to, it says so and asks. The other app is not told where the link was |
| Anything that does not close | Nothing is drawn, and the message is shown as text |

An image that would be one or two points, or hidden, is not asked for at all.
Images show by themselves when the domain of the message confirms it (DMARC, read
by `@muu/core/mail/senderCheck`) and the account does not prefer to be asked.
Otherwise they wait for a tap, and in Spam they never load. Before one reaches
the WebView, its size is read from its header (`ImageSize.kt`): 17 million pixels
at most, and 50 million for a whole message.

**Under Chromium 117 there is only text.** A message brings its images, and the
WebP decoder of the WebViews before that one could be taken over by one
(CVE-2023-4863). Every Android this app runs on can have a newer WebView: the last
one for Android 7 is 119.

An attached page, SVG or certificate is shared and never opened: a browser would
run what a stranger wrote. `@muu/core/mail/openingFiles` lists what is opened, and
`OpenableFiles.kt`, that holds the same list, decides.

Mail is written for a page 600 pixels wide. Fixed widths give way so that the
text keeps its size, and what still does not fit, such as a table of twelve
columns, makes the page smaller, down to half, and then scrolls sideways. On a
dark screen every colour of the message moves to a range where any text reads on
any ground (`@muu/core/mail/html/darkColors`).

A WebView costs tens of megabytes. Only the three open messages nearest to the
screen have one (`nearness.ts`), and messages without HTML never do.

**What a message brings is in clear while it is used**: the WebView and other apps take it from
`cacheDir/mail`. The pictures go when the conversation is left, everything goes when the process
starts, before any JavaScript, and what is older than an hour goes as the app leaves the screen
and as it comes back. One thing stays, for an hour: a file lent to another app. Android closes
this app to make room for the viewer, and the viewer's question for the file is what starts it
again, so cleaning everything then would take the file away from who was about to open it.
`ClearFiles.kt` has the rule, and `gradle -p modules/muu-mail/jvm-test test` its tests.

`modules/muu-mail/android-test/` attacks the real WebView of a phone or an
emulator, with no sanitizer in the way:

```sh
node modules/muu-mail/android-test/run.mjs
node modules/muu-mail/android-test/run.mjs --mutate   # opens each barrier, and expects to be caught
```

Run both after touching `modules/muu-mail/`, on Android 7 (its WebView is from
2016) and on a recent one. It answers what no document does for sure: a `<meta>`
policy does apply in a WebView, in both.

**Which address reader?** Every rule about links and images rests on `URL`. In the
app it is the one of `whatwg-url-minimum`, that Expo installs over React Native's
incomplete one, and Hermes runs it. `tools/engine-check/` holds eleven hundred
hostile addresses. `npm test` compares what our rules make of them with that class
and with Node's. To ask a phone's own engine, after a change of Expo or of React
Native:

```sh
EXPO_PUBLIC_MUU_ENGINE_CHECK=1 npm run apk   # install it and open it
adb logcat -d -s ReactNativeJS:V > engine.log
MUU_ENGINE_LOG=$PWD/engine.log npx jest tools/engine-check
```

**A very long message** arrives cut at 512 KB for each part, and the reader shows
its beginning, and says so before it.

**On iOS** it is `MailWebView.swift`, with the same rules and WebKit's own ways to say them:

| | |
|---|---|
| JavaScript | Off in the settings and again for each page, and `sandbox` in the policy header |
| Network | None. The document and its images go under a scheme that only the app answers (`muu-mail://`), a list of rules inside WebKit blocks every other address, and the policy says it a third time. Without the list nothing is loaded |
| Cookies, storage | A store in memory for each view, that takes no cookie |
| Links | The delegate cancels every step out of the document. Holding or dragging a link does nothing |
| The decoder of WebP | The app does not run under iOS 16.7. Before 16.6.1 a picture could take over the reader, and also the viewer that opens attachments (CVE-2023-41064) |

The document is the same text for both systems: `MailWebView.swift` puts the app's scheme where it
says `https://image.invalid/`, because WebKit never hands over the requests of `https`. iOS takes the
renderer away from an app that is behind when memory is short, so the first time it dies the
message is drawn again, and the second it is shown as text. Files are opened by the system's viewer,
inside the app, and shared with its sheet. The viewer goes by the name: a file whose ending says nothing is
only shared.

### How a message is sent

`src/compose/writing.ts` has every message being written on the phone, until the
server has it for good. The screens only show it and change it. Its rules matter
more than its code:

- **Nothing is sent twice.** Sending is two steps that can each be asked about
  (`@muu/core/mail/delivery`). The message is made in Drafts under a Message-ID
  that this phone chose, and stored, before asking. Then it is submitted on the
  condition (`ifInState`) that nothing was submitted since the server was asked
  whether this one had been. After a lost answer, or the app closed by the system,
  the same steps find out what there is and go on from there. A message on the
  server is submitted at most once: what was called back is made again, under a new
  Message-ID. The server itself refuses a second submission, of the same email or of
  another one with the same Message-ID, so a phone whose storage went back to before
  a message was sent does not send it twice.
- **An id is not a message.** A server restored from a backup gives its numbers out
  again. Whatever was written down is only submitted, called back or thrown away
  after seeing that it carries the Message-ID it was made under.
- **Each step is on the phone before it is asked for.** `Sending` in
  `src/compose/draft.ts` lists them. A new one has to say what may have happened
  when it is found there later.
- **Nothing written is lost.** Each change is stored in under half a second, and
  at once when the app leaves the screen. A draft leaves the phone when the server
  accepted the message, or when the person throws it away.
- **What is not known is said.** "Sent" is the server's word. Without it, the
  screen says that it does not know.
- **A draft belongs to one account**, by its full name, and goes with it: when the
  account is removed or erased from afar, its folder and its key go, and nothing
  can write there again. When the same person enters again, it is theirs again,
  once the old session said that there was no order to erase it.
- **It is in `own.db` of that account** (`src/compose/ownDrafts.ts`), and only the
  keeper opens it (`src/store/keeper.ts`): a database opened after an order would
  make its folder again. A draft that a database does not take is marked as not
  stored, and nothing is asked of the server for it.
- **Only an order erases it.** Whatever is only deduced, such as an account that is not
  listed or a key that is missing, sets it aside. The first screen says so, and only
  somebody with a session of the same mailbox can see what it is.
- **The time to undo, and the date of a scheduled message, are the server's.** The
  clock of the phone only decides how long the button is on the screen. But it is on
  that clock that a date is chosen. When it is two minutes or more from the
  server's, a message with a date is not submitted and the person is told why: it
  would leave at another hour, and one that leaves early cannot be called back.
  "Scheduled" is only said of the date that the server answers.

An answer begins from `Reading.original`, that gives a message whole or not at all: from the phone
when it has all of it, also without a connection (L2-mobile-store.md §8.6).

What is written is text with marks (`richText.ts`), never HTML: the field reads no
markup, and the HTML that is sent is written here, from escaped text and a fixed
set of tags. The quoted message is not edited. It goes as it came, through
`sanitizeForSending`, the same sanitizer as the reader's, without what is only for
this screen and without the images that tell on the reader; it can be looked at,
in the same `MailHtml`, or left out.

No permission is asked for. Photos and files come through the system's pickers,
which give what the person chose and nothing else, and a picture through the
camera app, that leaves it in a file of ours, in a folder with nothing else.

**The position is taken out of a photo.** It is overwritten in our copy, before it
goes up, and nothing else of the file changes (`photoPlace.ts` says how, for JPEG,
HEIC, PNG and WebP). The person's file is never touched. When it may still be there,
because the photo is of another kind, is written in a way that is not understood, or
could not be looked at whole, its card says so. Of a video the same is done with the
places where phones write it, that is what the picker of Android does by itself and the one of iOS
does not; one that keeps a position for each moment is left as it is, and its card says so. What this does not look for is the name of a place that somebody
wrote in the photo, a city or a country, as photo editors let them do. The files of
a message that is passed on go as they came.

**On iOS** the field is `WritingField.swift`, over the system's own text view. Two things are not as on
Android. The camera does ask for permission, because there is no camera app to ask for a photo: iOS
shows our reason the first time. And an upload gets about half a minute more when the app leaves the
screen, and not as long as it takes: then it waits and begins again.

### Notifications

[L2-push.md](../docs/specs/L2-push.md) is the design (in Spanish); §6.10 says how this half of
it was built. A server seals each notice for one phone, a relay hands it to Google, and
Google to the phone. Neither can read it.

- **The module shows, without the app** (`modules/muu-push`). `core/` has the rules, without
  Android in them: whose a notice is, what was shown already, what a stranger may write on a
  lock screen. What cannot be opened says "New mail" and nothing else.
- **The app subscribes, and does** (`src/push/`). `pusher.ts` keeps one subscription for each
  sign-in. `acts.ts` does what somebody did from a notice, **in the same engine and through the same
  `PhoneMail` as the screens**, whether there are any or not. Never make another one of those: each
  would send what waits.
- **A subscription ends at 90 days and is renewed from day 30 on.** On Android also when nothing arrives
  and nobody opens the app: `RenewJob` looks at the date once a day, and starts the app only when it came.
- **Nothing happens until the person says yes**: no name is asked of Google and no relay is told.
- **Never the text of a message**, nor a sender or a subject on the disk or in a log.

A plain build has none of it, nor anything of Google's. For one that does:

| Variable | What it does |
|---|---|
| `MUU_PUSH_RELAY` | The relay ([deploy/relay](../deploy/relay/README.md)) that serves this app id: `https://relay.example.com` |
| `MUU_GOOGLE_SERVICES` | The file of the Firebase project, for this app id. Default: `google-services.json` here, that git ignores. It is not the service account, which is a secret and goes to the relay |
| `MUU_PUSH_DOOR` | Test builds: `adb` can put a notice in, and without a Firebase project the phone gets an invented name. Gradle makes no other build with it: only one that can be debugged, that no store takes |
| `MUU_PUSH_APNS` | The relay has Apple's keys for this app id. The iPhone app gets its extension and its permissions, and asks for no file of Firebase |

`com.google.firebase:firebase-messaging` comes in only with Google's file. It brings libraries of Google Play
services that are **not free software**: whoever distributes that build needs the additional
permission of the license. `tools/withPush.js` turns off everything Firebase does by itself.

The rules have tests, and a script that breaks them one by one:

```sh
gradle -p modules/muu-push/jvm-test test
node modules/muu-push/jvm-test/mutate.mjs
```

**On iOS** it is another program that shows them, `MuuNotices`: iOS runs it when a notice arrives, without the
app. `ios/core` is the same rules in Swift and what both programs have, `ios/service` is only that one's, and
`ios/app` only the app's. Tests: `PushTests` and `NoticesTests` in `modules/ios-test`. What they share is a
decision (L2-push.md §6.11): a change there is one to look at.

`tools/push-check` is a server with invented mail that sends notices, and a relay, for an emulator.
Instead of Google, `run.mjs` puts them in through the door:

```sh
MUU_PUSH_LISTEN=8097 npx jest tools/push-check     # says what to ask it, at the top of the file
MUU_PUSH_DOOR=1 MUU_PUSH_RELAY=https://relay.example.com EXPO_PUBLIC_MUU_TEST_TUNNEL="mail.example.com=8097,relay.example.com=8097" npm run apk -- --abi x86_64
adb -s emulator-5554 reverse tcp:8097 tcp:8097
node tools/push-check/run.mjs --serial emulator-5554
curl "http://127.0.0.1:8097/check/arrive?from=Bea&subject=Hola"
```

For a simulator of Xcode, `run.mjs --simulator <its id>` puts them in with `xcrun simctl push`, and the build
needs `MUU_PUSH_APNS=1` and no door. **No simulator runs the extension for those**, and in CI the silent ones do
not reach the app either: what is on the screen is what iOS says by itself. With the app in front, the app opens
it and shows it with the same code (`NoticesTest`). The extension and the silent ones are tried in
`NoticesTests`, where the test takes the place of iOS.

### What other apps can ask

The app is offered for `mailto:` links and in the share sheet. **Any app of the phone can use
that door, and any page through the browser**, so what comes through it is a stranger's:

- **It only ever becomes a draft.** Nothing that comes from outside sends, and the composer
  shows all of it, hidden copies too.
- `DoorActivity.kt` is the only screen that reads what others say. It is apart from the app's
  own, and `+native-intent.tsx` opens no screen for an address from outside.
- `door/Request.kt` takes the words and the files, and no more of each than fits. A file is
  taken only as `content://`, when the sender lent it with this request (Android checks that it
  could), and never when the address is of this same app: another app would make it attach its
  own keys or somebody's mail. A link brings no files.
- `@muu/core/mail/mailto` reads the words: To, Cc, Bcc, subject and body, each header in one
  line, and addresses without the names that they came with.
- `Arrivals.kt` copies the files at once, with a limit of size, and keeps the words sealed:
  they wait for somebody to sign in, or for the app to be opened again after Android closed
  it. Five wait at most, and a day at most; when one more is not taken, the app says so. Each
  request has its own time for all its files (`door/Turn.kt`), so an app that never gives
  what it lends holds up nobody else's.
- **What waits goes** with the last account of the phone, and with an order to erase.
- `src/compose/arrivals.ts` makes one draft of each, with the same name as what came, so that
  the one that was left halfway is found and never made twice. It leaves the list only when its
  draft is on the disk, and the draft says that it began outside. A message does not leave
  before its files are here, and what could not be taken is said.

```sh
gradle -p modules/muu-write/jvm-test test          # or android/gradlew
MUU_SHARE_LISTEN=8101,8102 npx jest tools/test-tunnel   # invented mail for an emulator
node modules/muu-write/android-test/run.mjs        # another app, that asks for what it should not
```

**On iOS** the links come in by `Arrivals.swift`: the same list, with the same limits. Until Apple gives a
permission this app cannot be the phone's mail app, and iOS opens the links with the one that is. What the
share sheet takes comes in there too, but another program takes it (`ios/share`, `MuuShare`), that iOS runs
without the app. `ios/door` is what both have: a folder where that one can put things and that only the app
can read (L2-mobile-store.md, §12.4). iOS lets no share sheet open its app, so the person does.

### What is set, and where

What the webmail has is the account's, and it is the same one here: `setPreference` writes it on
the server. Of the phone are the gestures, what a row does when it is removed, the theme and the
density (canon 08, §14 and decision 20): the webmail's theme starts light, and the phone's
follows its system. The signature is the account's until somebody writes one for the phone.

### The keys of an external keyboard

The table is the webmail's, `@muu/core/keyboard/shortcuts`, with its preference. Android gives
`MuuKeysModule.kt` each key before anybody, and it passes on to JavaScript only the ones that
nothing on the screen wanted: never while somebody writes, except Ctrl with Enter and the two
of the copies. Arrows, Tab and Escape stay the system's: that is how people without a finger
on the screen go from one thing to another. `useKeys` answers for the screen in front.

### Against a real server

`src/accounts/live.test.ts` signs in and handles mail on a server of yours, with
mailboxes made for it, and `src/compose/live.test.ts` writes from one to the other
and counts what arrives, with requests lost at every step. `src/test/live.ts` says
how to point them at one. `tools/livegate` raises a whole Mailcow for it. To use such a server
from a phone when it has no public name, make a test build:

```sh
EXPO_PUBLIC_MUU_TEST_TUNNEL=mail.example.com=8443 npm run apk
adb reverse tcp:8443 tcp:8443   # and an edge listening there, on plain HTTP
```

`tools/test-tunnel/wire.ts` explains it. No other build contains that code.

### Rules worth knowing before a change

- **A sign-in is not an account.** One sign-in can open several accounts. Use
  `AccountKey` (server, sign-in and account id) to name one.
- **A code from the server may be new.** Read it with `readCode`, and give
  "unknown" its own words: neither success nor failure.
- **The app never asks for a password.** People sign in on their own server's
  page.
- **HTML only through `MailHtml`**, and no other WebView. See "How a message is
  drawn" before touching any of it.
- **Every gesture is also an accessible action**, everything that can be pressed
  is at least 48 points, and text follows the system's size.
- **The company's colour goes through the palette** in `@muu/core`, which keeps
  it readable. `src/theme/tokens.test.ts` measures every pair.
- **Words live in `@muu/core`**: `i18n/strings.ts` when both clients say them,
  `i18n/mobileStrings.ts` when only the phone does.

### On an iPhone

`.github/workflows/ios.yml` builds the app for the simulator and uses it there, on GitHub's own
Macs, that are free for a public repository. It leaves pictures, logs and the app itself for a few
days. On a Mac of yours, with a simulator open:

```sh
xcodebuild test -project modules/ios-test/MuuTests.xcodeproj -scheme Unit \
  -destination "platform=iOS Simulator,name=iPhone 17"
sh modules/ios-test/use.sh <simulator> DemonstrationTest   # the app has to be installed in it
```

`use.sh` leaves a folder `seen-…` with what was on the screen. When the app
took too long with a letter, it also has where every thread of the app was (`stalls.py`).

- **What does something has no Expo in it**: `device/`, `reader/`, `writing/` and `folder/` inside each
  module's `ios/`. The files around them only hand things to JavaScript. That is what `Unit` compiles.
- **`StoreFolders.swift` is `StoreFolders.kt`, step by step**, and so are its tests. A change in one is a
  change in both: the order of the steps is what loses nothing when a phone stops halfway.
- **The Keychain outlives the app.** Each module erases, as the first start of a new installation
  begins, the keys a former one left (`FormerInstallation`).
- **Nothing goes into a backup**: keys are of this phone only, and the folders are marked. What is in them
  is closed until the phone is unlocked for the first time after it starts.
- **The network leaves nothing on the disk**: `PrivateNetwork.settings()` is for every session, and
  `NetworkStart` gives it to Expo's `fetch`, that would keep answers and cookies. CI answers with both.
- SQLCipher encrypts with Apple's CommonCrypto (`tools/patch-native.mjs`), and not with OpenSSL. `db.ts`
  opens nothing where it says another thing, and CI looks for the invented mail in everything that the app
  left on the disk (`tools/clearOnDisk.js`), after putting there a database in clear that it has to find.
- **The keys of the stores are closed with one of the Secure Enclave** (`SealingKeys`), that has no keys of
  that kind. One that cannot be opened loses no writing: §12.3 of L2-mobile-store.md.
- A simulator has no Secure Enclave, takes no photo, and closes no file when it is locked. Those need an iPhone.

- **Two more programs go inside the app**, for the notices and for the share sheet. `tools/withExtensions.js`
  adds them to the project that `prebuild` makes. Each one has an App Group with the app that the other has not,
  and no key nor code of the mail. For a signed build each needs an identifier and a profile with its group;
  EAS makes them from `extra.eas`, that `app.config.ts` writes.

**What it does not have yet.**

- *The keys of an external keyboard* (`modules/muu-keys`). Without them the settings do not offer them.
- *To be the mail app of the phone.* Apple has to grant `com.apple.developer.mail-client`, on request.

`eas.json` has the profiles for signed builds. It names no account: whoever publishes adds theirs.

## Build settings

| Variable | What it does |
|---|---|
| `MUU_APP_ID` | The application id. The committed `com.example.muu` is a placeholder: an id can never change once an app is published, so the publisher supplies it at build time |
| `MUU_APP_NAME` | The app's name. Default: Muu |
| `MUU_CLIENT_NAME` | What the app calls itself to a server, which shows it on the sign-in page. Default: the app's name, or "Test build" with the placeholder id: servers keep the name "Muu" for the published app |
| `MUU_SOURCE_URL` | The repository "About" links to. If you distribute a modified app, point it at your source: the AGPL asks for it |
| `MUU_COMMIT` | The commit "About" links to, when building without git |

## Dependencies

Expo's own modules and React Native's basics, all MIT. For the key there is no
package: none that is maintained makes one P-256 key per sign-in in StrongBox or
the Secure Enclave and signs with it without also asking for a fingerprint or
bringing its own protocol, and what is needed is a hundred lines of each system's
own calls. The WebView is ours too. `react-native-webview` is a way to bring a web
page into an app, with its scripts, its files and its downloads, and when
JavaScript is slow to say whether a link may be followed, it follows it. What a
message needs is what is left after taking all that away. Writing has no package either
(`modules/muu-write`): the pickers of Expo ask for the camera, the microphone and
all the photos, and the rich text fields there are read HTML. What it uses,
OkHttp and `androidx.activity`, React Native brings already. `react-dom` is only a peer of the router's web half, and is pinned to
React's version so that `npm ci` accepts it.

| Package | Why |
|---|---|
| `expo-router`, `react-native-screens`, `react-native-safe-area-context`, `expo-linking`, `expo-constants` | Navigation on the system's own stack, with its back gestures. The last four are its requirements |
| `react-native-gesture-handler`, `react-native-reanimated`, `react-native-worklets` | Swiping a row and opening the menu without going through JavaScript on every frame, which a modest phone notices |
| `@shopify/flash-list` | Long lists that reuse their rows |
| `react-native-svg` | Icons and logos, sharp at any size and in any colour |
| `expo-localization` | The phone's languages and region |
| `parse5` | The HTML parser of the sanitizer: the standard's algorithm, the same one a browser runs. MIT, with `entities` (BSD-2-Clause) |
| `com.google.firebase:firebase-messaging` (Gradle, and only in a build with notices) | Google hands notices to an Android phone through it and nothing else. Without the part that measures people. The one that reports deliveries comes with it, and is off |
| `@op-engineering/op-sqlite` | SQLite with SQLCipher, for the mail that is kept. MIT; it brings SQLCipher (BSD-3-Clause) and OpenSSL (Apache-2.0) |
| `expo-network` | Whether there is a connection |
| `expo-secure-store` | The tokens, in the Keychain or encrypted with the Android Keystore |
| `expo-web-browser` | The sign-in page in the system's own browser sheet, which the app cannot read |
| `expo-splash-screen`, `expo-status-bar`, `expo-navigation-bar`, `expo-system-ui` | The first frame, and the system's bars in both themes |
| `expo-dev-client` | Our own development build. Not in a release |
