#!/usr/bin/env bash
# Linux host cron: existing Telegram sender accepts one text argument.
set -eu -o pipefail
umask 077
: "${TELEGRAM_SEND:?Set the absolute path to the existing Telegram sender or adapter}"
export KUBECONFIG="${KUBECONFIG:-$HOME/.kube/telegram-monitor.yaml}"
state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/web-analytics"
mkdir -p "$state_dir"
exec 9>"$state_dir/lock"
flock -n 9 || exit 0
k=(kubectl --request-timeout=5s -n web-analytics)
issues=()
now=$(date +%s)
check_job() {
  local job=$1 max_age=$2 last timestamp
  if ! last=$("${k[@]}" get cronjob "$job" -o json | jq -er 'select(.spec.suspend != true) | .status.lastSuccessfulTime // empty') ||
     ! timestamp=$(date -d "$last" +%s) || ((now-timestamp > max_age)); then
    issues+=("$job")
  fi
}
check_job web-analytics-collector 1800
check_job web-analytics-finalizer 90000
if address=$("${k[@]}" get svc web-analytics -o jsonpath='{.spec.clusterIP}'); then
  for site in main iwtc; do
    if ! curl --silent --show-error --fail --max-time 5 "http://$address/api/traffic/$site" |
       jq -e --argjson now "$now" '.status=="available" and .totalVisits!=null and ($now-(.checkedAt | sub("\\.[0-9]+Z$";"Z") | fromdateiso8601)) <= 1800' >/dev/null; then
      issues+=("$site")
    fi
  done
else
  issues+=("service")
fi
# kubectl top reports millicores and MiB. The API is long-lived; short Jobs may
# complete between samples. Their OOM/exit state is covered by Pod/Job monitoring.
if usage=$("${k[@]}" top pod -l app=web-analytics-api --no-headers) && [[ -n "$usage" ]]; then
  while read -r pod cpu memory; do
    if [[ "$cpu" =~ ^([0-9]+)m$ ]]; then
      if (( BASH_REMATCH[1] >= 225 )); then issues+=("api-cpu"); fi
    else
      issues+=("metrics-format")
    fi
    if [[ "$memory" =~ ^([0-9]+)Mi$ ]]; then
      if (( BASH_REMATCH[1] >= 115 )); then issues+=("api-memory"); fi
    else
      issues+=("metrics-format")
    fi
  done <<< "$usage"
else
  issues+=("metrics")
fi
# Compare stable issue keys. Failed notifications are retried on the next poll.
current="${issues[*]:-ok}"
previous=$(cat "$state_dir/status" 2>/dev/null || echo ok)
if [[ "$current" != "$previous" ]]; then
  "$TELEGRAM_SEND" "web-analytics 상태: $current (이전: $previous)"
  printf '%s\n' "$current" > "$state_dir/status.tmp"
  mv "$state_dir/status.tmp" "$state_dir/status"
fi
[[ "$current" == ok ]]
