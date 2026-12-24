#!/bin/sh
# tls.sh <dir>: a CA for a day, and certificates for the mail server and the edge.
set -e
mkdir -p "$1"; cd "$1"
[ -f ca.crt ] && exit 0
openssl req -x509 -newkey rsa:2048 -nodes -days 3 -subj "/CN=muu live gate" -keyout ca.key -out ca.crt 2>/dev/null
for pair in "mail:DNS:mail.example.test" "edge:DNS:webmail.example.test,DNS:other.example.test"; do
	name=${pair%%:*}; san=${pair#*:}
	openssl req -newkey rsa:2048 -nodes -subj "/CN=$name" -keyout "$name.key" -out "$name.csr" 2>/dev/null
	printf 'subjectAltName=%s\nbasicConstraints=CA:FALSE\n' "$san" > "$name.ext"
	openssl x509 -req -in "$name.csr" -CA ca.crt -CAkey ca.key -CAcreateserial -days 3 -extfile "$name.ext" -out "$name.crt" 2>/dev/null
done
chmod 644 ./*.crt ./*.key
