#!/usr/bin/env bash
# Tests for scripts/enquiry-gate.sh preflight (no network, temp files only). Run: npm run test:enquiry-gate
# The "check" subcommand is exercised against a running build; see DEPLOY.md "Enquiry store and weekly monitor".
set -uo pipefail
cd "$(dirname "$0")/.."
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0; fail=0
expect() { # name, expected exit, env file content, optional text the output must contain
  printf '%s' "$3" > "$T/env"
  out=$(ENV_FILE="$T/env" bash scripts/enquiry-gate.sh preflight 2>&1); code=$?
  if [ "$code" = "$2" ] && ! grep -q 'secret-token-value' <<<"$out" && { [ -z "${4:-}" ] || grep -qF "$4" <<<"$out"; }; then pass=$((pass+1)); echo "ok   $1"
  else fail=$((fail+1)); echo "FAIL $1 (exit $code)"; echo "$out" | sed 's/^/     /'; fi
}
GOOD=$'SMTP2GO_API_KEY="api-quoted-is-not-checked"\nMONITOR_TOKEN=secret-token-value\nMONITOR_EMAIL=monitor@example.com\nALERT_WEBHOOK_URL=https://hooks.example/x?a=b\n'
expect "all three present and unquoted, no warning" 0 "$GOOD" "MONITOR_TOKEN MONITOR_EMAIL present"
[ "$(ENV_FILE="$T/env" bash scripts/enquiry-gate.sh preflight | grep -c WARNING)" = 0 ] || { fail=$((fail+1)); echo "FAIL unexpected warning"; }
expect "missing ALERT_WEBHOOK_URL (optional): passes with a warning" 0 "${GOOD/ALERT_WEBHOOK_URL=https:\/\/hooks.example\/x?a=b/}" "WARNING ALERT_WEBHOOK_URL is not set"
expect "empty ALERT_WEBHOOK_URL (optional): passes with a warning" 0 "${GOOD/ALERT_WEBHOOK_URL=https:\/\/hooks.example\/x?a=b/ALERT_WEBHOOK_URL=}" "WARNING ALERT_WEBHOOK_URL is empty"
expect "quoted ALERT_WEBHOOK_URL" 1 "${GOOD/ALERT_WEBHOOK_URL=https:\/\/hooks.example\/x?a=b/ALERT_WEBHOOK_URL=\"https:\/\/hooks.example\/x\"}"
expect "duplicate ALERT_WEBHOOK_URL" 1 "${GOOD}ALERT_WEBHOOK_URL=https://other.example"$'\n'
expect "ALERT_WEBHOOK_URL with a space" 1 "${GOOD/ALERT_WEBHOOK_URL=https:\/\/hooks.example\/x?a=b/ALERT_WEBHOOK_URL=https:\/\/hooks.example\/x y}"
expect "missing MONITOR_EMAIL" 1 "${GOOD/MONITOR_EMAIL=monitor@example.com/}"
expect "missing MONITOR_TOKEN" 1 "${GOOD/MONITOR_TOKEN=secret-token-value/}"
expect "empty MONITOR_EMAIL" 1 "${GOOD/MONITOR_EMAIL=monitor@example.com/MONITOR_EMAIL=}"
expect "double-quoted MONITOR_TOKEN" 1 "${GOOD/MONITOR_TOKEN=secret-token-value/MONITOR_TOKEN=\"secret-token-value\"}"
expect "single-quoted MONITOR_TOKEN" 1 "${GOOD/MONITOR_TOKEN=secret-token-value/MONITOR_TOKEN=\'secret-token-value\'}"
expect "duplicate MONITOR_TOKEN" 1 "${GOOD}MONITOR_TOKEN=secret-token-value"$'\n'
expect "trailing space" 1 "${GOOD/MONITOR_EMAIL=monitor@example.com/MONITOR_EMAIL=monitor@example.com }"
expect "commented out" 1 "${GOOD/MONITOR_TOKEN=/# MONITOR_TOKEN=}"
ENV_FILE="$T/none" bash scripts/enquiry-gate.sh preflight >/dev/null 2>&1; [ $? = 1 ] && { pass=$((pass+1)); echo "ok   missing env file"; } || { fail=$((fail+1)); echo "FAIL missing env file"; }
echo; echo "$pass passed, $fail failed"
[ "$fail" = 0 ]
