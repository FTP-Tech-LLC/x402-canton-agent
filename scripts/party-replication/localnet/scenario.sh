#!/usr/bin/env bash
# scenario.sh <36|37> [full|mixed]: rehearse moving an external party between nodes on a local Canton 3.7 net.
# The node roles (SOURCE / TARGET) run the operator kit (offpr.mjs, unpacked fresh from its tarball, as a partner
# gets it); the owner's signature is `canton-agent-wallet rehost sign` ($SIGNER). See README.md.
#   full:  S3 (move, source alive) + NEG rows, ABORT, GUARD, S1 (lost node), S-issuer (all hosts lost)
#   mixed: S1 only, with NJ (the source) on the older Canton 3.7.2
# Prints a result table and exits non-zero if any row FAILs (KNOWN = a known mismatch, it does not fail the run).
set -uo pipefail
PV=${1:?usage: scenario.sh <36|37> [full|mixed]}; MODE=${2:-full}
[[ $PV == 36 || $PV == 37 ]] && [[ $MODE == full || $MODE == mixed ]] || { echo "usage: scenario.sh <36|37> [full|mixed]" >&2; exit 2; }
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
CACHE=${LOCALNET_CACHE:-$HERE/cache}
RUN=${LOCALNET_RUNS:-$HERE/runs}/pv$PV-$MODE
CANTON_HOME=$CACHE/canton-3.7.5/canton-open-source-3.7.5
CANTON_HOME_OLD=$CACHE/canton-3.7.2/canton-open-source-3.7.2
G=${GRPCURL:-$CACHE/grpcurl-1.9.4/grpcurl}
NODE=$(command -v "${NODE:-node}")
NPM=${NPM:-$(dirname "$NODE")/npm}
KIT_DIR=$REPO/scripts/party-replication/operator-kit
KIT_TARBALL=${KIT_TARBALL:-$KIT_DIR/dist/party-replication-operator-kit-$("$NODE" -p "require('$KIT_DIR/package.json').version").tar.gz}
WALLET_CLI=${WALLET_CLI:-$REPO/packages/agent-wallet/dist/cli.js}
SIGNER=${SIGNER:-"$NODE $WALLET_CLI rehost sign"}
LIMIT_MB=${LIMIT_MB:-6500}
DAR=$CANTON_HOME/dars/CantonExamples.dar
source "$HERE/lib.sh"

# ---------- prerequisites
need_tool() { command -v "$1" > /dev/null || { echo "missing: $1" >&2; exit 2; }; }
for t in java jq curl openssl python3 sha256sum tar; do need_tool "$t"; done
[[ $($NODE -p 'process.versions.node.split(".")[0]' 2>/dev/null) =~ ^(22|24)$ ]] || { echo "Node 22 or 24 needed (NODE=$NODE)" >&2; exit 2; }
[[ $(java -version 2>&1 | grep -oE 'version "[0-9]+' | grep -oE '[0-9]+$') -ge 21 ]] || { echo "Java 21 needed" >&2; exit 2; }
[[ -f $WALLET_CLI ]] || { echo "the wallet is not built: pnpm --filter @ftptech/canton-agent-wallet build" >&2; exit 2; }
[[ -f $KIT_TARBALL && -f $KIT_TARBALL.sha256 ]] || { echo "no kit tarball: bash scripts/party-replication/operator-kit/pack.sh" >&2; exit 2; }
bash "$HERE/download.sh" > /dev/null || exit 2

rm -rf "$RUN"; mkdir -p "$RUN/parties" "$RUN/neg"; LOG=$RUN/scenario.log; : > "$LOG"
RESULTS=(); FAILED=0; SCN=prepare; MW_PID=""
record() { RESULTS+=("$1|$2|$3"); [[ $2 == FAIL ]] && FAILED=1; log "[$2] $1: $3"; }
lastline() { printf '%s' "$1" | grep -v '^\s*$' | tail -1 | short | cut -c1-140; }
step() { # label cmd...: a step; on failure "<scenario> FAIL <label>: <last line>"
  local label=$1; shift; local out rc
  log ">> $SCN / $label"; out=$("$@" 2>&1); rc=$?
  [[ -n $out ]] && printf '%s\n' "$out" | sed 's/^/   /' >> "$LOG"
  (( rc == 0 )) || record "$SCN" FAIL "$label: $(lastline "$out")"
  return $rc
}
check() { # label cmd...: a row of its own
  local label=$1; shift; local out rc
  log ">> $SCN / check $label"; out=$("$@" 2>&1); rc=$?
  printf '%s\n' "$out" | sed 's/^/   /' >> "$LOG"
  record "$SCN $label" "$( (( rc == 0 )) && echo PASS || echo FAIL)" "$(lastline "$out")"
  return $rc
}
expect_fail() { # label grep-pattern cmd...: PASS when cmd fails and its output matches the pattern
  local label=$1 pat=$2; shift 2; local out rc
  log ">> $SCN / expect failure: $label"; out=$("$@" 2>&1); rc=$?
  printf '%s\n' "$out" | sed 's/^/   /' >> "$LOG"
  if (( rc != 0 )) && grep -qiE "$pat" <<< "$out"; then record "$SCN $label" PASS "refused: $(lastline "$out")"
  else record "$SCN $label" FAIL "rc=$rc $(lastline "$out")"; fi
}
finish() {
  local peak; peak=$(grep -o 'peak_mb=[0-9]*' "$RUN/mem.log" 2>/dev/null | tail -1 | cut -d= -f2)
  printf '\nPV %s %s, log %s\n' "$PV" "$MODE" "$LOG"
  printf '%-40s %-6s %s\n' ROW RESULT NOTE
  local r n s note
  for r in "${RESULTS[@]}"; do IFS='|' read -r n s note <<< "$r"; printf '%-40s %-6s %s\n' "$n" "$s" "$note"; done
  printf 'RAM: peak %s MiB (sum of the JVMs RSS), limit %s MiB\n' "${peak:-?}" "$LIMIT_MB"
  exit $FAILED
}
trap 'stop_jvms; [[ -n $MW_PID ]] && kill "$MW_PID" 2>/dev/null' EXIT

# ---------- the kit as a partner gets it: verify the tarball, unpack fresh, install as its RUNBOOK says
prepare_kit() {
  (cd "$(dirname "$KIT_TARBALL")" && sha256sum -c --status "$(basename "$KIT_TARBALL").sha256") || { echo "kit sha256 mismatch"; return 1; }
  mkdir -p "$RUN/kit" && tar -xzf "$KIT_TARBALL" -C "$RUN/kit" || return 1
  KITDIR=$(ls -d "$RUN"/kit/*/ | head -1)
  (cd "$KITDIR" && "$NPM" ci --omit=dev --ignore-scripts --no-audit --no-fund > /dev/null) || return 1
  echo "$(basename "$KIT_TARBALL") sha256 $(cut -c1-12 "$KIT_TARBALL.sha256") ok, npm ci ok"
}
step "kit" prepare_kit || finish
KITDIR=$(ls -d "$RUN"/kit/*/ | head -1); OFFPR="$NODE ${KITDIR}offpr.mjs"
record kit PASS "$(basename "$KIT_TARBALL"), sha256 $(cut -c1-12 "$KIT_TARBALL.sha256") ok, npm ci --omit=dev --ignore-scripts"

# ---------- boot
SCN=boot; T0=$(date +%s)
if [[ $MODE == mixed ]]; then JVMS=(core nj n2); OTHER=nj; start_jvm core "$HERE/conf/core-mixed.conf" "$HERE/conf/core.canton" 2g
else JVMS=(core n2 repair); OTHER=repair; start_jvm core "$HERE/conf/core.conf" "$HERE/conf/core.canton" 2g; fi
bash "$HERE/memwatch.sh" "$LIMIT_MB" "$RUN/mem.log" "$RUN/${JVMS[0]}/canton.pid" "$RUN/${JVMS[1]}/canton.pid" "$RUN/${JVMS[2]}/canton.pid" > /dev/null 2>&1 &
MW_PID=$!
step "core up" wait_jvm core 240 || finish
cp "$RUN/core/synchronizer_id" "$RUN/synchronizer_id"
start_jvm n2 "$HERE/conf/n2.conf" "$HERE/conf/join.canton" 1g
if [[ $MODE == mixed ]]; then start_jvm nj "$HERE/conf/nj.conf" "$HERE/conf/join.canton" 1g "$CANTON_HOME_OLD"
else start_jvm repair "$HERE/conf/repair.conf" "$HERE/conf/join.canton" 1g; fi
step "n2 up" wait_jvm n2 240 && step "$OTHER up" wait_jvm "$OTHER" 240 || finish
jq -s add "$RUN"/{core,n2,"$OTHER"}/participants.json > "$RUN/participants.json"
NODES=$(jq -r 'keys[]' "$RUN/participants.json" | paste -sd' ')
VERS=$(for j in "${JVMS[@]}"; do tr '\0' ' ' < "/proc/$(cat "$RUN/$j/canton.pid")/cmdline" | grep -o 'canton-open-source-3\.7\.[0-9]*\.jar' | sed "s/canton-open-source-/$j=/; s/\.jar//"; done | paste -sd' ')
record boot PASS "${#JVMS[@]} JVMs in $(( $(date +%s) - T0 ))s; $VERS"

# ---------- setup: the psid as the RUNBOOK gets it, vetting, parties with an Iou (+ an own Dummy)
SCN=setup; T0=$(date +%s)
kit_psid() { $OFFPR psid --admin "127.0.0.1:${ADMIN[nj]}" | awk '{print $2}' | sed 's/^physical=//' > "$RUN/psid"; [[ -s $RUN/psid ]] && cat "$RUN/psid"; }
step "psid (no --psid)" kit_psid || finish
PSID=$(cat "$RUN/psid"); [[ $PSID == "$(cat "$RUN/core/physical_synchronizer_id")" ]] || { record setup FAIL "psid mismatch"; finish; }
upload_dar() { local n; for n in $NODES; do curl -sS --fail-with-body -H 'Content-Type: application/octet-stream' --data-binary @"$DAR" "$(json_url "$n")/v2/packages" > /dev/null || return 1; done; echo "DAR on $NODES"; }
alloc_registrar() { jq -n --arg s "$(sync_id)" '{partyIdHint: "registrar", identityProviderId: "", synchronizerId: $s}' > "$RUN/registrar.req.json"
  post issuer "$RUN/registrar.req.json" /v2/parties | jq -er .partyDetails.party > "$RUN/registrar_id"; }
vetting() { # source target: the RUNBOOK's TARGET prerequisite
  local V="$NODE ${KITDIR}vetting-diff.mjs"
  $V snapshot --admin "127.0.0.1:${ADMIN[$1]}" --psid "$PSID" --participant "$(uid "$1")" --out "$RUN/vet.$1.json" > /dev/null &&
  $V snapshot --admin "127.0.0.1:${ADMIN[$2]}" --psid "$PSID" --participant "$(uid "$2")" --out "$RUN/vet.$2.json" > /dev/null &&
  $V diff "$RUN/vet.$1.json" "$RUN/vet.$2.json" | short | tee "$RUN/vet.diff" | grep -q 'NOT on .*: 0$' && grep -m1 'NOT on' "$RUN/vet.diff"
}
PARTIES=(P); [[ $MODE == full ]] && PARTIES=(P P3 P2 PA PG)
ok=1
step "DAR" upload_dar && step "registrar" alloc_registrar || ok=0
for h in "${PARTIES[@]}"; do
  (( ok )) || break
  if [[ $h == P2 ]]; then step "onboard $h" onboard "$h" 1 n2 || ok=0; else step "onboard $h" onboard "$h" 2 n2 nj qs || ok=0; fi
  (( ok )) && step "Iou $h" seed_iou "$h" 100.0 || ok=0
  [[ $h == P || $h == P3 || $h == P2 ]] && { (( ok )) && step "Dummy $h" dummy "$h" n2 || ok=0; }
done
(( ok )) || finish
check "vetting-diff" vetting nj newnode
record setup PASS "${PARTIES[*]} onboarded (generate-topology), Iou each, own Dummy for P P3 P2 ($(( $(date +%s) - T0 ))s)"

HOSTS3=(n2:CONFIRMATION nj:CONFIRMATION qs:CONFIRMATION)   # what the owner knows of its party: typed, not read from files
steps_1_to_5() { # hint source dir: RUNBOOK steps 1-5 (target newnode)
  local h=$1 src=$2 D=$3; local s; s=$(stem "$h")
  step "1 propose (T)" k_propose "$h" newnode "$D/T" &&
  step "2 reading (S)" k_current "$h" "$src" "$D/S" && step "2 serial (S)" serial_of "$src" "$h" "$D/serial" &&
  step "3 sign add (owner)" w_sign "$h" add "$D/T" "$D/S" "$(cat "$D/serial")" "$D/T/$s.signed.b64" \
    --add-uid "$(uid newnode)" --permission OBSERVATION --hosts "$(typed "${HOSTS3[@]}")" --threshold 2 &&
  step "4 isolate (T)" k_isolate newnode &&
  step "5 offset (S)" k_offset "$src" "$D/offset" && step "5 load (S)" k_load "$src" "$D/T/$s.signed.b64" &&
  step "5 effective (S)" wait_serial "$src" "$h" $(( $(cat "$D/serial") + 1 ))
}
abort_onboarding() { # hint source other dir: give up while the target is still onboarding and isolated: the source
  # builds an unsigned abort (`propose-abort --unsigned`), the owner signs `--shape abort`, the source loads it.
  local h=$1 src=$2 oth=$3 D=$4/A s; s=$(stem "$h"); mkdir -p "$D"
  step "abort: reading (S)" k_current "$h" "$src" "$D/S" && step "abort: reading 2" k_current "$h" "$oth" "$D/Q" &&
  step "abort: serial (S)" serial_of "$src" "$h" "$D/serial" &&
  step "abort: proposal (kit, source)" k_abort "$h" "$src" "$D/G" &&
  W_IN=$D/G/$s.proposal.b64 W_CUR1=$D/S/$s.current.b64 W_CUR2=$D/Q/$s.current.b64 step "abort: sign (owner)" w_sign "$h" abort "$D" "$D/S" \
    "$(cat "$D/serial")" "$D/$s.signed.b64" --remove-uid "$(uid newnode)" --hosts "$(typed "${HOSTS3[@]}")" --threshold 2 &&
  step "abort: load (S)" k_load "$src" "$D/$s.signed.b64" &&
  step "abort: effective" wait_serial "$src" "$h" $(( $(cat "$D/serial") + 1 ))
}

# ---------- NEG rows: tampered or forged variants of P3's real proposal and readings; the owner must refuse each
NEG_ARGS=()
neg() { # label hint shape dirT dirS serial: run the signer on $NEG_IN; PASS = REFUSED and no signed file
  local label=$1; shift; local out rc f=$RUN/neg/$label.signed.b64
  [[ -s $NEG_IN ]] || { record "NEG $label" FAIL "could not build the proposal $NEG_IN"; return 1; }
  out=$(W_IN=$NEG_IN w_sign "$@" "$f" "${NEG_ARGS[@]}"); rc=$?
  printf '%s\n' "$out" | sed 's/^/   /' >> "$LOG"
  if (( rc != 0 )) && grep -q '^REFUSED' <<< "$out" && [[ ! -e $f ]]; then record "NEG $label" PASS "$(grep -m1 '^REFUSED' <<< "$out" | cut -c1-120)"
  else record "NEG $label" FAIL "rc=$rc $(lastline "$out")"; fi
}
neg_merge() { # the duplicated-mapping proposal never reaches AddTransactions: no signature exists, nothing stored
  local f=$RUN/neg/dup-mapping.signed.b64 extra; extra=$(uid issuer)
  if [[ -e $f ]]; then
    k_load "$1" "$f" >> "$LOG" 2>&1; sleep 4
    record "NEG merge" FAIL "signed; Canton stored hosts: $(ptp "$1" P3 true | jq -r '[.results[].v30.participants[].participantUid | split("::")[0]] | join(",")')"
  elif ptp "$1" P3 true | jq -e --arg x "$extra" '[.results[]?.v30.participants[]?.participantUid] | index($x) == null' > /dev/null; then
    record "NEG merge" PASS "no signature, nothing loaded; $1 holds no proposal with the extra host"
  else record "NEG merge" FAIL "a proposal with the extra host is stored on $1"; fi
}
neg_step1() { # hint src D: before the owner signs step 3
  local h=$1 src=$2 D=$3 s ser; s=$(stem "$h"); ser=$(cat "$D/serial")
  NEG_ARGS=(--add-uid "$(uid newnode)" --permission OBSERVATION --hosts "$(typed "${HOSTS3[@]}")" --threshold 2)
  NEG_IN=$RUN/neg/dup-mapping.b64; python3 -I "$HERE/tamper.py" dup-mapping "$D/T/$s.proposal.b64" "$(uid issuer)" "$NEG_IN"
  neg dup-mapping "$h" add "$D/T" "$D/S" "$ser"; neg_merge "$src"
  NEG_IN=$RUN/neg/extra-host.b64; gen_proposal "$h" "$src" "$NEG_IN" "$(host_add newnode OBSERVATION ', onboarding: {}') | $(host_add issuer CONFIRMATION)" >> "$LOG" 2>&1
  neg extra-host "$h" add "$D/T" "$D/S" "$ser"
  openssl genpkey -algorithm ed25519 -outform DER -out "$RUN/neg/k2.der" 2>/dev/null
  openssl pkey -inform DER -in "$RUN/neg/k2.der" -pubout -outform DER -out "$RUN/neg/k2.pub" 2>/dev/null
  NEG_IN=$RUN/neg/add-key.b64; gen_proposal "$h" "$src" "$NEG_IN" "$(host_add newnode OBSERVATION ', onboarding: {}') | .ptp.party_signing_keys.keys += [(.ptp.party_signing_keys.keys[0] | .publicKey = \"$(base64 -w0 "$RUN/neg/k2.pub")\")]" >> "$LOG" 2>&1
  neg add-key "$h" add "$D/T" "$D/S" "$ser"
  # forged readings (threshold 1 in both) and a proposal that lowers 2 to 1 and adds the operator's host
  python3 -I "$HERE/tamper.py" set-threshold "$D/S/$s.current.b64" 1 "$RUN/neg/forged-1.b64"
  python3 -I "$HERE/tamper.py" set-threshold "$D/T/$s.target-current.b64" 1 "$RUN/neg/forged-2.b64"
  NEG_IN=$RUN/neg/add-threshold.b64; gen_proposal "$h" "$src" "$NEG_IN" "$(host_add newnode OBSERVATION ', onboarding: {}') | .ptp.threshold = 1" >> "$LOG" 2>&1
  W_CUR1=$RUN/neg/forged-1.b64 W_CUR2=$RUN/neg/forged-2.b64 neg add-threshold "$h" add "$D/T" "$D/S" "$ser"
}
neg_step9() { # hint rd D: after the flag is cleared (NEW is an Observation host), before the final signature
  local h=$1 rd=$2 D=$3 ser; ser=$(cat "$D/serial2")
  NEG_ARGS=(--add-uid "$(uid issuer)" --permission OBSERVATION --hosts "$(typed "${HOSTS3[@]}" newnode:OBSERVATION)" --threshold 2)
  NEG_IN=$RUN/neg/raise-control.b64; gen_proposal "$h" "$rd" "$NEG_IN" "$(host_add issuer OBSERVATION ', onboarding: {}')" >> "$LOG" 2>&1
  if [[ -s $NEG_IN ]] && W_IN=$NEG_IN w_sign "$h" add "$D/T2" "$D/S2" "$ser" "$RUN/neg/raise-control.signed.b64" "${NEG_ARGS[@]}" --check-only >> "$LOG" 2>&1; then
    NEG_IN=$RUN/neg/raise.b64; gen_proposal "$h" "$rd" "$NEG_IN" "$(host_add issuer OBSERVATION ', onboarding: {}') | .ptp.participants |= map(if .participant_uid == \"$(uid newnode)\" then .permission = \"PARTICIPANT_PERMISSION_CONFIRMATION\" else . end)" >> "$LOG" 2>&1
    neg raise-obs-to-conf "$h" add "$D/T2" "$D/S2" "$ser"
  else record "NEG raise-obs-to-conf" FAIL "the control (a plain add of ISSUER) was refused: inconclusive"; fi
  NEG_ARGS=(--final-hosts "$(uids newnode nj qs)" --removed "$(uid n2)" --threshold 2)
  NEG_IN=$RUN/neg/extra-host-final.b64; gen_proposal "$h" "$rd" "$NEG_IN" ".ptp.participants = ([\"$(uid newnode)\", \"$(uid nj)\", \"$(uid qs)\", \"$(uid issuer)\"] | map({participant_uid: ., permission: \"PARTICIPANT_PERMISSION_CONFIRMATION\"}))" >> "$LOG" 2>&1
  neg extra-host-final "$h" final "$D/T2" "$D/S2" "$ser"
}

# ---------- S3 / S1: the RUNBOOK steps 1-9 (target newnode, final NEW + NJ + QS, N2 leaves)
rehost() { # hint source final-reader
  local h=$1 src=$2 rd=$3 D=$RUN/parties/$1/$SCN; local s; s=$(stem "$h"); mkdir -p "$D"
  if [[ $SCN == S3 ]]; then
    step "1 propose (T)" k_propose "$h" newnode "$D/T" && step "2 reading (S)" k_current "$h" "$src" "$D/S" &&
      step "2 serial (S)" serial_of "$src" "$h" "$D/serial" || return 1
    neg_step1 "$h" "$src" "$D"
    step "3 sign add (owner)" w_sign "$h" add "$D/T" "$D/S" "$(cat "$D/serial")" "$D/T/$s.signed.b64" \
      --add-uid "$(uid newnode)" --permission OBSERVATION --hosts "$(typed "${HOSTS3[@]}")" --threshold 2 &&
    step "4 isolate (T)" k_isolate newnode && step "5 offset (S)" k_offset "$src" "$D/offset" &&
    step "5 load (S)" k_load "$src" "$D/T/$s.signed.b64" && step "5 effective (S)" wait_serial "$src" "$h" $(( $(cat "$D/serial") + 1 )) || return 1
  else
    steps_1_to_5 "$h" "$src" "$D" || return 1
  fi
  step "6 export (S)" k_export "$h" "$src" newnode "$(cat "$D/offset")" "$D/acs" &&
  step "7 import (T)" k_import "$h" newnode "$D/acs/$s.acs" "$(cat "$D/acs/sha.msg")" &&
  step "8 offset (T)" k_offset newnode "$D/offset_t" --ago-s 0 && step "8 reconnect (T)" k_reconnect newnode &&
  step "8 clear-flag (T)" k_clear "$h" newnode "$(cat "$D/offset_t")" &&
  step "9 reading (S)" k_current "$h" "$rd" "$D/S2" && step "9 serial (S)" serial_of "$rd" "$h" "$D/serial2" &&
  step "9 propose-final (T)" kit newnode propose-final --party "$(party "$h")" --hosts "$(uids newnode nj qs)" --remove-uid "$(uid n2)" --threshold 2 --out-dir "$D/T2" || return 1
  [[ $SCN == S3 ]] && neg_step9 "$h" "$rd" "$D"
  step "9 sign final (owner)" w_sign "$h" final "$D/T2" "$D/S2" "$(cat "$D/serial2")" "$D/T2/$s.signed.b64" \
    --final-hosts "$(uids newnode nj qs)" --removed "$(uid n2)" --threshold 2 &&
  step "9 load (T)" k_load newnode "$D/T2/$s.signed.b64" && step "9 effective" wait_serial nj "$h" $(( $(cat "$D/serial2") + 1 ))
}
after_checks() { # hint
  check "hosting" check_hosting "$1" nj 2 newnode nj qs
  check "kit status (T)" kit newnode status --party "$(party "$1")"
  check "ACS NEW=NJ" acs_equal "$1" newnode nj
  grpc qs '{"synchronizer_alias": "local"}' $SC/DisconnectSynchronizer > /dev/null
  check "Call via NEW, QS off" call_iou "$1" newnode
  grpc qs '{"synchronizer_alias": "local", "retry": true}' $SC/ReconnectSynchronizer > /dev/null
  check "ACS NEW=NJ after" acs_equal "$1" newnode nj
}
kill_n2() { local p; p=$(cat "$RUN/n2/canton.pid"); kill -0 "$p" 2>/dev/null || { echo "n2 already gone"; return 0; }
  kill -9 "$p"; for _ in $(seq 1 20); do kill -0 "$p" 2>/dev/null || { echo "n2 killed (-9)"; return 0; }; sleep 1; done; return 1; }
reconnect_new() { kit newnode reconnect --confirm "127.0.0.1:${ADMIN[newnode]}" > /dev/null 2>&1; return 0; }

if [[ $MODE == full ]]; then
  SCN=S3; T0=$(date +%s)
  rehost P3 n2 n2 && { record "S3 re-host" PASS "source N2 alive, $(( $(date +%s) - T0 ))s"; after_checks P3; }

  # ABORT: the import fails after the load; give up as the RUNBOOK says (abort shape, signed by the owner, loaded on the source)
  SCN=ABORT; T0=$(date +%s); D=$RUN/parties/PA/abort; S=$(stem PA); mkdir -p "$D"; reconnect_new
  if steps_1_to_5 PA nj "$D" && step "6 export (S)" k_export PA nj newnode "$(cat "$D/offset")" "$D/acs"; then
    mkdir -p "$D/bad"; head -c 200 "$D/acs/$S.acs" > "$D/bad/$S.acs"; cp "$D/acs/$S.party" "$D/bad/"
    expect_fail "7 import of a damaged ACS" 'DESERIALIZATION|INVALID|corrupt' k_import PA newnode "$D/bad/$S.acs" "$(sha256sum "$D/bad/$S.acs" | cut -d' ' -f1)"
    out=$(kit newnode propose-abort --party "$(party PA)" --remove-uid "$(uid newnode)" --out-dir "$D/T3" 2>&1); rc=$?; log "   $out"
    if (( rc != 0 )) && [[ $out == *"needs --unsigned"* ]]; then record "ABORT plain propose-abort refused" PASS "$(lastline "$out")"
    else record "ABORT plain propose-abort refused" FAIL "$(lastline "$out")"; fi
    if abort_onboarding PA nj qs "$D"; then
      check "back to the old hosting" check_hosting PA nj 2 n2 nj qs
      check "no proposal left" no_proposals nj PA
    fi
    reconnect_new
  fi

  # GUARD: the target reconnects after the activation; the kit's import must refuse and point to the backup
  SCN=GUARD; T0=$(date +%s); D=$RUN/parties/PG/guard; S=$(stem PG); mkdir -p "$D"; reconnect_new
  if steps_1_to_5 PG nj "$D" && step "6 export (S)" k_export PG nj newnode "$(cat "$D/offset")" "$D/acs" &&
     step "T reconnects (mistake)" k_reconnect newnode && step "T saw the activation" wait_serial newnode PG $(( $(cat "$D/serial") + 1 )) &&
     step "isolate (T) again" k_isolate newnode; then
    expect_fail "import refused" 'backup' k_import PG newnode "$D/acs/$S.acs" "$(cat "$D/acs/sha.msg")"
    abort_onboarding PG nj qs "$D" && check "cleanup: back to the old hosting" check_hosting PG nj 2 n2 nj qs
    reconnect_new
  fi
fi

SCN=S1; T0=$(date +%s); reconnect_new
step "kill -9 N2" kill_n2 && rehost P nj qs && { record "S1 re-host" PASS "N2 killed, source NJ, $(( $(date +%s) - T0 ))s"; after_checks P; }

# ---------- S-issuer: all hosts of P2 lost (N2 was its only host); RUNBOOK "All hosts lost": topology steps 1-5,
# the issuer's snapshot (repair ExportAcs: the issuer's side, not in the kit) and the kit's import-snapshot
export_snapshot() { # hint issuer dir: the snapshot file and its sha256 "message"
  mkdir -p "$3"; grpc "$2" "$(jq -nc --arg p "$(party "$1")" --arg s "$(sync_id)" --argjson o "$(ledger_end "$2")" '{party_ids: [$p], synchronizer_id: $s, ledger_offset: $o}')" \
    $RS/ExportAcs > "$3/export.json" || { cat "$3/export.json"; return 1; }
  jq -r .chunk "$3/export.json" | base64 -d > "$3/snapshot.acs"; sha256sum "$3/snapshot.acs" | cut -d' ' -f1 > "$3/sha.msg"
  echo "snapshot: $(wc -c < "$3/snapshot.acs") bytes, sha256 $(cat "$3/sha.msg")"
}
carried() { local a; a=$(acs "$2" "$1") || return 1; grep -q ':Iou:Iou ' <<< "$a" || { echo "Iou missing on $2"; return 1; }
  echo "carried: Iou; not carried: $(grep -q ':Iou:Dummy ' <<< "$a" && echo "nothing (Dummy present?)" || echo "Dummy (only $1 is a stakeholder)")"; }
if [[ $MODE == full ]]; then
  SCN=S-issuer; T0=$(date +%s); D=$RUN/parties/P2/si; S=$(stem P2); mkdir -p "$D"; TA2=127.0.0.1:${ADMIN[newnode2]}
  if step "N2 gone" kill_n2 &&
     step "1 propose (T)" k_propose P2 newnode2 "$D/T" &&
     step "2 reading (ISSUER)" k_current P2 issuer "$D/S" && step "2 serial" serial_of issuer P2 "$D/serial" &&
     step "3 sign add (owner)" w_sign P2 add "$D/T" "$D/S" "$(cat "$D/serial")" "$D/T/$S.signed.b64" \
       --add-uid "$(uid newnode2)" --permission OBSERVATION --hosts "$(typed n2:CONFIRMATION)" --threshold 1 &&
     step "4 isolate (T)" k_isolate newnode2 && step "5 load (ISSUER)" k_load issuer "$D/T/$S.signed.b64" &&
     step "5 effective" wait_serial issuer P2 $(( $(cat "$D/serial") + 1 )) &&
     step "issuer snapshot" export_snapshot P2 issuer "$D/snap" &&
     step "7 import-snapshot (T)" kit newnode2 import-snapshot --file "$D/snap/snapshot.acs" --party "$(party P2)" --sha256 "$(cat "$D/snap/sha.msg")" --confirm "$TA2" &&
     step "8 offset (T)" k_offset newnode2 "$D/offset_t" --ago-s 0 && step "8 reconnect (T)" k_reconnect newnode2 &&
     step "8 clear-flag (T)" k_clear P2 newnode2 "$(cat "$D/offset_t")" &&
     step "9 reading (ISSUER)" k_current P2 issuer "$D/S2" && step "9 serial" serial_of issuer P2 "$D/serial2" &&
     step "9 propose-final (T)" kit newnode2 propose-final --party "$(party P2)" --hosts "$(uid newnode2)" --remove-uid "$(uid n2)" --threshold 1 --out-dir "$D/T2" &&
     step "9 sign final (owner)" w_sign P2 final "$D/T2" "$D/S2" "$(cat "$D/serial2")" "$D/T2/$S.signed.b64" \
       --final-hosts "$(uid newnode2)" --removed "$(uid n2)" --threshold 1 &&
     step "9 load (T)" k_load newnode2 "$D/T2/$S.signed.b64" && step "9 effective" wait_serial issuer P2 $(( $(cat "$D/serial2") + 1 )); then
    record "S-issuer re-host" PASS "kit topology + import-snapshot, $(( $(date +%s) - T0 ))s"
    check "hosting" check_hosting P2 issuer 1 newnode2
    check "carried" carried P2 newnode2
    check "Call via NEW2" call_iou P2 newnode2
  fi
fi
finish
