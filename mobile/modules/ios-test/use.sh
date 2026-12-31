#!/bin/sh
# Uses the app that is installed in a simulator: sh use.sh <simulator> <DemonstrationTest or KeptTest>
set -u
here=$(cd "$(dirname "$0")" && pwd)
out=${RUNNER_TEMP:-/tmp}
rm -rf "$out/$2.xcresult"
xcodebuild test -project "$here/MuuTests.xcodeproj" -scheme App -destination "id=$1" -only-testing "App/$2" \
  -derivedDataPath "$out/derived-tests" -resultBundlePath "$out/$2.xcresult" > "$out/$2.log" 2>&1
grep -E "error:|Test Case.*(passed|failed|skipped)|Executed|\*\* " "$out/$2.log" | cut -c1-400
grep -q "\*\* TEST SUCCEEDED \*\*" "$out/$2.log"
