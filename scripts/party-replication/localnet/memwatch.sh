#!/usr/bin/env bash
# Sum the RSS of several JVMs (pid files) every 2 s into a log; kill them all if the sum goes above LIMIT_MB.
# Usage: memwatch.sh <limit-mb> <logfile> <pidfile>...   Exits when no pid is alive any more
# (after at least one was seen) or when its own pid file is removed.
LIMIT=$1; LOG=$2; shift 2; PEAK=0; SEEN=0
SELF_PIDFILE=${SELF_PIDFILE:-}
while :; do
  SUM=0; ALIVE=0; PER=""
  for f in "$@"; do
    [[ -f $f ]] || continue
    P=$(cat "$f" 2>/dev/null); [[ -n $P ]] && kill -0 "$P" 2>/dev/null || continue
    R=$(awk '/^VmRSS:/ {print int($2/1024)}' "/proc/$P/status" 2>/dev/null || echo 0)
    SUM=$((SUM + ${R:-0})); ALIVE=$((ALIVE + 1)); PER="$PER $(basename "$(dirname "$f")")=$R"
  done
  (( ALIVE > 0 )) && SEEN=1
  (( SUM > PEAK )) && PEAK=$SUM
  AVAIL=$(awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo)
  echo "$(date -u +%H:%M:%S) sum_mb=$SUM peak_mb=$PEAK avail_mb=$AVAIL$PER" >> "$LOG"
  if (( SUM > LIMIT )); then
    echo "$(date -u +%H:%M:%S) LIMIT EXCEEDED ($SUM > $LIMIT MB), killing all" >> "$LOG"
    for f in "$@"; do [[ -f $f ]] && kill -9 "$(cat "$f")" 2>/dev/null; done
    exit 1
  fi
  if (( SEEN && ALIVE == 0 )); then echo "$(date -u +%H:%M:%S) all gone, peak_mb=$PEAK" >> "$LOG"; exit 0; fi
  [[ -n $SELF_PIDFILE && ! -f $SELF_PIDFILE ]] && exit 0
  sleep 2
done
