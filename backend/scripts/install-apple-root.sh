#!/bin/sh
# Installs Apple's public root CA into the system trust bundle.
#
# Why: Apple authentication is rooted at "Apple Root CA", which ships with
# Apple platforms but not with most Linux images. Without it ipatool tries to
# download the certificate from www.apple.com/appleca, which now returns 403
# and aborts login before any credential is sent.
#
# Requires root (writes to the system trust store).

set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cert="$here/../bin/apple-root-ca.pem"
expected='611E5B662C593A08FF58D14AE22452D198DF6C60'

[ -f "$cert" ] || { echo "missing certificate: $cert" >&2; exit 1; }

actual=$(openssl x509 -in "$cert" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g')
if [ "$actual" != "$expected" ]; then
  echo "thumbprint mismatch: got $actual" >&2
  exit 1
fi

target=/usr/local/share/ca-certificates/apple-root-ca.crt
install -m 0644 "$cert" "$target"

if command -v update-ca-certificates >/dev/null 2>&1; then
  update-ca-certificates
elif command -v update-ca-trust >/dev/null 2>&1; then
  update-ca-trust extract
else
  echo "no supported CA update tool found; certificate copied to $target" >&2
  exit 1
fi

echo "Apple Root CA installed. Restart the backend so ipatool picks it up."
