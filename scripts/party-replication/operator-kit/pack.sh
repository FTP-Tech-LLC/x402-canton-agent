#!/usr/bin/env bash
# Pack the operator kit: dist/party-replication-operator-kit-<version>.tar.gz and its .sha256 ($OUT_DIR
# overrides dist). Only the kit's own files; refuses if any packed file looks like it holds a key or a token.
# Reproducible: sorted names, fixed mtime, owner and modes, no gzip name or time. Needs GNU tar (gtar on macOS).
#
#   bash pack.sh
set -euo pipefail
cd "$(dirname "$0")"

TAR=tar
if ! tar --version 2>/dev/null | grep -q 'GNU tar'; then
  if command -v gtar >/dev/null 2>&1 && gtar --version | grep -q 'GNU tar'; then TAR=gtar
  else echo "pack.sh needs GNU tar (found: $(tar --version 2>&1 | head -1)); on macOS: brew install gnu-tar" >&2; exit 1; fi
fi

VERSION=$(node -p 'require("./package.json").version')
NAME="party-replication-operator-kit-${VERSION}"
OUT_DIR=${OUT_DIR:-dist}
FILES=(package.json npm-shrinkwrap.json README.md LICENSE RUNBOOK.md offpr.mjs vetting-diff.mjs upload-dars.mjs watch-connection.mjs lib proto proto-raw tests)

for f in "${FILES[@]}"; do [ -e "$f" ] || { echo "missing $f" >&2; exit 1; }; done

# No secrets inside, in ANY packed file: private keys, bearer tokens, JWTs, cloud keys, secret-looking assignments.
SECRET_RE='-----BEGIN [A-Z ]*PRIVATE KEY|Bearer +[A-Za-z0-9._~+/=-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|AKIA[0-9A-Z]{16}|(secret|token|password|passwd|api[_-]?key|admin[_-]?key)["'"'"']? *[:=] *["'"'"'][^"'"'"' ]{16,}["'"'"']'
HITS=$(grep -rIlEi -e "$SECRET_RE" "${FILES[@]}" 2>/dev/null || true)
if [ -n "$HITS" ]; then
  echo "refusing to pack: these files look like they hold a secret:" >&2
  echo "$HITS" >&2
  exit 1
fi
if find "${FILES[@]}" \( -name node_modules -o -name '*.pem' -o -name '*.key' -o -name '*.p12' -o -name '.env*' -o -name '*.token' \) | grep -q .; then
  echo "refusing to pack: node_modules, a key file or an .env is inside the kit" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
TARFILE="$(cd "$OUT_DIR" && pwd)/$NAME.tar.gz"
# Modes come from the content, not the checkout: dirs 755, files 644, 755 for a file that starts with a shebang.
STAGE=$(mktemp -d); trap 'rm -rf "$STAGE"' EXIT
cp -R "${FILES[@]}" "$STAGE/"
find "$STAGE" -type d -exec chmod 755 {} +
find "$STAGE" -type f -exec chmod 644 {} +
find "$STAGE" -type f -print0 | while IFS= read -r -d '' f; do
  if [ "$(head -c 2 "$f")" = '#!' ]; then chmod 755 "$f"; fi
done
# Everything under one top directory named like the tarball.
( cd "$STAGE" && "$TAR" --sort=name --mtime='2026-01-01 00:00:00 UTC' --owner=0 --group=0 --numeric-owner \
    --mode='u=rwX,go=rX' --format=posix --pax-option=exthdr.name=%d/PaxHeaders/%f,delete=atime,delete=ctime \
    --exclude=node_modules --exclude='*.pem' --exclude='*.key' \
    --transform "s,^,${NAME}/," -cf - "${FILES[@]}" ) | gzip -n -9 > "$TARFILE"
( cd "$OUT_DIR" && sha256sum "$NAME.tar.gz" > "$NAME.tar.gz.sha256" )
echo "$TARFILE"
cat "$OUT_DIR/$NAME.tar.gz.sha256"
