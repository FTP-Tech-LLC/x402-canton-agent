# Local rehearsal of a party move (Canton 3.7)

A local Canton 3.7.5 network in three JVMs, loopback only, that moves an external party between nodes as a partner
would: the node roles (SOURCE, TARGET) run the operator kit, unpacked fresh from its tarball and installed as its
RUNBOOK says, and the owner signs with `canton-agent-wallet rehost sign`.

## Requirements

- Linux x86_64 (for the pinned grpcurl), Java 21, Node 22 or 24 (24 tested), `jq`, `curl`, `openssl`, `python3`, GNU `tar`.
- About 5 GB of free RAM: the three JVMs peak at 4.6 to 4.9 GB together. A watchdog kills them above 6.5 GB (`LIMIT_MB`).
- About 1.5 GB of disk for the cache.
- The wallet built: `pnpm --filter @ftptech/canton-agent-wallet build`.
- The kit packed: `bash scripts/party-replication/operator-kit/pack.sh` (the tarball and its `.sha256` go to `operator-kit/dist`).

## Run

```bash
bash scripts/party-replication/localnet/download.sh            # once: Canton 3.7.5 and 3.7.2, grpcurl 1.9.4, all pinned by sha256
bash scripts/party-replication/localnet/scenario.sh 37          # protocol version 37 (v31 topology)
bash scripts/party-replication/localnet/scenario.sh 36          # protocol version 36 (v30)
bash scripts/party-replication/localnet/scenario.sh 37 mixed    # S1 with NJ, the source, on Canton 3.7.2
```

Each run takes 5 to 8 minutes, prints a table and exits non-zero if a row fails; `KNOWN` rows are known mismatches and
do not fail it. The log and every file that moved are in `runs/pv<PV>-<mode>/`, the downloads in `cache/` (both gitignored).

Overrides: `LOCALNET_CACHE`, `LOCALNET_RUNS`, `NODE`, `NPM`, `SIGNER` (the owner's signing command), `KIT_TARBALL`,
`WALLET_CLI`, `GRPCURL`, `LIMIT_MB`.

## What runs

Nodes: a synchronizer (one sequencer, one mediator), NJ and QS in memory, NEW on H2 (an ACS import refuses in-memory
storage), N2 alone in its JVM (losing it is `kill -9`), and ISSUER (the registrar) with NEW2 (H2) in a JVM with
`enable-repair-commands`, which Canton sets per process. Parties are external Ed25519 parties onboarded through the JSON
Ledger API (generate-topology, allocate on every host), co-hosted on N2, NJ and QS with threshold 2. Each holds an `Iou`
of `CantonExamples.dar` (the registrar signs, the party owns), and some hold a `Dummy` they created through
prepare/execute.

| Rows | What |
| --- | --- |
| S3 | Move: N2 is alive and is the source; the RUNBOOK steps 1 to 9; final NEW, NJ, QS, threshold 2. |
| NEG | The owner must refuse: a duplicated `mapping` field, an extra Confirmation host (add and final), a second party key, an Observation host raised to Confirmation (with a control that passes), and forged readings that lower the threshold. `merge`: the tampered proposal never reaches AddTransactions. |
| ABORT | The import fails after the load. Plain `propose-abort` must be refused. Then the kit's `propose-abort --unsigned` on the source builds a proposal without a node signature (`GenerateTransactions`), the owner signs `--shape abort`, and the source loads it while the target stays isolated: the party is back to its hosts, signed by the owner, with no proposal left. |
| GUARD | The target reconnects after the activation; the kit's `import` refuses and points to the backup. Cleanup by the same owner-signed abort. |
| S1 | Lost node: N2 is killed, NJ is the source. |
| S-issuer | All hosts lost: P2 lived on N2 alone; topology steps 1 to 5, the issuer's snapshot (repair `ExportAcs`, the issuer's side), the kit's `import-snapshot`. Only contracts with an issuer party as stakeholder come back. |

After each move: the final hosting is checked (and that the owner signed it), the party's ACS on NEW equals NJ's, and the
party exercises `Iou.Call` through prepare/execute on the new node while QS is disconnected, so the new node has to confirm.

## Files

- `scenario.sh`, `lib.sh`: the run and its helpers.
- `conf/`: the node configs and bootstrap scripts of the JVMs.
- `tamper.py`: builds the negative inputs (duplicated field, forged readings) and wraps `GenerateTransactions` answers.
- `download.sh`, `memwatch.sh`: the pinned downloads and the RAM watchdog.
