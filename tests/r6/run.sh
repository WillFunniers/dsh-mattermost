#!/bin/bash
# R6-B1 P0 verification suite.
#   bash tests/r6/run.sh [PLUGIN_ROOT]
# PLUGIN_ROOT defaults to this checkout. Pass /tmp/r6-before to measure the
# pre-fix baseline (the same tests must then fail).
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="${1:-$(cd "$HERE/../.." && pwd)}"
ROOT="$(cd "$ROOT" && pwd)"
export PLUGIN_PATH="$ROOT/index.js"
pass=0; fail=0
r() { if [ "$1" = 0 ]; then pass=$((pass+1)); echo "== OK   $2"; else fail=$((fail+1)); echo "== FAIL $2"; fi }

echo "### unit: lock / inbox / policy / approvals"
PLUGIN_ROOT="$ROOT" node "$HERE/unit-tests.mjs" > /tmp/r6b1-unit.log 2>&1; r $? "unit-tests"
echo "### host path resolution vs guard ($ROOT)"
PLUGIN_ROOT="$ROOT" node "$HERE/host-path-tests.mjs" > /tmp/r6b1-hostpath.log 2>&1; r $? "host-path-tests"
echo "### DSH host compatibility ($ROOT)"
PLUGIN_ROOT="$ROOT" node "$HERE/host-compat-tests.mjs" > /tmp/r6b1-hostcompat.log 2>&1; r $? "host-compat-tests"
echo "### approval initiator binding ($ROOT)"
APPROVALS_PATH="$ROOT/approvals.js" node "$HERE/approval-binding.mjs" > /tmp/r6b1-approval.log 2>&1; r $? "approval-binding"
echo "### delivery retry ($ROOT)"
MM_PATH="$ROOT/mattermost.js" node "$HERE/delivery-retry.mjs" > /tmp/r6b1-delivery.log 2>&1; r $? "delivery-retry"
for sc in port-conflict consumer-lock tool-policy startup-dispose policy-fail-closed; do
  echo "### plugin scenario: $sc"
  SCENARIO="$sc" node "$HERE/plugin-scenarios.mjs" > "/tmp/r6b1-$sc.log" 2>&1
  rc=$?
  if [ $rc -ne 0 ]; then r 1 "scenario/$sc (exit $rc; see /tmp/r6b1-$sc.log)"; else
    if grep -q "^RESULT FAIL" "/tmp/r6b1-$sc.log"; then r 1 "scenario/$sc"; else r 0 "scenario/$sc"; fi
  fi
done
echo
echo "SUMMARY pass=$pass fail=$fail  (logs in /tmp/r6b1-*.log)"
[ "$fail" = 0 ]
