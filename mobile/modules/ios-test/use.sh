#!/bin/sh
# Uses the app that is installed in a simulator: sh use.sh <simulator> <DemonstrationTest or KeptTest>
set -u
here=$(cd "$(dirname "$0")" && pwd)
out=${RUNNER_TEMP:-/tmp}
rm -rf "$out/$2.xcresult"
mkdir -p "$out/seen-$2"
# What was on the screen, also when a test never ends.
(n=100; while sleep 10; do n=$((n + 1)); xcrun simctl io "$1" screenshot --type=jpeg "$out/seen-$2/$n.jpg" > /dev/null 2>&1; done) &
camera=$!
trap 'kill $camera' EXIT
xcodebuild test -project "$here/MuuTests.xcodeproj" -scheme App -destination "id=$1" -only-testing "App/$2" \
  -test-timeouts-enabled YES -maximum-test-execution-time-allowance 240 \
  -derivedDataPath "$out/derived-tests" -resultBundlePath "$out/$2.xcresult" > "$out/$2.log" 2>&1
grep -E "error:|Test Case.*(passed|failed|skipped)|Executed|\*\* " "$out/$2.log" | cut -c1-400
grep -q "\*\* TEST SUCCEEDED \*\*" "$out/$2.log"
