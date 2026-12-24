#!/bin/bash
# The gate of device sessions, against a real Mailcow made for it and thrown away.
#
#   tools/livegate/run.sh up      build, start everything
#   tools/livegate/run.sh test    run the gate (again)
#   tools/livegate/run.sh down    remove every trace
#
# It needs Docker, git, python3 with PyYAML, openssl and about 3 GB of memory. It can run
# on a host that has a Mailcow of its own: nothing is published, no container is
# privileged or sees the Docker socket, and its network, which is its own, has no way
# out. WORK is where it keeps its files.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
WORK=${WORK:-/tmp/muu-livegate}
PROJECT=${PROJECT:-muulive}
NET=${NET:-172.29.77}                  # a /24 that nothing uses
MAILCOW=${MAILCOW:-master}             # branch or tag of mailcow-dockerized
CPUS=${CPUS:-2}
GO_IMAGE=${GO_IMAGE:-golang:1.27.5-bookworm}
GO_ARGS=${GO_ARGS:-}                   # more arguments of docker run, a module cache say

mc() { docker compose -f "$WORK/mailcow/docker-compose.live.yml" --project-directory "$WORK/mailcow" "$@" </dev/null; }
quiet() { "$@" > "$WORK/last.log" 2>&1 || { tail -40 "$WORK/last.log"; exit 1; }; }

up() {
	mkdir -p "$WORK/bin"
	sh "$here/tls.sh" "$WORK/tls"
	[ -d "$WORK/mailcow" ] || git clone -q --depth 1 -b "$MAILCOW" https://github.com/mailcow/mailcow-dockerized "$WORK/mailcow"
	if [ ! -f "$WORK/mailcow/data/assets/ssl/cert.pem" ]; then
		cp -r "$WORK/mailcow/data/assets/ssl-example" "$WORK/mailcow/data/assets/ssl"
		cp "$WORK/tls/mail.crt" "$WORK/mailcow/data/assets/ssl/cert.pem"
		cp "$WORK/tls/mail.key" "$WORK/mailcow/data/assets/ssl/key.pem"
	fi
	python3 "$here/mailcow.py" "$WORK/mailcow" "$PROJECT" "$NET" "$WORK/tls"
	quiet mc up -d
	conf() { grep "^$1=" "$WORK/mailcow/mailcow.conf" | cut -d= -f2; }
	(umask 077; conf API_KEY > "$WORK/api-key"; conf API_KEY_READ_ONLY > "$WORK/api-key-read")
	echo "$NET.0/24" > "$WORK/network"
	echo "postgres://muu:muu@postgres:5432/muu?sslmode=disable" > "$WORK/dsn"

	docker rm -f "$PROJECT-postgres" "$PROJECT-edge" >/dev/null 2>&1 || true
	docker run -d --name "$PROJECT-postgres" --network "$PROJECT" --network-alias postgres --cpus 1 --memory 512m \
		-e POSTGRES_USER=muu -e POSTGRES_PASSWORD=muu -e POSTGRES_DB=muu postgres:17.12-bookworm >/dev/null
	# The edge that ships, except for who signs its certificate.
	sed 's#^{\$MUU_DOMAINS} {#&\n\ttls /tls/edge.crt /tls/edge.key#' "$repo/deploy/Caddyfile" > "$WORK/Caddyfile"
	mkdir -p "$WORK/pwa"
	if [ -d "$repo/web/dist" ]; then cp -r "$repo/web/dist/." "$WORK/pwa/"; else cp "$repo/web/index.html" "$WORK/pwa/"; fi
	docker run -d --name "$PROJECT-edge" --network "$PROJECT" --network-alias webmail.example.test --network-alias other.example.test \
		--cpus 0.5 --memory 128m -e MUU_DOMAINS="webmail.example.test other.example.test" -e MUU_ACME_EMAIL=nobody@example.test \
		-e MUU_UPSTREAM=muud-livegate:8620 -v "$WORK/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$WORK/tls:/tls:ro" -v "$WORK/pwa:/srv/muu-pwa:ro" \
		caddy:2-alpine >/dev/null
	echo "waiting for Mailcow"
	for _ in $(seq 90); do
		api get/domain/all 2>/dev/null | grep -q '^\[\|^{}' && break
		sleep 3
	done
	api get/domain/all | grep -q '"example.test"' || api add/domain \
		'{"domain":"example.test","aliases":10,"mailboxes":10,"defquota":100,"maxquota":1000,"quota":5000,"active":1}' | grep -q '"success"'
	build
}

api() {
	docker exec "$PROJECT-php-fpm-mailcow-1" curl -sk -m 20 -H "X-API-Key: $(cat "$WORK/api-key")" -H 'Content-Type: application/json' \
		${2:+-d "$2"} "https://nginx-mailcow/api/v1/$1"
}

build() {
	# shellcheck disable=SC2086
	quiet docker run --rm --cpus "$CPUS" -v "$repo:/src" -v "$WORK/bin:/out" -w /src $GO_ARGS -e GOFLAGS=-mod=vendor -e CGO_ENABLED=0 "$GO_IMAGE" \
		sh -c 'go build -buildvcs=false -o /out/ ./cmd/muud ./cmd/muuctl && go test -c -o /out/live.test ./internal/jmaphttp'
}

run() {
	docker exec "$PROJECT-postgres" psql -qU muu -d postgres -c 'DROP DATABASE IF EXISTS muu WITH (FORCE)' -c 'CREATE DATABASE muu' >/dev/null
	for who in ana eva leo; do api delete/mailbox "[\"$who@example.test\"]" >/dev/null || true; done
	local status=0
	docker run --rm --name "$PROJECT-gate" --network "$PROJECT" --network-alias muud-livegate --cpus "$CPUS" --memory 1g \
		-v "$WORK:/live" -w /tmp -e MUU_LIVE_DIR=/live "$GO_IMAGE" /live/bin/live.test -test.run '^TestLive$' -test.v -test.timeout 30m || status=$?
	docker logs "$PROJECT-edge" > "$WORK/edge.log" 2>&1
	if grep -qE 'mat1_|mrt1_|eyJ[A-Za-z0-9_-]{20,}|dv_[A-Za-z0-9_-]{22}\.' "$WORK/edge.log"; then
		echo "FAIL: the edge's log has a secret"; status=1
	fi
	return $status
}

down() {
	docker rm -f "$PROJECT-gate" "$PROJECT-edge" "$PROJECT-postgres" >/dev/null 2>&1 || true
	[ ! -f "$WORK/mailcow/docker-compose.live.yml" ] || mc down -v --remove-orphans
	rm -rf "$WORK"
}

case "${1:-}" in
up) up ;;
build) build ;;
test) run ;;
down) down ;;
*) sed -n '2,14p' "$0"; exit 2 ;;
esac
