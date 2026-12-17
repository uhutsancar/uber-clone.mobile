#!/usr/bin/env bash
# Idempotent topic bootstrap. Creates missing topics, syncs retention/cleanup on
# existing ones and refuses to touch a topic whose partition count differs.
set -euo pipefail

BOOTSTRAP="${KAFKA_BOOTSTRAP:-kafka:29092}"
RF="${TOPIC_REPLICATION_FACTOR:-1}"
MIN_ISR="${TOPIC_MIN_INSYNC_REPLICAS:-1}"
TOPICS_FILE="${TOPICS_FILE:-/init/topics.txt}"
BIN=/opt/kafka/bin
# A managed cluster: a client properties file with the TLS/SASL settings.
AUTH=()
[[ -n "${KAFKA_COMMAND_CONFIG:-}" ]] && AUTH=(--command-config "$KAFKA_COMMAND_CONFIG")

# One JVM call each for the current topic and config state.
describe="$("$BIN/kafka-topics.sh" --bootstrap-server "$BOOTSTRAP" "${AUTH[@]}" --describe --exclude-internal)"
configs="$("$BIN/kafka-configs.sh" --bootstrap-server "$BOOTSTRAP" "${AUTH[@]}" --describe --entity-type topics)"

partitions_of() {
  awk -v t="$1" '$1 == "Topic:" && $2 == t { for (i = 1; i <= NF; i++) if ($i == "PartitionCount:") print $(i + 1) }' <<<"$describe"
}

config_of() { # topic key
  awk -v t="$1" -v k="$2" '
    /^Dynamic configs for topic / { cur = $5 }
    cur == t && $1 ~ ("^" k "=") { split($1, kv, "="); print kv[2] }' <<<"$configs"
}

failed=0
while read -r name partitions retention cleanup _; do
  [[ -z "${name:-}" || "$name" == \#* ]] && continue
  current="$(partitions_of "$name")"
  if [[ -z "$current" ]]; then
    "$BIN/kafka-topics.sh" --bootstrap-server "$BOOTSTRAP" "${AUTH[@]}" --create --if-not-exists \
      --topic "$name" --partitions "$partitions" --replication-factor "$RF" \
      --config "retention.ms=$retention" --config "cleanup.policy=$cleanup" \
      --config "min.insync.replicas=$MIN_ISR" >/dev/null
    echo "created  $name partitions=$partitions rf=$RF retention.ms=$retention"
  elif [[ "$current" != "$partitions" ]]; then
    echo "ERROR    $name has $current partitions, contract says $partitions (needs a migration plan)" >&2
    failed=1
  elif [[ "$(config_of "$name" retention.ms)" != "$retention" \
        || "$(config_of "$name" cleanup.policy)" != "$cleanup" \
        || "$(config_of "$name" min.insync.replicas)" != "$MIN_ISR" ]]; then
    "$BIN/kafka-configs.sh" --bootstrap-server "$BOOTSTRAP" "${AUTH[@]}" --alter --entity-type topics \
      --entity-name "$name" \
      --add-config "retention.ms=$retention,cleanup.policy=$cleanup,min.insync.replicas=$MIN_ISR" >/dev/null
    echo "synced   $name retention.ms=$retention cleanup.policy=$cleanup"
  else
    echo "ok       $name"
  fi
done <"$TOPICS_FILE"

exit "$failed"
