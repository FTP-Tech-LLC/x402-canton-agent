# Moving a party to a new node: operator runbook

The **owner** holds the party's key and signs. You never see a key, and this kit never signs anything.

- **SOURCE**: a node that hosts the party now. It loads the owner's signed proposal and exports the party's contracts.
- **TARGET**: the new node. It proposes the hosting, imports, reconnects and clears the onboarding flag.
- **OWNER**: checks each proposal and signs it with `canton-agent-wallet rehost sign`.

Files move only like this:

| File | From | To |
| --- | --- | --- |
| `$STEM.proposal.b64`, `$STEM.target-current.b64` | TARGET | OWNER |
| `$STEM.current.b64`, and the serial typed by you | SOURCE | OWNER |
| `$STEM.signed.b64` | OWNER | **SOURCE**, which loads it |
| `vet.json` (`vetting-diff.mjs snapshot`, not secret) | SOURCE and TARGET | each other |
| `$STEM.acs`, `$STEM.party`, and the sha256 in a separate message | SOURCE | TARGET |

`$P` is the party id; `$STEM` is `$P` with `::` written as `__`. Every command is
`node offpr.mjs <command> --admin <host:port> --psid <physical synchronizer id> [auth]`, and `node offpr.mjs --help`
lists the commands. Set once, on your node's side:

```bash
S=(--admin <source admin address> --psid $PSID [auth])    # see "Auth"
T=(--admin <target admin address> --psid $PSID [auth])
mkdir -p out/S out/T
```

## Prerequisites

- Node.js 22 or 24, and the kit: `npm i -g --ignore-scripts @ftptech/canton-party-replication@1.1.0`. It installs
  `canton-party-replication`, which is this runbook's `node offpr.mjs`, and `canton-vetting-diff`, `canton-upload-dars`,
  `canton-watch-connection` for the other three scripts. From a checkout of this directory instead:
  `npm ci --omit=dev --ignore-scripts`. Either way the shipped `npm-shrinkwrap.json` pins every dependency, and
  `node --test` in a checkout runs the kit's own tests; they need no node.
- Canton 3.7 or later (Splice 0.10.x), admin API v30 on its gRPC port (5002 in Splice), reachable from where you run the kit:
  - docker compose: on the participant host, `127.0.0.1:5002` if the port is published, otherwise the participant
    container's IP (`docker inspect`), or run the kit inside the compose network:
    `docker run --rm --network <compose network> -v "$PWD:/kit" -w /kit node:24 node offpr.mjs ... --admin participant:5002`;
  - Helm: `kubectl -n <namespace> port-forward svc/<participant service> 5002:5002`, then `--admin 127.0.0.1:5002`.
- The physical synchronizer id: `node offpr.mjs psid --admin <addr> [auth]` (no `--psid` needed) prints
  `<alias> physical=<psid> healthy=true`. Put `<psid>` into `$PSID`; the source and the target must print the same one.
  `::36-N` is protocol version 36 (topology v30), `::37-N` is 37 (v31): the kit follows it, `--topology-pv` overrides it.
- TARGET, before step 1: vet every package the party's contracts use. Each node takes a snapshot and you compare them:

  ```bash
  node vetting-diff.mjs snapshot "${S[@]}" --participant <source uid> --out out/S/vet.json   # on the source
  node vetting-diff.mjs snapshot "${T[@]}" --participant <target uid> --out out/T/vet.json   # on the target
  node vetting-diff.mjs diff out/S/vet.json out/T/vet.json
  ```

  The `NOT on` count must be 0. Missing packages: `node upload-dars.mjs "${T[@]}" --dir <dars> --reference out/S/vet.json --synchronizer-id <id>`,
  with each DAR named `<name>-<version>.dar` (it is pinned to the source's package id).
- TARGET, from step 4 to step 8: the **validator app and anything else that connects the participant stays STOPPED**
  (compose: stop the `validator` service; Helm: scale the validator app to 0). A reconnect, however short, is the activation.
  `node watch-connection.mjs "${T[@]}" --minutes 15 --every 15` exits 3 the moment the node is connected.

### Auth

| Your admin API | Flags |
| --- | --- |
| plain gRPC (a local, private or port-forwarded address) | none |
| TLS | `--tls` (system CAs) or `--ca-file ca.pem` |
| bearer token | `--token-file token.txt` (header `authorization: Bearer <file contents>`) |
| another secret header (a hosted node that wants its key in its own header) | `--header NAME --header-file key.txt` |
| TLS through a port forward or tunnel | add `--authority <name in the server certificate>` |

Secrets are read from files, never from arguments. A token or header is sent over TLS, which `--token-file` and
`--header` turn on, except to a loopback address (`127.0.0.1`, `localhost`, `[::1]`): there it goes as is, for a
`kubectl port-forward` or an `ssh -L` tunnel to an admin API that wants a token.

## Steps

### 1. TARGET: propose the hosting, with the onboarding flag

```bash
node offpr.mjs propose "${T[@]}" --party $P --add-uid <target participant uid> --permission OBSERVATION --out-dir out/T --dry-run
node offpr.mjs propose "${T[@]}" --party $P --add-uid <target participant uid> --permission OBSERVATION --out-dir out/T
node offpr.mjs wait-proposal "${T[@]}" --party $P --add-uid <target participant uid>
```

`--dry-run` prints the hosts the proposal would carry (the current hosts plus yours as `OBSERVATION`) and sends nothing.
The real run prints `proposed <P> serial N+1 (node signatures: 1)`. `wait-proposal` prints `all 1 proposal(s) stored on this node`
once the stored proposal is the next one (serial = active + 1). Send `out/T/$STEM.proposal.b64`, `out/T/$STEM.target-current.b64`
and your participant uid (the owner's `--add-uid`) to the owner. **Do not isolate before `wait-proposal` has printed**: the import looks for this proposal in the target's own
store and fails without it (`PARTY_ACS_IMPORT_MISSING_ONBOARDING_MAPPING`).

### 2. SOURCE: the independent reading

```bash
node offpr.mjs status "${S[@]}" --party $P
node offpr.mjs current "${S[@]}" --party $P --out-dir out/S
```

`status` prints `active   <P> serial=N keys=yes hosts=... threshold=...` and `proposal ... serial=N+1 ...:OBSERVATION+onboarding`.
Send the owner `out/S/$STEM.current.b64` and, **in a separate message typed by you**, the serial `N`.

### 3. OWNER: sign

The owner runs `canton-agent-wallet rehost sign --shape add ...` with the hosts and threshold it knows and sends
`$STEM.signed.b64` **to the SOURCE**. It signs only a proposal that adds exactly this one host with the onboarding flag
and changes nothing else. If it answers `REFUSED`, stop: nothing has changed yet.

### 4. TARGET: isolate, back up, tell the source

```bash
node offpr.mjs isolate "${T[@]}" --confirm <target admin address>
```

Expected: `manualConnect=true for <alias>`, then `connected now: []`. If the node is **still connected**, stop.
Back up the target's database **now**: you restore this state if step 7 goes wrong. Then tell the source
**"target isolated, connected now: []"**. The target stays isolated until step 8.

### 5. SOURCE: wait for that message, then offset and load

**Load only after the target has told you `connected now: []`.** The load is the activation: a target that is still
connected sees it and can no longer take the import.

```bash
OFFSET=$(node offpr.mjs offset "${S[@]}"); echo $OFFSET
node offpr.mjs load "${S[@]}" --file $STEM.signed.b64
node offpr.mjs status "${S[@]}" --party $P
```

`load` prints `loaded $STEM.signed.b64`; `status` shows serial N+1 `active` with the target as `OBSERVATION+onboarding`.

### 6. SOURCE: export the contracts

```bash
node offpr.mjs export "${S[@]}" --party $P --target-uid <target participant uid> --offset $OFFSET --out-dir out/acs
```

It prints `exported <P>: <bytes> bytes in <n> chunk(s), <s>s, sha256 <hex>`. An existing export is skipped (`--force` redoes it),
and `--export-timeout-s` raises the 15-minute limit for a big party. Several parties: `--parties-file` and `--parallel 4`.
Send the target `out/acs/$STEM.acs` and `out/acs/$STEM.party`, and the sha256 **in a separate message**.

### 7. TARGET: import

```bash
node offpr.mjs import "${T[@]}" --file out/acs/$STEM.acs --party $P --sha256 <hex from the source's message> --confirm <target admin address>
```

It prints `imported <P>: <bytes> bytes` and writes `$STEM.imported`. The import mode is VALIDATION. The import refuses:

- a connected node;
- a node whose own store already shows the onboarding mapping **active**: it saw the activation. Restore its database from
  the step 4 backup, keep it isolated, import again;
- a missing `--sha256`, or a hash that differs;
- a file of another party than `--party`;
- a file imported before (`--force` only after the target's database was restored).

Several parties: one run per file.

### 8. TARGET: reconnect, clear the onboarding flag

```bash
OFFSET_T=$(node offpr.mjs offset "${T[@]}" --ago-s 0); echo $OFFSET_T
node offpr.mjs reconnect "${T[@]}" --confirm <target admin address>
node offpr.mjs clear-flag "${T[@]}" --party $P --offset $OFFSET_T --wait
```

`clear-flag` prints JSON until it ends with `"onboarded":true`. It can take minutes and is safe to run again.
Then start the validator app.

### 9. Final host set (only when the old host leaves)

Clearing the flag moved the active mapping on: **read the serial from `status`** (usually N+2). Then:

```bash
node offpr.mjs current "${S[@]}" --party $P --out-dir out/S2
node offpr.mjs propose-final "${T[@]}" --party $P --hosts <final uid,uid,..> --remove-uid <leaving uid> --threshold <n> --out-dir out/T2
```

Exchange the files as in steps 2 and 3, with `--shape final`: the owner lists the final hosts and the removed ones, which
together must be exactly the current hosts. The new directories (`out/S2`, `out/T2`) keep the files of steps 1 and 2.
The signed file goes to the **target**: `node offpr.mjs load "${T[@]}" --file $STEM.signed.b64`.

## Safety rules

1. The target writes its proposal, and `wait-proposal` confirms it, **before** the target is isolated.
2. The target is isolated **before the source loads**, not only before the import, and stays isolated until the import succeeded.
3. The validator app stays stopped while the target is isolated.
4. Import only with the sha256 the source sent separately.
5. The import mode is VALIDATION (the kit sets it). Take the backup after isolate.
6. `load` and `import` take one file at a time, never a directory.
7. Nothing in this kit signs: every signature comes from the owner.

## Verify

On both nodes, `node offpr.mjs status <node> --party $P`: the target is a host without `+onboarding`, the serial is the
latest, the threshold is the agreed one, and after step 9 the old host is gone. The owner checks a balance read through
the new node. A party still `+onboarding` is not finished: run `clear-flag --wait` again.

## Rollback

- **Before step 5 (nothing loaded):** `node offpr.mjs reconnect "${T[@]}" --confirm ...`. Delete the local files, including
  `$STEM.signed.b64` at the SOURCE and at the OWNER: a signed file that is kept can be loaded later by mistake. The target's
  proposal without the owner's signature does nothing.
- **After step 5, the import failed:** do not reconnect the target. Restore its database from the step 4 backup (a restore
  is a restart: keep the validator app off) and repeat steps 6 and 7; the export can be redone from the same `$OFFSET`.
  While the target is `+onboarding`, the old hosts keep confirming and the party keeps working.
- **Give up while the target is still `+onboarding`** (after the load): the TARGET STAYS ISOLATED the whole time. Run nothing
  on it that changes topology: it never saw the activation, and once it reconnects, its own signature alone removes it,
  without the owner. Everything below runs on connected nodes. `$Q` is the admin address and auth of ANY other participant
  connected to the synchronizer; it does not have to host the party.
  1. Two fresh readings after the load, from two different nodes. The SOURCE runs
     `node offpr.mjs current "${S[@]}" --party $P --out-dir out/S3`; the operator of the other participant runs
     `node offpr.mjs current "${Q[@]}" --party $P --out-dir out/Q3` on their node and sends the file to the owner.
     Rename them `S.current.b64` and `Q.current.b64` for the owner. `node offpr.mjs status "${S[@]}" --party $P` gives
     the active serial (`N+1`, the target `+onboarding`).
  2. SOURCE: `node offpr.mjs propose-abort --unsigned "${S[@]}" --party $P --remove-uid <target-uid> --out-dir out/S3`
     writes `$STEM.proposal.b64`, without a node signature. Without `--unsigned` the command is refused.
  3. OWNER, with `$STEM.proposal.b64`, `S.current.b64`, `Q.current.b64` and the serial:

     <!-- docs-test: abort -->
     ```bash
     canton-agent-wallet rehost sign --shape abort --party <party> --in $STEM.proposal.b64 --out $STEM.abort.signed.b64 \
       --current S.current.b64 --current Q.current.b64 --serial <serial> --remove-uid <target-uid> \
       --hosts <hosts-that-stay> --threshold <n>
     ```

     `--hosts` lists only the hosts that stay (`uid:PERMISSION,...`), not the onboarding host; `--serial` is the active
     serial read on the source. Send `$STEM.abort.signed.b64` to the source.
  4. SOURCE: `node offpr.mjs load "${S[@]}" --file $STEM.abort.signed.b64`, then `status`: the old hosts, no `+onboarding`, no proposal.
  5. TARGET: restore its database from the step 4 backup, or discard it. Reconnect it only once the party no longer lists it.
- **After the flag is cleared (step 8):** the target is a full host. Remove it with `propose-final` (step 9, with the old hosts).
- **After step 9:** only a new cycle, with the old host as the target.

## All hosts lost: a snapshot instead of an export

When no host of the party is left to export from, there is no SOURCE, and the new node does every node-side step:

- It proposes (step 1), waits for the proposal, isolates itself (step 4) and reads the current mapping with `current`,
  besides the `target-current` that `propose` writes. It does NOT load the signed file itself: a load on an isolated node
  never reaches the synchronizer. Any CONNECTED participant loads it, for instance the issuer's node
  (`node offpr.mjs load <that node> --file $STEM.signed.b64`), and the new node's `current` is replaced by a reading from that node.
- The owner signs as usual (step 3) with two readings: the new node's `target-current` and the loading node's `current`.
  With no surviving host, the hosts and threshold the owner types are the main independent check.
- The contracts come from a snapshot, not from `export`: from the issuer (the repair service's `ExportAcs` on the issuer's
  node, outside this kit), or from Scan for CC. The new node imports it through the repair service instead of step 7:

```bash
node offpr.mjs import-snapshot "${T[@]}" --party $P --file snapshot.acs --sha256 <hex of the snapshot> --confirm <target admin address>
```

Take the snapshot only after the signed add is effective (the connected node's `status` shows the new node `+onboarding`)
and before the party transacts again: contracts that change in between are not in it. `import-snapshot` needs `--party`,
the node's `enable-repair-commands`, an isolated node and a snapshot from a source you trust, because the node cannot check
its history. Like `import`, it refuses a node whose own store already shows the onboarding mapping active, and it follows
the same hash, marker and `--force` rules. The owner checks the party's data afterwards.

Then steps 8 and 9. In step 9 the new node is the only final host: `propose-final ... --hosts <target uid> --remove-uid
<any lost host> --threshold 1`, and the owner signs with `--final-hosts <target uid> --removed <every lost host>
--threshold 1`. The second reading comes from the node that loaded the add; the new node, connected again, loads the
final as in step 9.
