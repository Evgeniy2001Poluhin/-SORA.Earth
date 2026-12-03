#!/bin/sh
# Independent certbot hook: only the isolated pilot gateway, never production.
set -eu
[ "${RENEWED_LINEAGE:-}" = /etc/letsencrypt/live/sora-earth.online ] || exit 0
container=sora-pilot-20261201-gateway-1
project=sora-pilot-20261201
id=$(timeout 15 docker container ls -a --filter "name=^/${container}$" --format '{{.ID}}')
if [ -z "$id" ]; then
    echo 'pilot TLS: gateway absent; no reload'
    exit 0
fi
state=$(timeout 15 docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}|{{.State.Running}}' "$container")
case "$state" in
    "$project|true") ;;
    "$project|false") echo 'pilot TLS: gateway stopped; no reload'; exit 0 ;;
    *) echo 'pilot TLS: ownership mismatch; refusing reload' >&2; exit 1 ;;
esac
timeout 15 docker exec "$container" nginx -t
timeout 15 docker exec "$container" nginx -s reload
echo 'pilot TLS: configuration checked and gateway reloaded'
