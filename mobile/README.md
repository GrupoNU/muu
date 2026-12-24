# Muu for phones

The Android and iOS app: React Native 0.88 on Expo SDK 58, with the New
Architecture. It shares its mail logic with the PWA through
[`@muu/core`](../packages/core/README.md) and talks standard JMAP to a Muu
server.

**In development.** It adds real accounts and reads, archives, deletes and
stars their mail, live while the app is open. It keeps no mail on the phone:
storage, writing, HTML messages and notifications arrive epic by epic, following
the [mobile plan](../docs/specs/L3-mobile-app-plan.md) (in Spanish). A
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
Android 7 (API 24) and iOS 16.4, and later.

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
| `src/live/` | The event stream, while the app is in front |
| `src/state/` | The mail store: accounts, views, lists, actions and undo. No React in it |
| `src/mail/`, `src/reader/` | The list with its menu and accounts; the conversation |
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

### How the demonstration works

`src/demo/server.ts` answers JMAP requests inside the app. The real client of
`@muu/core` talks to it through its `fetchImpl` option, so the screens and the
store do not know there is no network.

### Against a real server

`src/accounts/live.test.ts` signs in and handles mail on a server of yours, with
mailboxes made for it; the file says how to point it at one. To use such a server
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
- **No HTML and no WebView** until epic M8, which brings the three security
  layers the PWA has.
- **Every gesture is also an accessible action**, everything that can be pressed
  is at least 48 points, and text follows the system's size.
- **The company's colour goes through the palette** in `@muu/core`, which keeps
  it readable. `src/theme/tokens.test.ts` measures every pair.
- **Words live in `@muu/core`**: `i18n/strings.ts` when both clients say them,
  `i18n/mobileStrings.ts` when only the phone does.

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
own calls. `react-dom` is only a peer of the router's web half, and is pinned to
React's version so that `npm ci` accepts it.

| Package | Why |
|---|---|
| `expo-router`, `react-native-screens`, `react-native-safe-area-context`, `expo-linking`, `expo-constants` | Navigation on the system's own stack, with its back gestures. The last four are its requirements |
| `react-native-gesture-handler`, `react-native-reanimated`, `react-native-worklets` | Swiping a row and opening the menu without going through JavaScript on every frame, which a modest phone notices |
| `@shopify/flash-list` | Long lists that reuse their rows |
| `react-native-svg` | Icons and logos, sharp at any size and in any colour |
| `expo-localization` | The phone's languages and region |
| `expo-network` | Whether there is a connection |
| `expo-secure-store` | The tokens, in the Keychain or encrypted with the Android Keystore |
| `expo-web-browser` | The sign-in page in the system's own browser sheet, which the app cannot read |
| `expo-splash-screen`, `expo-status-bar`, `expo-navigation-bar`, `expo-system-ui` | The first frame, and the system's bars in both themes |
| `expo-dev-client` | Our own development build. Not in a release |
