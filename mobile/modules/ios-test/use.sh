#!/bin/sh
# Uses the app that is installed in a simulator: sh use.sh <simulator> <DemonstrationTest or KeptTest>
# With a third argument, so many times, and until the first one that fails. All of them with EVERY=1.
set -u
here=$(cd "$(dirname "$0")" && pwd)
out=${RUNNER_TEMP:-/tmp}
result="$out/$(echo "$2" | tr / -).xcresult"
log="$out/$(echo "$2" | tr / -).log"
rm -rf "$result"
seen="$out/seen-$(echo "$2" | tr / -)"
mkdir -p "$seen"
touch "$seen/started"
# What was on the screen, also when a test never ends.
(n=100; while sleep 10; do
  n=$((n + 1))
  xcrun simctl io "$1" screenshot --type=jpeg "$seen/$n.jpg" > /dev/null 2>&1
done) &
camera=$!
# Who got each touch, that the system only says to who is listening.
xcrun simctl spawn "$1" log stream --level debug --predicate \
  'process IN {"Muu", "Host"} AND subsystem == "com.apple.UIKit" AND (category CONTAINS[c] "gesture" OR category CONTAINS[c] "touch" OR category CONTAINS[c] "event" OR category CONTAINS[c] "responder")' \
  > "$seen/touches.log" 2>&1 &
listener=$!
python3 "$here/stalls.py" "$seen" > "$seen/stalls.log" 2>&1 &
watcher=$!
trap 'kill $camera $listener $watcher' EXIT
xcodebuild test -project "$here/MuuTests.xcodeproj" -scheme App -destination "id=$1" -only-testing "App/$2" \
  ${3:+-test-iterations "$3"} $([ -z "${3:-}" ] || [ -n "${EVERY:-}" ] || echo -run-tests-until-failure) -test-timeouts-enabled YES -maximum-test-execution-time-allowance 240 \
  -derivedDataPath "$out/derived-tests" -resultBundlePath "$result" > "$log" 2>&1
grep -E "error:|Test Case.*(passed|failed|skipped)|Executed|\*\* " "$log" | cut -c1-400
if grep -q "\*\* TEST SUCCEEDED \*\*" "$log"; then
  rm -f "$seen/touches.log"
  exit 0
fi
# The keyboard belongs to the system, and is drawn by other processes: which of them stopped, and what they said.
find ~/Library/Logs/DiagnosticReports -type f -newer "$seen/started" -exec cp {} "$seen/" \; 2> /dev/null
xcrun simctl spawn "$1" log show --last 6m --info --predicate \
  'process IN {"kbd", "InputUI", "TextInputUI"} OR (process IN {"Muu", "Host", "SpringBoard"} AND (category CONTAINS[c] "keyboard" OR category CONTAINS[c] "TextInput" OR category CONTAINS[c] "Responder" OR category CONTAINS[c] "hang")) OR (process IN {"SpringBoard", "launchd_sim", "ReportCrash"} AND eventMessage CONTAINS[c] "crash")' \
  > "$seen/keyboard.log" 2>&1
exit 1
