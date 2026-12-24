#!/usr/bin/env python3
"""Turns a checkout of mailcow-dockerized into a throwaway one that can run beside a
real Mailcow: only what sign-ins need, on a network of its own that has no way out and
publishes nothing.

Usage: mailcow.py <checkout> <project> <a.b.c of a free /24> <dir with mail.crt and mail.key>
"""
import os
import secrets
import sys

import yaml

checkout, project, net, tls = sys.argv[1:5]
KEEP = ["mysql-mailcow", "redis-mailcow", "php-fpm-mailcow", "dovecot-mailcow", "postfix-mailcow", "nginx-mailcow"]
# Everything that ties it to the host, to the others, or to coming back by itself.
DROP = ["depends_on", "ports", "dns", "labels", "restart", "healthcheck"]

with open(os.path.join(checkout, "docker-compose.yml")) as f:
    full = yaml.safe_load(f)
services = {}
for name in KEEP:
    s = {k: v for k, v in full["services"][name].items() if k not in DROP}
    s["networks"] = {"live": {"aliases": [name] + full["services"][name]["networks"]["mailcow-network"].get("aliases", [])}}
    if "ipv4_address" in full["services"][name]["networks"]["mailcow-network"]:
        last = full["services"][name]["networks"]["mailcow-network"]["ipv4_address"].rsplit(".", 1)[1]
        s["networks"]["live"]["ipv4_address"] = f"{net}.{last}"
    s["dns"] = [f"{net}.254"]
    s["cpus"], s["mem_limit"] = 0.5, "1g"
    services[name] = s
here = os.path.dirname(os.path.abspath(__file__))
services["stub"] = {
    "image": "golang:1.27.5-bookworm",  # for its python3
    "entrypoint": ["python3", "/stub/stub.py", "/tls/mail.crt", "/tls/mail.key", project],
    "volumes": [f"{here}:/stub:ro", f"{os.path.abspath(tls)}:/tls:ro"],
    "networks": {"live": {"ipv4_address": f"{net}.254", "aliases": ["dockerapi", f"dockerapi.{project}_mailcow-network"]}},
    "cpus": 0.1, "mem_limit": "128m",
}
out = {
    "name": project,
    "services": services,
    # internal: no mail leaves, and nothing outside is reached.
    "networks": {"live": {"name": project, "internal": True, "ipam": {"config": [{"subnet": f"{net}.0/24"}]}}},
    "volumes": {v: None for v in full["volumes"]},
}
with open(os.path.join(checkout, "docker-compose.live.yml"), "w") as f:
    yaml.safe_dump(out, f)

env = os.path.join(checkout, "mailcow.conf")  # where its .env points
if not os.path.exists(env):
    word = lambda: secrets.token_hex(14)
    values = {
        "TZ": "Etc/UTC", "DBNAME": "mailcow", "DBUSER": "mailcow", "DBPASS": word(), "DBROOT": word(), "REDISPASS": word(),
        "MAILCOW_HOSTNAME": "mail.example.test", "MAILCOW_PASS_SCHEME": "BLF-CRYPT", "IPV4_NETWORK": net,
        "API_KEY": word(), "API_KEY_READ_ONLY": word(), "API_ALLOW_FROM": f"{net}.0/24",
        "SKIP_CLAMD": "y", "SKIP_SOGO": "y", "SKIP_OLEFY": "y", "SKIP_FTS": "y", "SKIP_RSPAMD": "y", "ENABLE_IPV6": "false",
        "COMPOSE_PROJECT_NAME": project, "HTTP_REDIRECT": "n",
    }
    fd = os.open(env, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f:
        f.writelines(f"{k}={v}\n" for k, v in values.items())

# What generate_config.sh and update.sh write, and the API answers as its version.
info = os.path.join(checkout, "data/web/inc/app_info.inc.php")
if not os.path.exists(info):
    with open(info, "w") as f:
        f.write('<?php\n  $MAILCOW_GIT_VERSION="livegate";\n  $MAILCOW_LAST_GIT_VERSION="";\n  $MAILCOW_GIT_OWNER="mailcow";\n'
                '  $MAILCOW_GIT_REPO="mailcow-dockerized";\n  $MAILCOW_GIT_URL="https://github.com/mailcow/mailcow-dockerized";\n'
                '  $MAILCOW_GIT_COMMIT="";\n  $MAILCOW_GIT_COMMIT_DATE="";\n  $MAILCOW_BRANCH="master";\n  $MAILCOW_UPDATEDAT=0;\n?>\n')

# Without rspamd Postfix would answer "try again later" to everybody.
with open(os.path.join(checkout, "data/conf/postfix/extra.cf"), "w") as f:
    f.write("milter_default_action = accept\n")
