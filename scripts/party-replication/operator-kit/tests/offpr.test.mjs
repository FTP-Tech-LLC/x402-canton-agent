// node --test
// The kit's driver against an in-process mock of the node's admin API: the commands of both roles,
// their requests, and the safety rules of the runbook.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { startMock, proposalAnswer, PSID, PSID_OTHER, A, B, C, D, registered, UNKNOWN_FIELD } from "./mock-server.mjs";
import { encodeTx } from "./tx.mjs";
import { decodeSignedTopologyTransaction } from "../lib/topology.mjs";
import { parseFields, varintField, stringField } from "../lib/pb.mjs";

const run = promisify(execFile);
const OFFPR = fileURLToPath(new URL("../offpr.mjs", import.meta.url));
const PARTY = "coval3::1220" + "9".repeat(64);
const STEM = PARTY.replace("::", "__");
const CONF = "PARTICIPANT_PERMISSION_CONFIRMATION";
const OBS = "PARTICIPANT_PERMISSION_OBSERVATION";
const b64 = (f) => Buffer.from(readFileSync(f, "utf8").trim(), "base64");

function state(over = {}) {
  return {
    serial: 4,
    registered: [registered(PSID)],
    connected: [{ synchronizerAlias: "global", physicalSynchronizerId: PSID }],
    item: { party: PARTY, threshold: 2, participants: [A, C, D].map((participantUid) => ({ participantUid, permission: CONF })) },
    authorizeAnswer: proposalAnswer(encodeTx),
    ...over,
  };
}
async function harness(st, opts) {
  const mock = await startMock(st, opts);
  const dir = mkdtempSync(join(tmpdir(), "kit-"));
  const common = ["--admin", mock.admin, "--psid", PSID];
  const offpr = (args, extra = []) => run(process.execPath, [OFFPR, ...args, ...common, ...extra]);
  return { mock, dir, offpr, admin: mock.admin };
}

test("TARGET: status, propose (dry run, then for real), wait-proposal; SOURCE: current", async () => {
  const st = state();
  const h = await harness(st);
  try {
    assert.match((await h.offpr(["psid"])).stdout, new RegExp(`physical=${PSID.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`.replace("physical=", "")), "psid prints the connected synchronizer");
    const status = (await h.offpr(["status", "--party", PARTY])).stdout;
    assert.match(status, /active .*serial=4 .*threshold=2/);
    assert.equal(st.reads[0].baseQuery.store.synchronizer.physicalId, PSID);
    assert.equal(st.reads[0].baseQuery.clientVersion, undefined, "leaves client_version unset: the node answers v30");

    await h.offpr(["current", "--party", PARTY, "--out-dir", join(h.dir, "S")]);
    assert.ok(existsSync(join(h.dir, "S", `${STEM}.current.b64`)));

    const dry = (await h.offpr(["propose", "--party", PARTY, "--add-uid", B, "--permission", "OBSERVATION", "--out-dir", join(h.dir, "T"), "--dry-run"])).stdout;
    assert.match(dry, /\[dry-run\] Authorize/);
    assert.equal(st.authorize.length, 0, "a dry run sends nothing");

    const out = (await h.offpr(["propose", "--party", PARTY, "--add-uid", B, "--permission", "OBSERVATION", "--out-dir", join(h.dir, "T")])).stdout;
    assert.match(out, /proposed .* serial 5 \(node signatures: 1\)/);
    const sent = st.authorize[0].proposal;
    assert.equal(sent.change, "TOPOLOGY_CHANGE_OP_ADD_REPLACE");
    assert.equal(sent.serial, 5);
    assert.equal(sent.protocolVersion, 36);
    assert.equal(st.authorize[0].mustFullyAuthorize, false);
    assert.deepEqual(sent.v30.partyToParticipant.participants.at(-1), { participantUid: B, permission: OBS, onboarding: {} });
    // the files the owner needs: the proposal (with the node's signature) and the target's own reading
    const proposal = decodeSignedTopologyTransaction(b64(join(h.dir, "T", `${STEM}.proposal.b64`)));
    assert.equal(proposal.proposal, true);
    assert.equal(proposal.signatures.length, 1);
    assert.ok(existsSync(join(h.dir, "T", `${STEM}.target-current.b64`)));
    assert.ok(!existsSync(join(h.dir, "T", `${STEM}.current.b64`)), "the target's reading is NOT passed off as the independent one");

    // wait-proposal: the node stores its proposal, and it must be the NEXT one (serial = active + 1)
    const withTarget = [...[A, C, D].map((participantUid) => ({ participantUid, permission: CONF })), { participantUid: B, permission: OBS, onboarding: {} }];
    st.proposals = { serial: 4, item: { ...st.item, participants: withTarget } }; // a stale proposal of an earlier try
    await assert.rejects(h.offpr(["wait-proposal", "--party", PARTY, "--add-uid", B, "--timeout-s", "1"]), /not stored on this node at serial active\+1/);
    st.proposals = { serial: 5, item: { ...st.item, participants: withTarget } };
    assert.match((await h.offpr(["wait-proposal", "--party", PARTY, "--add-uid", B, "--timeout-s", "5"])).stdout, /all 1 proposal\(s\) stored on this node/);
  } finally { h.mock.stop(); }
});

test("TARGET: propose-final writes the final host set, threshold and all", async () => {
  const st = state({ serial: 6, item: { party: PARTY, threshold: 2, participants: [A, C, D, B].map((participantUid) => ({ participantUid, permission: participantUid === B ? OBS : CONF })) } });
  const h = await harness(st);
  try {
    await h.offpr(["propose-final", "--party", PARTY, "--hosts", [B, C, D].join(","), "--remove-uid", A, "--threshold", "2", "--out-dir", join(h.dir, "T2")]);
    const fin = st.authorize[0].proposal;
    assert.equal(fin.serial, 7);
    assert.deepEqual(fin.v30.partyToParticipant.participants.map((x) => [x.participantUid, x.permission]), [B, C, D].map((u) => [u, CONF]));
    assert.equal(fin.v30.partyToParticipant.threshold, 2);
    await assert.rejects(h.offpr(["propose-final", "--party", PARTY, "--hosts", [B, C].join(","), "--remove-uid", "x::1220" + "0".repeat(64), "--threshold", "2", "--out-dir", h.dir]), /is not a current host/);
  } finally { h.mock.stop(); }
});

test("SOURCE: offset, load ONE signed file, export; TARGET: import ONE file with its sha256, reconnect, clear-flag", async () => {
  const st = state({ acs: Buffer.from("acs-bytes") });
  const src = await harness(st);
  const tgtState = state({ connected: [] });
  const tgt = await harness(tgtState);
  try {
    assert.equal((await src.offpr(["offset"])).stdout.trim(), "42");
    assert.equal(st.offsets[0].synchronizerId, PSID.split("::").slice(0, 2).join("::"));
    const signed = join(src.dir, `${STEM}.signed.b64`);
    writeFileSync(signed, Buffer.concat([Buffer.from([0x0a, 0x04]), encodeTx({ serial: 5, party: PARTY, threshold: 2, participants: [{ uid: A, permission: 2 }] }).subarray(0, 2), Buffer.from([0x18, 0x01])]).toString("base64") + "\n");
    assert.match((await src.offpr(["load", "--file", signed])).stdout, /loaded/);
    assert.equal(st.added.length, 1);

    const ex = (await src.offpr(["export", "--party", PARTY, "--target-uid", B, "--offset", "42", "--out-dir", join(src.dir, "acs")])).stdout;
    const sha = createHash("sha256").update("acs-bytes").digest("hex");
    assert.match(ex, new RegExp(`exported .*: 9 bytes in 2 chunk\\(s\\).*sha256 ${sha}`));
    assert.equal(st.exports[0].targetParticipantUid, B);
    assert.equal(st.exports[0].beginOffsetExclusive, "42");
    const acs = join(src.dir, "acs", `${STEM}.acs`);
    assert.equal(readFileSync(`${acs}.sha256`, "utf8").trim(), sha);

    // the files travel to the target: the .acs, the .party and (separately) the sha256
    const imp = (extra) => tgt.offpr(["import", "--file", acs, "--party", PARTY, ...extra, "--confirm", tgt.admin]);
    await assert.rejects(imp([]), /missing --sha256/);
    await assert.rejects(imp(["--sha256", "0".repeat(64)]), /sha256 of .* is /);
    assert.equal(tgtState.imports.length, 0);
    assert.match((await imp(["--sha256", sha])).stdout, /imported .*: 9 bytes/);
    assert.equal(Buffer.concat(tgtState.imports[0].map((m) => m.acsSnapshot)).toString(), "acs-bytes");
    assert.equal(tgtState.imports[0][0].contractImportMode, "CONTRACT_IMPORT_MODE_VALIDATION", "import mode VALIDATION");
    assert.equal(tgtState.imports[0][0].partyId, PARTY);
    await assert.rejects(imp(["--sha256", sha]), /was imported before .*pass --force/);
    assert.equal(tgtState.imports.length, 1, "a rerun does not import twice, and does not pass silently");
    await imp(["--sha256", sha, "--force"]); // after a database restore of the target
    assert.equal(tgtState.imports.length, 2);

    assert.equal((await tgt.offpr(["offset", "--ago-s", "0"])).stdout.trim(), "42");
    assert.match((await tgt.offpr(["reconnect", "--confirm", tgt.admin])).stdout, /manualConnect=false/);
    const out = (await tgt.offpr(["clear-flag", "--party", PARTY, "--offset", "42", "--wait"])).stdout;
    assert.equal(tgtState.clear.length, 2, "polled until onboarded");
    assert.match(out, /"onboarded":true/);
  } finally { src.mock.stop(); tgt.mock.stop(); }
});

test("safety: isolate fails when the node is still connected; import refuses a connected node", async () => {
  const stuck = state({ stuckConnected: true });
  const h = await harness(stuck);
  const acs = join(h.dir, "p.acs");
  writeFileSync(acs, "x");
  writeFileSync(join(h.dir, "p.party"), PARTY + "\n");
  try {
    await assert.rejects(h.offpr(["isolate", "--confirm", h.admin]), (e) => /still connected/.test(e.stderr) && e.code === 1);
    await assert.rejects(h.offpr(["import", "--file", acs, "--party", PARTY, "--sha256", createHash("sha256").update("x").digest("hex"), "--confirm", h.admin]), /is connected to 1 synchronizer/);
    assert.equal(stuck.imports.length, 0, "a connected node is never imported into");
  } finally { h.mock.stop(); }
  const ok = state();
  const h2 = await harness(ok);
  try {
    assert.match((await h2.offpr(["isolate", "--confirm", h2.admin])).stdout, /manualConnect=true/);
    // the config goes back as the node sent it: manual_connect patched, every other field kept, the unknown one too
    const sent = ok.modify[0].newConfig;
    assert.equal(varintField(sent, 3), 1);
    assert.equal(stringField(sent, 1), "global");
    assert.equal(varintField(sent, 5), 7);
    assert.equal(stringField(sent, UNKNOWN_FIELD), "a field newer than the kit");
    assert.equal(ok.modify[0].physicalSynchronizerId, PSID);
    assert.equal(ok.modify[0].sequencerConnectionValidation, 1);
  } finally { h2.mock.stop(); }
});

test("safety: writes need --confirm with the node's own address", async () => {
  const st = state({ connected: [] });
  const h = await harness(st);
  try {
    await assert.rejects(h.offpr(["isolate", "--confirm", "127.0.0.1:1"]), /repeat that address/);
    await assert.rejects(h.offpr(["reconnect"]), /repeat that address/);
    assert.equal(st.modify.length, 0);
  } finally { h.mock.stop(); }
});

test("safety: a node on another physical synchronizer is not modified (psid mismatch fails)", async () => {
  const st = state({ registered: [registered(PSID_OTHER)], connected: [] });
  const h = await harness(st);
  try {
    await assert.rejects(h.offpr(["isolate", "--confirm", h.admin]), (e) => /expected one registered synchronizer with physical id/.test(e.stderr) && e.stderr.includes(PSID_OTHER));
    assert.equal(st.modify.length, 0);
  } finally { h.mock.stop(); }
});

test("safety: load takes one *.signed.b64 --file, never a directory", async () => {
  const st = state();
  const h = await harness(st);
  try {
    await assert.rejects(h.offpr(["load", "--in-dir", h.dir]), /missing --file/);
    await assert.rejects(h.offpr(["load", "--file", h.dir]), /is not a \*\.signed\.b64 file/);
    assert.equal(st.added.length, 0);
  } finally { h.mock.stop(); }
});

test("the dry run of every write sends nothing", async () => {
  const st = state({ connected: [] });
  const h = await harness(st);
  try {
    await h.offpr(["isolate", "--confirm", h.admin, "--dry-run"]);
    await h.offpr(["reconnect", "--confirm", h.admin, "--dry-run"]);
    assert.equal(st.modify.length, 0);
  } finally { h.mock.stop(); }
});

test("unused import to keep the helpers honest", () => {
  assert.ok(parseFields(encodeTx({ serial: 1, party: PARTY, threshold: 1, participants: [{ uid: A, permission: 2 }] })).length === 3);
});
