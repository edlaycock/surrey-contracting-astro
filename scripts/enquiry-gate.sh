#!/usr/bin/env bash
# Enquiry reliability deploy gate (Cumulus design, Dec 2026). Run on the VPS from $DEPLOY_PATH by deploy.yml.
#
#   bash scripts/enquiry-gate.sh preflight   BEFORE the container is replaced. Fails unless MONITOR_TOKEN and
#                                            MONITOR_EMAIL are each set exactly once in .env, non-empty and unquoted.
#                                            ALERT_WEBHOOK_URL is optional: if present it is checked the same way,
#                                            if absent a warning is printed. A failure stops the deploy, so the running
#                                            container is kept.
#   bash scripts/enquiry-gate.sh check       AFTER the container is up. POSTs a test enquiry to the app on 127.0.0.1:4321
#                                            with "x-enquiry-test: $MONITOR_TOKEN" and fails unless the answer is HTTP 200
#                                            with "ok":true and the enquiry was stored. Then purges old test lines.
#
# Why unquoted: Docker Compose v2+ strips quotes from env_file values, but docker-compose v1, `docker run --env-file`
# and this script's own read keep them, so a quoted token would differ between the app and this gate.
#
# Secrets are never printed: only variable names, HTTP status codes and the enquiry id appear in the log.
# The token reaches curl through a mode-600 temp header file, not the command line.
#
# Optional env for local testing: ENV_FILE (default .env), GATE_URL (default http://127.0.0.1:4321),
# GATE_WAIT (seconds to wait for the app, default 90).
set -euo pipefail
set +x

ENV_FILE="${ENV_FILE:-.env}"
BASE="${GATE_URL:-http://127.0.0.1:4321}"
WAIT="${GATE_WAIT:-90}"
REQUIRED=(MONITOR_TOKEN MONITOR_EMAIL)
OPTIONAL=(ALERT_WEBHOOK_URL)

# Value of KEY from the env file, or empty. Never echoed by callers.
value_of() {
  grep -E "^$1=" "$ENV_FILE" | tail -n 1 | cut -d= -f2- || true
}

preflight() {
  [ -f "$ENV_FILE" ] || { echo "enquiry preflight: $ENV_FILE not found"; exit 1; }
  local bad=0 n v k
  for k in "${REQUIRED[@]}" "${OPTIONAL[@]}"; do
    n=$(grep -cE "^$k=" "$ENV_FILE" || true)
    if [ "$n" -eq 0 ] && [[ " ${OPTIONAL[*]} " == *" $k "* ]]; then
      echo "enquiry preflight: WARNING $k is not set; store and email failures will only be logged, not alerted"
      continue
    fi
    if [ "$n" -ne 1 ]; then
      echo "enquiry preflight: $k must be set exactly once in $ENV_FILE (found $n)"; bad=1; continue
    fi
    v=$(value_of "$k")
    if [ -z "$v" ] && [[ " ${OPTIONAL[*]} " == *" $k "* ]]; then
      echo "enquiry preflight: WARNING $k is empty; store and email failures will only be logged, not alerted"
    elif [ -z "$v" ]; then
      echo "enquiry preflight: $k is empty"; bad=1
    elif [[ "$v" == \"* || "$v" == \'* || "$v" == *\" || "$v" == *\' ]]; then
      echo "enquiry preflight: $k is quoted; write it as $k=value with no quotes"; bad=1
    elif [[ "$v" =~ [[:space:]] ]]; then
      echo "enquiry preflight: $k contains whitespace"; bad=1
    fi
  done
  if [ "$bad" -ne 0 ]; then
    echo "enquiry preflight FAILED: the running container has NOT been replaced."
    exit 1
  fi
  echo "enquiry preflight: ${REQUIRED[*]} present and unquoted"
}

check() {
  local tok code body id i
  tok=$(value_of MONITOR_TOKEN)
  [ -n "$tok" ] || { echo "enquiry check: MONITOR_TOKEN is not set"; exit 1; }
  # Globals, not locals: the EXIT trap runs after this function has returned.
  hdr=$(mktemp); out=$(mktemp)
  chmod 600 "$hdr"
  trap 'rm -f "${hdr:-}" "${out:-}"' EXIT
  printf 'x-enquiry-test: %s\n' "$tok" > "$hdr"
  unset tok

  # Wait for the app to accept connections; only connection failures are retried, so at most one test email is sent.
  code=000
  for ((i = 0; i < WAIT; i += 3)); do
    code=$(curl -sS -o "$out" -w '%{http_code}' --max-time 20 -H @"$hdr" \
      --form-string 'name=Cumulus Monitor' \
      --form-string 'email=deploy-check@example.invalid' \
      --form-string 'phone=00000000000' \
      --form-string "message=Automated post-deploy delivery test, ignore. Run ${GITHUB_RUN_ID:-manual}." \
      --form-string 'page=/deploy-check' \
      "$BASE/api/contact" 2>/dev/null) || true
    [ "$code" != 000 ] && break
    sleep 3
  done
  body=$(cat "$out")
  id=$(grep -oE '"id":"[0-9a-f-]+"' <<<"$body" | head -n 1 | cut -d'"' -f4 || true)
  echo "enquiry check: HTTP $code, enquiry id ${id:-none}"
  if [ "$code" != 200 ] || ! grep -q '"ok":true' <<<"$body"; then
    echo "enquiry check FAILED: the test enquiry was not accepted (expected HTTP 200 and ok:true)."
    exit 1
  fi
  if grep -q '"stored":false' <<<"$body"; then
    echo "enquiry check FAILED: the email was accepted but the enquiry was NOT stored (check the /data volume)."
    exit 1
  fi
  # Housekeeping: remove test enquiries older than 7 days. A failure here does not fail the deploy.
  sed -i 's/^x-enquiry-test: /Authorization: Bearer /' "$hdr"
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 -X POST -H @"$hdr" "$BASE/api/enquiries/maintenance" 2>/dev/null) || true
  echo "enquiry maintenance: HTTP $code"
  echo "enquiry check passed"
}

case "${1:-}" in
  preflight) preflight ;;
  check) check ;;
  *) echo "usage: $0 preflight|check"; exit 2 ;;
esac
