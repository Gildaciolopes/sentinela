#!/bin/ash
# Container entrypoint: initialise the dynamic security store once, start mosquitto, then make the
# roles and service accounts match the environment (idempotent: safe on every start, and a changed
# password in .env is applied). Development-grade bootstrap: secrets arrive through the environment
# and are visible to processes inside this container only.
set -eu

DATA=/mosquitto/data
DYNSEC="$DATA/dynamic-security.json"
CONF=/mosquitto/config/mosquitto.conf
OWNER="${PUID:-1883}:${PGID:-1883}"

: "${MQTT_ADMIN_USERNAME:?MQTT_ADMIN_USERNAME is required}"
: "${MQTT_ADMIN_PASSWORD:?MQTT_ADMIN_PASSWORD is required}"
: "${MQTT_INGEST_USERNAME:?}" "${MQTT_INGEST_PASSWORD:?}"
: "${MQTT_HEALTH_USERNAME:?}" "${MQTT_HEALTH_PASSWORD:?}"
: "${MQTT_PROBE_USERNAME:?}" "${MQTT_PROBE_PASSWORD:?}"
# The observer reads every device topic: development and CI only, so it is opt-in.
MQTT_OBSERVER_USERNAME="${MQTT_OBSERVER_USERNAME:-sentinela-observer}"
MQTT_OBSERVER_PASSWORD="${MQTT_OBSERVER_PASSWORD:-}"
ENABLE_MQTT_OBSERVER="${ENABLE_MQTT_OBSERVER:-0}"

chown -R "$OWNER" "$DATA" 2>/dev/null || true

if [ ! -f "$DYNSEC" ]; then
  echo "bootstrap: creating dynamic security store"
  mosquitto_ctrl dynsec init "$DYNSEC" "$MQTT_ADMIN_USERNAME" "$MQTT_ADMIN_PASSWORD"
  chown "$OWNER" "$DYNSEC"
fi

mosquitto -c "$CONF" &
BROKER=$!
trap 'kill -TERM "$BROKER" 2>/dev/null' TERM INT

ctrl() {
  mosquitto_ctrl -h 127.0.0.1 -p 1883 -u "$MQTT_ADMIN_USERNAME" -P "$MQTT_ADMIN_PASSWORD" "$@"
}

# must <tolerated-regex> <ctrl args...>: fails the bootstrap on a broker error unless the error
# text matches the tolerated pattern (already exists / not found).
must() {
  tolerated=$1
  shift
  out=$(ctrl "$@" 2>&1) || true
  case "$out" in
    *rror*)
      if ! printf '%s' "$out" | grep -qiE "$tolerated"; then
        echo "bootstrap: '$1 $2' failed: $out" >&2
        kill -TERM "$BROKER" 2>/dev/null || true
        exit 1
      fi
      ;;
  esac
}

tries=0
until ctrl dynsec listRoles >/dev/null 2>&1; do
  tries=$((tries + 1))
  if ! kill -0 "$BROKER" 2>/dev/null || [ "$tries" -gt 60 ]; then
    echo "bootstrap: broker did not accept the admin login" >&2
    echo "bootstrap: hint: if MQTT_ADMIN_PASSWORD changed after the first start, the store still" >&2
    echo "bootstrap: holds the old one; wipe the volume (make clean) to recreate it" >&2
    exit 1
  fi
  sleep 0.5
done

# Deny by default; every permission comes from a role.
must 'x^' dynsec setDefaultACLAccess publishClientSend deny
must 'x^' dynsec setDefaultACLAccess publishClientReceive deny
must 'x^' dynsec setDefaultACLAccess subscribe deny
must 'x^' dynsec setDefaultACLAccess unsubscribe deny

role() {
  must 'already exists' dynsec createRole "$1"
}
# acl <role> <type> <topic>: re-applied on every start so changes here reach existing volumes.
# Dev-grade: remove then add leaves a window of a few milliseconds without the rule; nothing is
# connected during bootstrap (the compose health check gates the other services).
acl() {
  ctrl dynsec removeRoleACL "$1" "$2" "$3" >/dev/null 2>&1 || true
  must 'x^' dynsec addRoleACL "$1" "$2" "$3" allow
}
# client <name> <password> <role>
client() {
  out=$(ctrl dynsec createClient "$1" -p "$2" 2>&1) || true
  if printf '%s' "$out" | grep -qi 'already exists'; then
    must 'x^' dynsec setClientPassword "$1" "$2"
    must 'x^' dynsec enableClient "$1"
  fi
  must 'already|internal error' dynsec addClientRole "$1" "$3"
}

D=sentinela/v1/d
role device
acl device publishClientSend "$D/%u/up"
acl device publishClientSend "$D/%u/status"
acl device subscribePattern "$D/%u/down"
acl device publishClientReceive "$D/%u/down"

role ingest
acl ingest subscribePattern "$D/+/up"
acl ingest subscribePattern "$D/+/status"
acl ingest publishClientReceive "$D/+/up"
acl ingest publishClientReceive "$D/+/status"
acl ingest publishClientSend "$D/+/down"

if [ "$ENABLE_MQTT_OBSERVER" = "1" ]; then
  : "${MQTT_OBSERVER_PASSWORD:?MQTT_OBSERVER_PASSWORD is required when ENABLE_MQTT_OBSERVER=1}"
  role observer
  acl observer subscribePattern "$D/#"
  acl observer publishClientReceive "$D/#"
fi

role health
acl health publishClientSend "sentinela/health/#"
acl health publishClientReceive "sentinela/health/#"
acl health subscribePattern "sentinela/health/#"

client "$MQTT_INGEST_USERNAME" "$MQTT_INGEST_PASSWORD" ingest
client "$MQTT_HEALTH_USERNAME" "$MQTT_HEALTH_PASSWORD" health
if [ "$ENABLE_MQTT_OBSERVER" = "1" ]; then
  client "$MQTT_OBSERVER_USERNAME" "$MQTT_OBSERVER_PASSWORD" observer
else
  # Left over from an earlier run with the observer on: switch it off.
  ctrl dynsec disableClient "$MQTT_OBSERVER_USERNAME" >/dev/null 2>&1 || true
fi
# Last: the compose health check logs in with this account, so healthy means fully bootstrapped.
# It is separate from the health account the API keeps connected (one connection per username).
client "$MQTT_PROBE_USERNAME" "$MQTT_PROBE_PASSWORD" health

echo "bootstrap: broker ready"
status=0
wait "$BROKER" || status=$?
if [ "$status" -gt 128 ]; then
  # Interrupted by the TERM trap: wait for the broker's own shutdown and report that status.
  wait "$BROKER" 2>/dev/null && status=0 || status=$?
fi
exit "$status"
