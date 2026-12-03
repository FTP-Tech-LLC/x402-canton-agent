#!/usr/bin/env node
// Party replication driver for a node operator (Canton >= 3.7, admin API v30). Roles, see RUNBOOK.md:
// SOURCE (a current host of the party), TARGET (the new node). The party OWNER signs with
// `canton-agent-wallet rehost sign`; this kit never signs and never sees a key. `--help` prints the usage.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, basename } from "node:path";
import { createHash } from "node:crypto";
import { createAdminClient, authFromArgs } from "./lib/admin-client.mjs";
import { ADMIN_OPTIONS, fail, parseCli, prog, requireNumbers } from "./lib/cli.mjs";
import { replaceVarintField, stringField, varintField, encLenField, encVarintField } from "./lib/pb.mjs";
import {
  logicalOf, buildHostingProposal, buildFinalProposal, buildAbortProposal, proposalFileBytes, protocolVersionOfPsid,
  currentTxBytes, acsImportMessages, repairImportMessages, signedTxObject, fileStem,
} from "./lib/plan.mjs";

const USAGE = `usage: ${prog("offpr.mjs")} <cmd> --admin <host:port> --psid <physical synchronizer id> [auth] ...

Auth (secrets are read from files, never from arguments):
  (none)                           plain gRPC
  --tls [--ca-file ca.pem]         TLS with the system CAs, or your own CA
  --token-file F                   TLS + authorization: Bearer <contents of F>
  --header NAME --header-file F    TLS + NAME: <contents of F>
  --authority HOST                 the TLS name to verify, when connecting through a port forward
  A token or header goes without TLS only to a loopback address (127.0.0.1, localhost, [::1]).

Commands:
  psid                                                  connected synchronizers and their physical ids
  status     --party P | --parties-file F               hosting and pending proposals
  current    (--party P | --parties-file F) --out-dir D <stem>.current.b64: one reading of the current mapping
  propose    (--party P | --parties-file F) --add-uid U --permission OBSERVATION|CONFIRMATION --out-dir D
                                                        <stem>.proposal.b64 and <stem>.target-current.b64 (TARGET)
  propose-final (--party P | --parties-file F) --hosts U1,U2,.. --remove-uid U --threshold N --out-dir D
                                                        final host set (TARGET)
  propose-abort --unsigned (--party P | --parties-file F) --remove-uid U --out-dir D
                                                        unsigned proposal removing U, the one onboarding host (SOURCE)
  wait-proposal (--party P | --parties-file F) --add-uid U [--timeout-s 180]
                                                        until this node stores its proposal at serial current+1 (TARGET)
  isolate    --confirm <admin>                          disconnect, manualConnect=true (TARGET)
  offset     [--ago-s N]                                ledger offset from N s ago, default 60
  load       --file F.signed.b64                        one signed proposal (SOURCE; TARGET for the final one)
  export     (--party P | --parties-file F) --target-uid U --offset O --out-dir D
             [--parallel N] [--export-timeout-s 900] [--force]   (SOURCE)
  import     --file F.acs --party P --sha256 H --confirm <admin> [--force]           one party's ACS (TARGET)
  import-snapshot --file F.acs --party P --sha256 H --confirm <admin> [--force]      repair import, all hosts lost (TARGET)
  reconnect  --confirm <admin>                          manualConnect=false, reconnect (TARGET)
  clear-flag --party P --offset O [--wait] [--timeout-s N]   poll until the party is onboarded (TARGET)

The topology version follows the psid (...::37-0 is v31, ...::36-0 is v30); --topology-pv overrides it.
Writes accept --dry-run (print the request, send nothing).`;

const { positionals, values: a } = parseCli(USAGE, {
  ...ADMIN_OPTIONS,
  party: { type: "string" },
  "parties-file": { type: "string" },
  "add-uid": { type: "string" },
  permission: { type: "string" },
  "target-uid": { type: "string" },
  offset: { type: "string" },
  "out-dir": { type: "string" },
  "in-dir": { type: "string" },
  file: { type: "string" },
  sha256: { type: "string" },
  confirm: { type: "string" },
  "timeout-s": { type: "string" },
  "export-timeout-s": { type: "string" },
  "ago-s": { type: "string" },
  hosts: { type: "string" },
  "remove-uid": { type: "string" },
  threshold: { type: "string" },
  "topology-pv": { type: "string" },
  wait: { type: "boolean", default: false },
  force: { type: "boolean", default: false },
  unsigned: { type: "boolean", default: false },
  parallel: { type: "string" },
  "dry-run": { type: "boolean", default: false },
}, { positionals: true });
const cmd = positionals[0];
if (!cmd) fail(USAGE);
if (!a.admin) fail(`${cmd}: missing --admin`);
requireNumbers(a, cmd, { "timeout-s": 1, "export-timeout-s": 1, "ago-s": 0, parallel: 1 });
const need = (...ks) => ks.forEach((k) => { if (!a[k]) throw new Error(`${cmd}: missing --${k}`); });
let c;
try {
  c = createAdminClient(a.admin, authFromArgs(a));
} catch (e) {
  fail(`${cmd}: ${e.message}`);
}
const store = () => (need("psid"), { synchronizer: { physicalId: a.psid } });
const parties = () => {
  if (a.party) return [a.party];
  if (a["parties-file"]) return readFileSync(a["parties-file"], "utf8").split("\n").map((s) => s.trim()).filter(Boolean);
  throw new Error(`${cmd}: need --party or --parties-file`);
};
const guard = () => {
  if (a.confirm !== a.admin) throw new Error(`${cmd} changes the node at ${a.admin}; repeat that address in --confirm to proceed`);
};
const show = (o) => JSON.stringify(o, (_k, v) => (v?.type === "Buffer" ? `<${v.data.length} bytes>` : v));
/** The topology version follows the synchronizer (its physical id), unless --topology-pv says otherwise. */
const topologyPv = () => {
  if (a["topology-pv"] !== undefined) {
    const n = Number(a["topology-pv"]);
    if (!Number.isInteger(n) || n < 34) throw new Error(`bad --topology-pv ${a["topology-pv"]}`);
    return n;
  }
  need("psid");
  return protocolVersionOfPsid(a.psid);
};

async function currentMapping(party, proposals = false) {
  const r = await c.call("read", "ListPartyToParticipant", { baseQuery: { store: store(), proposals, headState: {} }, filterParty: party });
  return r.results.filter((x) => x.item.party === party); // filterParty is a prefix filter
}

const describeHosts = (item) =>
  item.participants.map((h) => `${h.participantUid}:${String(h.permission).replace("PARTICIPANT_PERMISSION_", "")}${h.onboarding ? "+onboarding" : ""}`).join(",") + ` threshold=${item.threshold}`;

// The connection config stays raw bytes (proto-raw) and only manual_connect is patched, so a write keeps
// the fields the vendored protos lack.
const MANUAL_CONNECT_FIELD = 3;
const VALIDATION_DISABLED = 1; // SEQUENCER_CONNECTION_VALIDATION_DISABLED
async function registeredConfig() {
  const r = await c.call("rawsync", "ListRegisteredSynchronizers", { allStatuses: false });
  // Exactly this physical synchronizer: a node registered on another one (or on a different protocol
  // version) must fail here, not be modified.
  const hits = r.results.filter((x) => x.physicalSynchronizerId === a.psid);
  if (hits.length !== 1) throw new Error(`expected one registered synchronizer with physical id ${a.psid}, found ${hits.length} (registered: ${r.results.map((x) => x.physicalSynchronizerId).join(", ") || "none"})`);
  return hits[0].config;
}

async function setManualConnect(manualConnect) {
  const config = await registeredConfig();
  const alias = stringField(config, 1);
  if (a["dry-run"]) return console.log(`[dry-run] ModifySynchronizer alias=${alias} manualConnect -> ${manualConnect}`);
  await c.call("rawsync", "ModifySynchronizer", {
    physicalSynchronizerId: a.psid,
    newConfig: replaceVarintField(config, MANUAL_CONNECT_FIELD, manualConnect ? 1 : 0),
    sequencerConnectionValidation: VALIDATION_DISABLED,
  });
  console.log(`manualConnect=${manualConnect} for ${alias}`);
}

/** A node that saw the onboarding mapping activate must not import. The kit checks itself, whatever the node's own check does. */
async function refuseIfActivationSeen(what, party) {
  for (const x of await currentMapping(party, false)) {
    if (x.item.participants.some((h) => h.onboarding)) {
      throw new Error(
        `${what}: this node's own store already shows the onboarding mapping of ${party} as ACTIVE (serial ${x.context.serial}): it saw the activation. ` +
          "Do not import: the party's state would be wrong (this kit refuses regardless of the node's version). Restore the node's database from the backup taken right after isolate (before the load), " +
          "keep it isolated, then import."
      );
    }
  }
}

async function connected() {
  const r = await c.call("sync", "ListConnectedSynchronizers", {});
  return r.connectedSynchronizers ?? r.results ?? [];
}

try {
  switch (cmd) {
    case "status": {
      for (const p of parties()) {
        for (const [label, prop] of [["active", false], ["proposal", true]]) {
          for (const x of await currentMapping(p, prop)) {
            console.log(`${label.padEnd(8)} ${p} serial=${x.context.serial} keys=${x.item.partySigningKeys ? "yes" : "no"} hosts=${describeHosts(x.item)}`);
          }
        }
      }
      break;
    }
    case "psid": {
      for (const x of await connected()) console.log(`${x.synchronizerAlias} physical=${x.physicalSynchronizerId} healthy=${x.healthy}`);
      break;
    }
    case "current": {
      need("out-dir");
      mkdirSync(a["out-dir"], { recursive: true });
      for (const p of parties()) {
        const cur = await currentMapping(p);
        if (cur.length !== 1) throw new Error(`${p}: expected one active mapping, got ${cur.length}`);
        writeFileSync(`${join(a["out-dir"], fileStem(p))}.current.b64`, currentTxBytes(cur[0]).toString("base64") + "\n");
        console.log(`${p} serial=${cur[0].context.serial} hosts=${describeHosts(cur[0].item)}`);
      }
      break;
    }
    case "propose":
    case "propose-final":
    case "propose-abort": {
      need("out-dir");
      if (cmd === "propose-abort" && !a.unsigned) {
        throw new Error("propose-abort needs --unsigned and runs on the SOURCE: a proposal the isolated target authorizes never saw the activation, and one authorized after it reconnects removes the host at once on its own signature, without the owner. See RUNBOOK.md, Rollback.");
      }
      if (cmd === "propose") need("add-uid", "permission");
      else if (cmd === "propose-final") need("hosts", "remove-uid", "threshold");
      else need("remove-uid");
      mkdirSync(a["out-dir"], { recursive: true });
      const protocolVersion = topologyPv();
      for (const p of parties()) {
        const cur = await currentMapping(p);
        if (cur.length !== 1) throw new Error(`${p}: expected one active mapping, got ${cur.length}`);
        const proposal =
          cmd === "propose"
            ? buildHostingProposal(cur[0], { addUid: a["add-uid"], permission: a.permission, protocolVersion })
            : cmd === "propose-final"
              ? buildFinalProposal(cur[0], { hosts: a.hosts.split(","), removeUid: a["remove-uid"], threshold: Number(a.threshold), protocolVersion })
              : buildAbortProposal(cur[0], { removeUid: a["remove-uid"], protocolVersion });
        const stem = join(a["out-dir"], fileStem(p));
        if (cmd === "propose-abort") {
          // No node signature: GenerateTransactions writes nothing in any store. The owner signs, the source loads.
          const layoutU = proposal.v31 ?? proposal.v30;
          if (a["dry-run"]) {
            console.log(`[dry-run] GenerateTransactions ${p} serial ${proposal.serial}: ${show(layoutU.partyToParticipant.participants)} threshold=${layoutU.partyToParticipant.threshold}`);
            continue;
          }
          // GenerateTransactions takes the v30 mapping on every protocol version (a v31 one fails to deserialize
          // on 3.7.5) and answers in the store's own version.
          const v30 = buildAbortProposal(cur[0], { removeUid: a["remove-uid"], protocolVersion: 36 });
          const gen = await c.call("write", "GenerateTransactions", { proposals: [{ operation: v30.change, serial: v30.serial, v30: v30.v30, store: store() }] });
          const tx = gen.generatedTransactions?.[0]?.serializedTransaction;
          if (!tx?.length) throw new Error("GenerateTransactions returned no transaction");
          writeFileSync(`${stem}.proposal.b64`, Buffer.concat([encLenField(1, Buffer.from(tx)), encVarintField(3, 1)]).toString("base64") + "\n");
          writeFileSync(`${stem}.current.b64`, currentTxBytes(cur[0]).toString("base64") + "\n");
          writeFileSync(`${stem}.party`, p + "\n");
          console.log(`generated an unsigned abort proposal for ${p} serial ${proposal.serial} (removes ${a["remove-uid"]}); the owner signs it with rehost sign --shape abort, the source loads it`);
          continue;
        }
        // The TARGET's own reading: one of the two the owner's signer needs, not the independent one.
        writeFileSync(`${stem}.target-current.b64`, currentTxBytes(cur[0]).toString("base64") + "\n");
        const layout = proposal.v31 ?? proposal.v30;
        if (a["dry-run"]) {
          console.log(`[dry-run] Authorize ${p} serial ${proposal.serial} (protocol version ${protocolVersion}, ${proposal.v31 ? "v31" : "v30"}): ${show(layout.partyToParticipant.participants)} threshold=${layout.partyToParticipant.threshold}`);
          continue;
        }
        const res = await c.call("write", "Authorize", { proposal, mustFullyAuthorize: false, forceChanges: [], signedBy: [], store: store() });
        // The file keeps the node's signature(s): the source's AddTransactions gets them with the party's in one piece.
        writeFileSync(`${stem}.proposal.b64`, proposalFileBytes(res).toString("base64") + "\n");
        writeFileSync(`${stem}.party`, p + "\n");
        console.log(`proposed ${p} serial ${proposal.serial} (node signatures: ${res.transaction.signatures.length})`);
      }
      break;
    }
    case "wait-proposal": {
      // The isolated target's import finds the onboarding mapping only in its own store, as its own proposal, and
      // Authorize returns before that is stored. Serial must be active + 1, or it is a stale proposal of an earlier try.
      need("add-uid");
      const all = parties();
      const pending = new Set(all);
      const deadline = Date.now() + Number(a["timeout-s"] ?? 180) * 1000;
      for (;;) {
        for (const p of [...pending]) {
          const active = await currentMapping(p, false);
          if (active.length !== 1) throw new Error(`${p}: expected one active mapping, got ${active.length}`);
          const want = Number(active[0].context.serial) + 1;
          const props = await currentMapping(p, true);
          if (props.some((x) => Number(x.context.serial) === want && x.item.participants.some((h) => h.participantUid === a["add-uid"] && h.onboarding))) pending.delete(p);
        }
        if (pending.size === 0) break;
        if (Date.now() > deadline) throw new Error(`${pending.size} of ${all.length} proposal(s) not stored on this node at serial active+1, e.g. ${[...pending][0]}`);
        await new Promise((r) => setTimeout(r, 2000));
      }
      console.log(`all ${all.length} proposal(s) stored on this node`);
      break;
    }
    case "isolate": {
      guard();
      // Only a node connected to THIS synchronizer is cut off. Idempotent: a half-done isolate (disconnected,
      // manualConnect still false) can be repeated.
      const cfg = await registeredConfig();
      const live = await connected();
      const alreadyManual = varintField(cfg, MANUAL_CONNECT_FIELD) === 1;
      if (!a["dry-run"] && live.length > 0 && !live.some((x) => x.physicalSynchronizerId === a.psid)) {
        throw new Error(`isolate: the node is not connected to ${a.psid} (connected: ${live.map((x) => x.physicalSynchronizerId).join(", ")}); refusing to disconnect anything`);
      }
      if (!a["dry-run"] && live.length === 0 && alreadyManual) {
        console.log("already isolated: no synchronizer connected and manualConnect=true");
        console.log("connected now: []");
        break;
      }
      if (!a["dry-run"]) {
        if (live.length > 0) await c.call("sync", "DisconnectAllSynchronizers", {});
      } else console.log("[dry-run] DisconnectAllSynchronizers");
      if (!alreadyManual || a["dry-run"]) await setManualConnect(true);
      const still = await connected();
      console.log(`connected now: ${show(still)}`);
      // The import's safety rests on this node being cut off.
      if (!a["dry-run"] && still.length > 0) throw new Error(`the node is still connected to ${still.length} synchronizer(s); it is NOT isolated, do not import`);
      break;
    }
    case "offset": {
      const ts = Math.floor(Date.now() / 1000) - Number(a["ago-s"] ?? 60);
      const r = await c.call("party", "GetHighestOffsetByTimestamp", { synchronizerId: logicalOf(a.psid ?? ""), timestamp: { seconds: ts, nanos: 0 }, force: true });
      // force: without it the service wants an event at exactly `ts`; any offset
      // before the activation is a valid begin_offset_exclusive for the export.
      console.log(r.ledgerOffset);
      break;
    }
    case "load": {
      need("file");
      const f = a.file;
      if (!f.endsWith(".signed.b64")) throw new Error(`load: ${f} is not a *.signed.b64 file`);
      const obj = signedTxObject(Buffer.from(readFileSync(f, "utf8").trim(), "base64"));
      if (a["dry-run"]) {
        console.log(`[dry-run] AddTransactions ${f} (${obj.signatures.length} signature(s))`);
        break;
      }
      await c.call("write", "AddTransactions", { transactions: [obj], forceChanges: [], store: store() });
      console.log(`loaded ${f}`);
      break;
    }
    case "export": {
      need("target-uid", "offset", "out-dir");
      mkdirSync(a["out-dir"], { recursive: true });
      const timeoutMs = Number(a["export-timeout-s"] ?? 900) * 1000;
      // Each export scans the whole topology state (minutes per party on MainNet); exports are independent,
      // so a few run at once.
      const queue = [];
      for (const p of parties()) {
        const sidecar = `${join(a["out-dir"], fileStem(p))}.acs.sha256`;
        if (existsSync(sidecar) && !a.force) {
          console.log(`skipped ${p}: exported before (sha256 ${readFileSync(sidecar, "utf8").trim()}); --force exports it again`);
        } else queue.push(p);
      }
      const exportOne = async (p) => {
        const started = Date.now();
        const chunks = await c.collect("party", "ExportPartyAcs", {
          partyId: p,
          synchronizerId: logicalOf(a.psid ?? ""),
          targetParticipantUid: a["target-uid"],
          beginOffsetExclusive: a.offset,
          waitForActivationTimeout: { seconds: 600, nanos: 0 },
        }, timeoutMs);
        const acs = Buffer.concat(chunks.map((m) => Buffer.from(m.chunk))); // chunk borders are arbitrary
        const stem = join(a["out-dir"], fileStem(p));
        writeFileSync(`${stem}.acs`, acs);
        writeFileSync(`${stem}.party`, p + "\n");
        const sha = createHash("sha256").update(acs).digest("hex");
        writeFileSync(`${stem}.acs.sha256`, sha + "\n");
        console.log(`exported ${p}: ${acs.length} bytes in ${chunks.length} chunk(s), ${Math.round((Date.now() - started) / 1000)}s, sha256 ${sha}`);
      };
      const workers = Math.max(1, Number(a.parallel ?? 1));
      await Promise.all(Array.from({ length: workers }, async () => {
        for (let p = queue.shift(); p !== undefined; p = queue.shift()) await exportOne(p);
      }));
      break;
    }
    case "import": {
      need("file", "sha256", "party");
      guard();
      const f = a.file;
      if (!f.endsWith(".acs")) throw new Error(`import: ${f} is not a *.acs file`);
      // An import only makes sense on a node that is cut off: a connected node would
      // see the party's contracts activate before it is ready to host them.
      const live = await connected();
      if (live.length > 0) throw new Error(`import: the node is connected to ${live.length} synchronizer(s); run isolate first`);
      const stem = f.slice(0, -4);
      const filesParty = readFileSync(`${stem}.party`, "utf8").trim();
      if (filesParty !== a.party) throw new Error(`import: ${f} is the export of ${filesParty}, not of ${a.party}`);
      const acs = readFileSync(f);
      const got = createHash("sha256").update(acs).digest("hex");
      if (got !== a.sha256.trim().toLowerCase()) throw new Error(`import: sha256 of ${f} is ${got}, not the ${a.sha256} you gave`);
      if (existsSync(`${stem}.acs.sha256`)) {
        const want = readFileSync(`${stem}.acs.sha256`, "utf8").trim();
        if (got !== want) throw new Error(`${f}: sha256 differs from the export's sidecar file (${want})`);
      }
      await refuseIfActivationSeen("import", a.party);
      if (existsSync(`${stem}.imported`) && !a.force) {
        throw new Error(`import: ${f} was imported before (${readFileSync(`${stem}.imported`, "utf8").trim()}). If this node's database was restored since, pass --force; otherwise it is done.`);
      }
      const msgs = acsImportMessages(acs, { synchronizerId: logicalOf(a.psid ?? ""), partyId: a.party });
      if (a["dry-run"]) {
        console.log(`[dry-run] ImportPartyAcs ${a.party}: ${acs.length} bytes in ${msgs.length} message(s)`);
        break;
      }
      await c.send("party", "ImportPartyAcs", msgs);
      writeFileSync(`${stem}.imported`, `${new Date().toISOString()} ${a.admin}\n`);
      console.log(`imported ${a.party}: ${acs.length} bytes`);
      break;
    }
    case "import-snapshot": {
      // All hosts lost: a snapshot through the repair service (enable-repair-commands), no topology change. The node
      // cannot check the snapshot's history, so it must come from a trusted source (an issuer or Scan export).
      need("file", "sha256");
      guard();
      const f = a.file;
      if (!f.endsWith(".acs")) throw new Error(`import-snapshot: ${f} is not a *.acs file`);
      const live = await connected();
      if (live.length > 0) throw new Error(`import-snapshot: the node is connected to ${live.length} synchronizer(s); run isolate first`);
      need("party");
      await refuseIfActivationSeen("import-snapshot", a.party);
      const acs = readFileSync(f);
      const got = createHash("sha256").update(acs).digest("hex");
      if (got !== a.sha256.trim().toLowerCase()) throw new Error(`import-snapshot: sha256 of ${f} is ${got}, not the ${a.sha256} you gave`);
      const marker = `${f.slice(0, -4)}.snapshot-imported`;
      if (existsSync(marker) && !a.force) throw new Error(`import-snapshot: ${f} was imported before (${readFileSync(marker, "utf8").trim()}). After a database restore pass --force.`);
      const msgs = repairImportMessages(acs, { synchronizerId: logicalOf(a.psid ?? "") });
      if (a["dry-run"]) {
        console.log(`[dry-run] ImportAcs (repair) ${f}: ${acs.length} bytes in ${msgs.length} message(s)`);
        break;
      }
      await c.send("repair", "ImportAcs", msgs);
      writeFileSync(marker, `${new Date().toISOString()} ${a.admin}\n`);
      console.log(`imported snapshot ${basename(f)}: ${acs.length} bytes (repair import)`);
      break;
    }
    case "reconnect": {
      guard();
      await setManualConnect(false);
      if (!a["dry-run"]) await c.call("sync", "ReconnectSynchronizers", { ignoreFailures: false }, 10 * 60_000);
      else console.log("[dry-run] ReconnectSynchronizers");
      console.log(`connected now: ${show(await connected())}`);
      break;
    }
    case "clear-flag": {
      need("party", "offset");
      const req = { partyId: a.party, synchronizerId: logicalOf(a.psid ?? ""), beginOffsetExclusive: a.offset, waitForActivationTimeout: { seconds: 60, nanos: 0 } };
      const until = Date.now() + Number(a["timeout-s"] ?? 1800) * 1000;
      for (;;) {
        const r = await c.call("party", "ClearPartyOnboardingFlag", req, 120_000);
        console.log(show(r));
        if (r.onboarded || !a.wait) break;
        if (Date.now() > until) throw new Error("not onboarded before the timeout; the call is idempotent, run it again");
        // Wait for the safe time Canton reports, polling at least every 30 s.
        const retry = r.earliestRetryTimestamp ? Number(r.earliestRetryTimestamp.seconds) * 1000 - Date.now() : 0;
        await new Promise((res) => setTimeout(res, Math.min(30_000, Math.max(5_000, retry))));
      }
      break;
    }
    default:
      throw new Error("unknown command; --help lists the commands");
  }
} catch (e) {
  console.error(`${cmd}: ${e?.details ?? e?.message ?? e}`);
  process.exitCode = 1;
} finally {
  c.close();
}
