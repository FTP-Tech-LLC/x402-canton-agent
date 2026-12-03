#!/usr/bin/env bash
# Fetch the pinned binaries into the cache (default: ./cache next to this script, gitignored; or $LOCALNET_CACHE).
# Every file is checked against its sha256 before it is unpacked; a mismatch stops here. Safe to run again.
#   canton-open-source 3.7.5   the Canton of Splice 0.10.4 (all nodes)
#   canton-open-source 3.7.2   the Canton of Splice 0.10.1, the older NJ of the mixed-version run
#   grpcurl 1.9.4              admin API calls the kit does not cover (repair ExportAcs, topology reads, GenerateTransactions)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
CACHE=${LOCALNET_CACHE:-$HERE/cache}
mkdir -p "$CACHE/dl"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) GRPCURL_ASSET=grpcurl_1.9.4_linux_x86_64.tar.gz
                GRPCURL_SHA=97e13d58d2733a0e62cd2571d1d5f0c02823f0d25282f08bddedf1ad9c5d1736 ;;
  *) echo "download.sh pins grpcurl for Linux x86_64 only; set GRPCURL to a grpcurl 1.9.x binary and skip it" >&2
     GRPCURL_ASSET="" ;;
esac

fetch() { # url file sha256 -> $CACHE/dl/file, verified
  local url=$1 f=$CACHE/dl/$2 sha=$3
  if [[ -f $f ]] && echo "$sha  $f" | sha256sum -c --status; then return 0; fi
  echo "downloading $2"
  curl -fsSL --retry 3 -o "$f.part" "$url"
  echo "$sha  $f.part" | sha256sum -c --status || { echo "sha256 mismatch for $2 (expected $sha)" >&2; rm -f "$f.part"; exit 1; }
  mv "$f.part" "$f"
}
unpack() { # file dest-dir sha256: into a fresh directory, once per sha
  local f=$CACHE/dl/$1 dest=$CACHE/$2 sha=$3
  [[ -f $dest/.sha256 && $(cat "$dest/.sha256") == "$sha" ]] && return 0
  rm -rf "$dest"; mkdir -p "$dest"
  tar -xzf "$f" -C "$dest"
  echo "$sha" > "$dest/.sha256"
  echo "unpacked $1 -> $dest"
}

for v in "3.7.5 85309879687028073fa44b8748e44d4539b272ec58924d0c49548efc3c02447e" \
         "3.7.2 dc90cb3497f8cddc86298e1d8c6f1c2a5c4bf6c9e4b35b2c641f0d94fa732092"; do
  set -- $v
  fetch "https://github.com/digital-asset/canton/releases/download/v$1/canton-open-source-$1.tar.gz" "canton-open-source-$1.tar.gz" "$2"
  unpack "canton-open-source-$1.tar.gz" "canton-$1" "$2"
done
if [[ -n $GRPCURL_ASSET ]]; then
  fetch "https://github.com/fullstorydev/grpcurl/releases/download/v1.9.4/$GRPCURL_ASSET" "$GRPCURL_ASSET" "$GRPCURL_SHA"
  unpack "$GRPCURL_ASSET" grpcurl-1.9.4 "$GRPCURL_SHA"
fi
echo "cache ready: $CACHE"
