# Helpers for scenario.sh (sourced; it sets RUN, CANTON_HOME, G, NODE, OFFPR, SIGNER, DAR, LOG, PSID).
# A step function writes its files under $RUN and prints a short line; a non-zero return is a failed step.
TR=com.digitalasset.canton.topology.admin.v30.TopologyManagerReadService
TW=com.digitalasset.canton.topology.admin.v30.TopologyManagerWriteService
RS=com.digitalasset.canton.admin.participant.v30.ParticipantRepairService
SC=com.digitalasset.canton.admin.participant.v30.SynchronizerConnectivityService
declare -A ADMIN=([n2]=7012 [nj]=7022 [qs]=7032 [newnode]=7042 [issuer]=7052 [newnode2]=7062)

json_url() { echo "http://127.0.0.1:$(( ${ADMIN[$1]} + 1 ))"; }
uid() { jq -r --arg n "$1" '.[$n]' "$RUN/participants.json"; }
sync_id() { cat "$RUN/synchronizer_id"; }
pdir() { echo "$RUN/parties/$1"; }
party() { cat "$(pdir "$1")/party_id"; }
stem() { party "$1" | sed -e 's/::/__/g' -e 's/[^A-Za-z0-9_.-]/_/g'; }
uuid() { cat /proc/sys/kernel/random/uuid; }
short() { sed -E 's/::1220[0-9a-f]{60}//g'; }
log() { echo "$(date -u +%H:%M:%S) $*" >> "$LOG"; }
grpc() { "$G" -plaintext -max-msg-sz 1073741824 -d "$2" "127.0.0.1:${ADMIN[$1]}" "$3"; }   # node json method
grpc_file() { "$G" -plaintext -max-msg-sz 1073741824 -d @ "127.0.0.1:${ADMIN[$1]}" "$3" < "$2"; }
post() { curl -sS --fail-with-body --max-time 180 -H 'Content-Type: application/json' -d @"$2" "$(json_url "$1")$3"; }
ledger_end() { curl -sS --fail-with-body "$(json_url "$1")/v2/state/ledger-end" | jq -e '.offset'; }
kit() { local n=$1 c=$2; shift 2; $OFFPR "$c" --admin "127.0.0.1:${ADMIN[$n]}" --psid "$PSID" "$@"; }
typed() { local h out=(); for h in "$@"; do out+=("$(uid "${h%%:*}"):${h##*:}"); done; (IFS=,; echo "${out[*]}"); }  # n2:CONFIRMATION ..
uids() { local h out=(); for h in "$@"; do out+=("$(uid "$h")"); done; (IFS=,; echo "${out[*]}"); }

# ---------- JVMs
start_jvm() { # name conf bootstrap heap [canton-home]
  local d=$RUN/$1 home=${5:-$CANTON_HOME}; mkdir -p "$d"
  ( cd "$d" || exit 1
    export JAVA_OPTS="-Xms256m -Xmx$4 -XX:+UseG1GC -XX:MaxMetaspaceSize=512m -Dlocalnet.pv=$PV -Dlocalnet.out=$d"
    nohup "$home/bin/canton" daemon --no-tty -c "$2" --bootstrap "$3" --log-file-name "$d/log/canton.log" > "$d/stdout.log" 2>&1 &
    echo $! > "$d/canton.pid" )   # a simple command: $! is the java pid (nohup and bin/canton exec into it)
}
wait_jvm() { # name timeout-s
  local d=$RUN/$1 t=0
  until grep -q 'LOCALNET READY' "$d/stdout.log" 2>/dev/null; do
    kill -0 "$(cat "$d/canton.pid")" 2>/dev/null || { tail -5 "$d/stdout.log"; return 1; }
    (( t++ >= $2 )) && { echo "timeout"; return 1; }
    sleep 1
  done
  echo "$1 ready after ${t}s"
}
stop_jvms() {
  local f
  for f in "$RUN"/*/canton.pid; do [[ -f $f ]] && kill "$(cat "$f")" 2>/dev/null; done
  for _ in $(seq 1 40); do
    local alive=0
    for f in "$RUN"/*/canton.pid; do [[ -f $f ]] && kill -0 "$(cat "$f")" 2>/dev/null && alive=1; done
    (( alive )) || break; sleep 1
  done
  for f in "$RUN"/*/canton.pid; do [[ -f $f ]] && kill -9 "$(cat "$f")" 2>/dev/null; rm -f "$f"; done
  pkill -KILL -f "java.*localnet[.]out=$RUN/" 2>/dev/null
  return 0
}

# ---------- parties and contracts (JSON Ledger API, as the relay does)
onboard() { # hint threshold host1 [host...]: external Ed25519 party, generate-topology on host1, allocate on every host
  local hint=$1 th=$2; shift 2; local hosts=("$@") d i h; d=$(pdir "$hint"); mkdir -p "$d"
  openssl genpkey -algorithm ed25519 -outform DER -out "$d/private.der" 2>/dev/null
  openssl pkey -inform DER -in "$d/private.der" -pubout -outform DER -out "$d/public.der" 2>/dev/null
  openssl pkey -inform DER -in "$d/private.der" -out "$d/key.pem" 2>/dev/null; chmod 600 "$d/key.pem"
  jq -n --arg s "$(sync_id)" --arg h "$hint" --arg k "$(base64 -w0 "$d/public.der")" --argjson t "$th" \
    --argjson o "$(for h in "${hosts[@]:1}"; do uid "$h"; done | jq -R . | jq -sc .)" '{synchronizer: $s, partyHint: $h,
    otherConfirmingParticipantUids: $o, confirmationThreshold: $t,
    publicKey: {format: "CRYPTO_KEY_FORMAT_DER_X509_SUBJECT_PUBLIC_KEY_INFO", keyData: $k, keySpec: "SIGNING_KEY_SPEC_EC_CURVE25519"}}' > "$d/generate.req.json"
  post "${hosts[0]}" "$d/generate.req.json" /v2/parties/external/generate-topology > "$d/generate.json" || return 1
  jq -r .partyId "$d/generate.json" > "$d/party_id"; jq -r .publicKeyFingerprint "$d/generate.json" > "$d/fp"
  jq -r .multiHash "$d/generate.json" | base64 -d > "$d/multihash.bin"
  openssl pkeyutl -sign -inkey "$d/private.der" -keyform DER -rawin -in "$d/multihash.bin" -out "$d/multihash.sig" || return 1
  local txs; txs=$(jq -c '.topologyTransactions | map({transaction: .})' "$d/generate.json")
  for i in "${!hosts[@]}"; do
    h=${hosts[$i]}
    if (( i == 0 )); then
      jq -n --arg s "$(sync_id)" --argjson t "$txs" --arg sig "$(base64 -w0 "$d/multihash.sig")" --arg fp "$(cat "$d/fp")" '{synchronizer: $s,
        onboardingTransactions: $t, multiHashSignatures: [{format: "SIGNATURE_FORMAT_CONCAT", signature: $sig, signedBy: $fp,
        signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519"}]}' > "$d/allocate.$h.req.json"
    else
      jq -n --arg s "$(sync_id)" --argjson t "$txs" '{synchronizer: $s, onboardingTransactions: $t}' > "$d/allocate.$h.req.json"
    fi
    post "$h" "$d/allocate.$h.req.json" /v2/parties/external/allocate > "$d/allocate.$h.json" || return 1
  done
  for h in "${hosts[@]}"; do
    for _ in $(seq 1 60); do
      [[ $(curl -sS "$(json_url "$h")/v2/parties/$(jq -rn --arg p "$(party "$hint")" '$p|@uri')" | jq -r '.partyDetails[0].isLocal // false') == true ]] && continue 2
      sleep 1
    done
    echo "$hint not local on $h"; return 1
  done
  echo "$hint=$(party "$hint" | short) on ${hosts[*]} threshold $th"
}
seed_iou() { # hint amount: the registrar on ISSUER creates Iou(payer = registrar, owner = party)
  local d; d=$(pdir "$1")
  jq -n --arg r "$(cat "$RUN/registrar_id")" --arg p "$(party "$1")" --arg a "$2" --arg s "$(sync_id)" --arg c "iou-$(uuid)" '{
    commands: [{CreateCommand: {templateId: "#CantonExamples:Iou:Iou",
      createArguments: {payer: $r, owner: $p, amount: {value: $a, currency: "CC"}, viewers: []}}}],
    userId: "localnet", commandId: $c, actAs: [$r], synchronizerId: $s}' > "$d/iou.req.json"
  post issuer "$d/iou.req.json" /v2/commands/submit-and-wait | jq -c '{iou: .updateId}'
}
px() { # hint host tag commands-json: prepare on host, the party key signs the hash, executeAndWait on host
  local d f; d=$(pdir "$1"); f="$d/px-$3"
  jq -n --arg p "$(party "$1")" --arg s "$(sync_id)" --arg c "$3-$(uuid)" --argjson cmds "$4" '{userId: "localnet", commandId: $c,
    commands: $cmds, actAs: [$p], readAs: [], disclosedContracts: [], synchronizerId: $s, packageIdSelectionPreference: [],
    verboseHashing: false}' > "$f.prepare.req.json"
  post "$2" "$f.prepare.req.json" /v2/interactive-submission/prepare > "$f.prepare.json" || { cat "$f.prepare.json"; return 1; }
  jq -r .preparedTransactionHash "$f.prepare.json" | base64 -d > "$f.hash.bin"
  openssl pkeyutl -sign -inkey "$d/private.der" -keyform DER -rawin -in "$f.hash.bin" -out "$f.sig" || return 1
  jq -n --slurpfile r "$f.prepare.json" --arg p "$(party "$1")" --arg fp "$(cat "$d/fp")" --arg sig "$(base64 -w0 "$f.sig")" --arg id "$(uuid)" '{
    preparedTransaction: $r[0].preparedTransaction, hashingSchemeVersion: $r[0].hashingSchemeVersion,
    partySignatures: {signatures: [{party: $p, signatures: [{format: "SIGNATURE_FORMAT_CONCAT", signature: $sig, signedBy: $fp,
      signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519"}]}]},
    deduplicationPeriod: {Empty: {}}, submissionId: $id, userId: "localnet"}' > "$f.execute.req.json"
  post "$2" "$f.execute.req.json" /v2/interactive-submission/executeAndWait > "$f.execute.json" || { cat "$f.execute.json"; return 1; }
  jq -c --arg t "$3" --arg h "$2" '{($t): .updateId, via: $h}' "$f.execute.json"
}
dummy() { px "$1" "$2" dummy "$(jq -nc --arg p "$(party "$1")" '[{CreateCommand: {templateId: "#CantonExamples:Iou:Dummy", createArguments: {party: $p}}}]')"; }
acs() { # node hint: "<templateId> <contractId>" lines, sorted
  local end; end=$(ledger_end "$1") || return 1
  curl -sS --fail-with-body -H 'Content-Type: application/json' -d "$(jq -nc --arg p "$(party "$2")" --argjson o "$end" '{
    eventFormat: {filtersByParty: {($p): {cumulative: [{identifierFilter: {WildcardFilter: {value: {includeCreatedEventBlob: false}}}}]}},
      verbose: false}, activeAtOffset: $o}')" "$(json_url "$1")/v2/state/active-contracts" |
    jq -r '.[] | .contractEntry.JsActiveContract.createdEvent? | select(. != null) | "\(.templateId) \(.contractId)"' | sort
}
acs_equal() { # hint nodeA nodeB
  local a b; a=$(acs "$2" "$1") || return 1; b=$(acs "$3" "$1") || return 1
  [[ -n $a && $a == "$b" ]] || { echo "ACS differ: $2=[$(awk '{print $1}' <<< "$a" | sed 's/.*://' | paste -sd' ')] $3=[$(awk '{print $1}' <<< "$b" | sed 's/.*://' | paste -sd' ')]"; return 1; }
  echo "$(wc -l <<< "$a") contracts equal on $2 and $3: $(awk '{split($1, t, ":"); printf "%s ", t[3]}' <<< "$a")"
}
call_iou() { # hint host: the owner exercises Iou.Call (controller owner) through prepare/execute on host
  local line; line=$(acs "$2" "$1" | grep -m1 ':Iou:Iou ') || { echo "no Iou of $1 on $2"; return 1; }
  px "$1" "$2" call "$(jq -nc --arg t "${line%% *}" --arg c "${line##* }" '[{ExerciseCommand: {templateId: $t, contractId: $c, choice: "Call", choiceArgument: {}}}]')"
}

# ---------- topology reads (v30 view, as the kit reads it)
ptp() { # node hint [proposals]
  grpc "$1" "$(jq -nc --arg s "$(sync_id)" --arg p "$(party "$2")" --argjson pr "${3:-false}" \
    '{base_query: {store: {synchronizer: {id: $s}}, head_state: {}, proposals: $pr}, filter_party: $p}')" $TR/ListPartyToParticipant
}
show_ptp() {
  ptp "$1" "$2" | jq -r '.results[0] | "serial=\(.context.serial) threshold=\(.v30.threshold) hosts=\([.v30.participants[] | (.participantUid|split("::")[0]) + ":" + (.permission|sub("PARTICIPANT_PERMISSION_";"")) + (if .onboarding then "+onb" else "" end)] | join(","))"'
}
wait_serial() { # node hint serial
  for _ in $(seq 1 90); do
    [[ $(ptp "$1" "$2" | jq '.results[0].context.serial // 0') -ge $3 ]] && { show_ptp "$1" "$2"; return 0; }
    sleep 1
  done
  echo "serial $3 not seen on $1: $(show_ptp "$1" "$2")"; return 1
}
check_hosting() { # hint reader threshold host...: exactly these Confirmation hosts, the threshold, latest change signed by the party
  local hint=$1 reader=$2 th=$3; shift 3
  local hosts; hosts=$(for h in "$@"; do uid "$h"; done | jq -R . | jq -sc 'sort')
  ptp "$reader" "$hint" > "$RUN/tmp.ptp.json" || return 1
  jq -e --argjson h "$hosts" --argjson th "$th" --arg fp "$(cat "$(pdir "$hint")/fp")" '.results[0] as $r |
    $r.v30.threshold == $th and ([$r.v30.participants[].participantUid] | sort) == $h
    and all($r.v30.participants[]; .permission == "PARTICIPANT_PERMISSION_CONFIRMATION" and .onboarding == null)
    and ($r.context.signedByFingerprints | index($fp)) != null' "$RUN/tmp.ptp.json" > /dev/null \
    || { echo "unexpected: $(show_ptp "$reader" "$hint")"; return 1; }
  echo "$(show_ptp "$reader" "$hint"), signed by the party"
}
no_proposals() { # node hint
  local n; n=$(ptp "$1" "$2" true | jq '.results // [] | length'); (( n == 0 )) && echo "no proposal of $2 on $1" || { echo "$n proposal(s) of $2 left on $1"; return 1; }
}

# ---------- kit (node operator) and wallet (owner)
serial_of() { # node hint out: the active serial as `status` prints it (the number the operator types)
  kit "$1" status --party "$(party "$2")" | short | tee /dev/stderr | awk '/^active/ {for (i = 1; i <= NF; i++) if ($i ~ /^serial=/) {sub("serial=", "", $i); print $i; exit}}' > "$3"
  [[ -s $3 ]]
}
k_propose() { kit "$2" propose --party "$(party "$1")" --add-uid "$(uid "$2")" --permission OBSERVATION --out-dir "$3" | short &&
              kit "$2" wait-proposal --party "$(party "$1")" --add-uid "$(uid "$2")"; }                   # hint target dir
k_current() { kit "$2" current --party "$(party "$1")" --out-dir "$3" | short; }                           # hint node dir
k_isolate() { kit "$1" isolate --confirm "127.0.0.1:${ADMIN[$1]}" | short; }
k_reconnect() { kit "$1" reconnect --confirm "127.0.0.1:${ADMIN[$1]}" | short; }
k_offset() { kit "$1" offset "${@:3}" | tee "$2"; [[ $(cat "$2") =~ ^[0-9]+$ ]]; }                          # node out [--ago-s 0]
k_abort() { kit "$2" propose-abort --unsigned --party "$(party "$1")" --remove-uid "$(uid newnode)" --out-dir "$3" | short; }  # hint source dir
k_load() { kit "$1" load --file "$2" | short; }
k_export() { # hint source target offset dir; the sha256 "message" goes to dir/sha.msg
  mkdir -p "$5"; kit "$2" export --party "$(party "$1")" --target-uid "$(uid "$3")" --offset "$4" --out-dir "$5" | short | tee "$5/export.out" &&
  grep -o 'sha256 [0-9a-f]\{64\}' "$5/export.out" | cut -d' ' -f2 > "$5/sha.msg" && [[ -s $5/sha.msg ]]
}
k_import() { # hint target file sha256
  kit "$2" import --file "$3" --party "$(party "$1")" --sha256 "$4" --confirm "127.0.0.1:${ADMIN[$2]}" | short
}
k_clear() { kit "$2" clear-flag --party "$(party "$1")" --offset "$3" --wait --timeout-s 300 | tail -1; }      # hint target offset
w_sign() { # hint shape dirT dirS serial out args...: the owner checks and signs (or refuses); dirT holds proposal + target-current
  local hint=$1 shape=$2 dt=$3 ds=$4 serial=$5 out=$6; shift 6; local s; s=$(stem "$hint")
  $SIGNER --shape "$shape" --in "${W_IN:-$dt/$s.proposal.b64}" --out "$out" --current "${W_CUR1:-$ds/$s.current.b64}" \
    --current "${W_CUR2:-$dt/$s.target-current.b64}" --serial "$serial" --party "$(party "$hint")" --key-file "$(pdir "$hint")/key.pem" "$@" 2>&1 | short
  return "${PIPESTATUS[0]}"
}

# GenerateTransactions on ISSUER (writes no store): a Canton-encoded proposal from a reader's current mapping and a jq edit
gen_proposal() { # hint reader out jq-edit (over {serial, ptp})
  ptp "$2" "$1" > "$3.cur.json" || return 1
  jq --arg ps "$PSID" '.results[0] as $r | {serial: ($r.context.serial + 1), ptp: {party: $r.v30.party, threshold: $r.v30.threshold,
      participants: [$r.v30.participants[] | {participant_uid: .participantUid, permission: .permission} + (if .onboarding then {onboarding: {}} else {} end)],
      party_signing_keys: $r.v30.partySigningKeys}} | '"$4"' | {proposals: [{operation: "TOPOLOGY_CHANGE_OP_ADD_REPLACE", serial: .serial,
      store: {synchronizer: {physical_id: $ps}}, v30: {party_to_participant: .ptp}}]}' "$3.cur.json" > "$3.req.json" || return 1
  grpc_file issuer "$3.req.json" $TW/GenerateTransactions > "$3.json" || { cat "$3.json"; return 1; }
  python3 -I "$HERE/tamper.py" wrap "$3.json" - "$3"
}
host_add() { echo ".ptp.participants += [{participant_uid: \"$(uid "$1")\", permission: \"PARTICIPANT_PERMISSION_$2\"${3:-}}]"; }
