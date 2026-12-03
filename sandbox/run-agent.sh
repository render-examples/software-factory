#!/usr/bin/env bash
set -euo pipefail

run_dir=${1:?usage: run-agent.sh <run_dir> <timeout_seconds>}
seconds=${2:?usage: run-agent.sh <run_dir> <timeout_seconds>}
run_dir=${run_dir%/}
: >"$run_dir.jsonl"
echo "$$" >"$run_dir.pid"
app=$(dirname "${BASH_SOURCE[0]}")
# shellcheck source=/dev/null
. "$app/env"

if [ "$(id -u)" = 0 ] && [ "$FACTORY_RUN_AS" != root ]; then chown -R "$FACTORY_RUN_AS": "$run_dir"; fi

set +e
timeout --kill-after=10s "$seconds" bash "$app/as-runner.sh" "$FACTORY_RUNNER_NODE" "$FACTORY_APP_DIR/runner/runner.mjs" --brokered-key <"$run_dir/input.json" |
	tee -p "$run_dir.jsonl"
status=${PIPESTATUS[0]}
set -e
echo "$status" >"$run_dir.exit"
exit "$status"
