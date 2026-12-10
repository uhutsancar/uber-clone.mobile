#!/bin/sh
# Builds the Redis ACL file from Docker secrets, then hands over to the official
# entrypoint (which drops privileges to the redis user). Passwords never appear
# in the command line, environment or logs.
set -eu

read_secret() {
  value="$(cat "/run/secrets/$1" 2>/dev/null || true)"
  if [ -z "$value" ]; then
    echo "redis: secret $1 is missing or empty; set it in the ignored .env" >&2
    exit 1
  fi
  printf '%s' "$value"
}

app_password="$(read_secret redis_app_password)"
admin_password="$(read_secret redis_admin_password)"

runtime=/run/redis
mkdir -p "$runtime"
umask 077
cp /config/redis.conf "$runtime/redis.conf"
{
  echo "user default off"
  # Services: everything except @dangerous (FLUSHALL, KEYS, CONFIG, DEBUG, SHUTDOWN ...).
  echo "user app on >$app_password ~* &* +@all -@dangerous +info"
  # Operators (Redis Insight): full access, local network only.
  echo "user admin on >$admin_password ~* &* +@all"
} >"$runtime/users.acl"
chown -R redis:redis "$runtime"

exec docker-entrypoint.sh redis-server "$runtime/redis.conf" --aclfile "$runtime/users.acl"
