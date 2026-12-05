#!/bin/bash
# R6-B1 regression: existing suites that must keep passing.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
pass=0; fail=0
run() { local name=$1; shift; if "$@" >/tmp/r6b1-reg-$name.log 2>&1; then pass=$((pass+1)); echo "== OK   $name"; else fail=$((fail+1)); echo "== FAIL $name (see /tmp/r6b1-reg-$name.log)"; fi }
run logsafe node "$ROOT/tests/scheduler/logsafe.test.mjs"
run deploy bash "$ROOT/tests/deploy/run-tests.sh"
run a3-race node "$ROOT/tests/feature/a3-race.test.mjs"
run approval-web node "$ROOT/tests/feature/approval-web.test.mjs"
run identity node "$ROOT/tests/identity/bridge-identity.test.mjs"
run web-route node --test "$ROOT/tests/feature/web-route.test.mjs"
run web-wiring node --test "$ROOT/tests/feature/web-wiring.test.mjs"
run command-entry node --test "$ROOT/tests/feature/command-entry.test.mjs"
run help-036 node --test "$ROOT/tests/feature/help-036.test.mjs"
run help-command node --test "$ROOT/tests/feature/help-command.test.mjs"
echo "SUMMARY pass=$pass fail=$fail"
[ "$fail" = 0 ]
