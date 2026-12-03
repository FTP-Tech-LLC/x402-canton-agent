// node --test
// The driver: abort, the topology version from the synchronizer, the activation refusal, the party of an
// import, the psid check, signature delegations, the snapshot import, the watcher.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { startMock, proposalAnswer, PSID, PSID_OTHER, A, B, C, D, registered } from "./mock-server.mjs";
import { encodeTx } from "./tx.mjs";
import { proposalFileBytes, signedTxObject, protocolVersionOfPsid, buildAbortProposal, buildFinalProposal, buildHostingProposal } from "../lib/plan.mjs";
import { varintField } from "../lib/pb.mjs";
import { decodeSignedTopologyTransaction, decodeSignature, decodeDelegation } from "../lib/topology.mjs";

const run = promisify(execFile);
const KIT = fileURLToPath(new URL("..", import.meta.url));
const OFFPR = join(KIT, "offpr.mjs");
const PARTY = "coval3::1220" + "9".repeat(64);
const STEM = PARTY.replace("::", "__");
const CONF = "PARTICIPANT_PERMISSION_CONFIRMATION";
const OBS = "PARTICIPANT_PERMISSION_OBSERVATION";
const PSID37 = "global-domain::1220" + "1".repeat(64) + "::37-0";
const hosts = (uids, flagged) => uids.map((participantUid) => ({ participantUid, permission: participantUid === flagged ? OBS : CONF, ...(participantUid === flagged ? { onboarding: {} } : {}) }));

function state(over = {}) {
  return {
    serial: 4,
    registered: [registered(PSID)],
    connected: [{ synchronizerAlias: "global", physicalSynchronizerId: PSID }],
    item: { party: PARTY, threshold: 2, participants: hosts([A, C, D]) },
    authorizeAnswer: proposalAnswer(encodeTx),
    generateTx: encodeTx,
    ...over,
  };
}
async function harness(st, psid = PSID) {
  const mock = await startMock(st);
  const dir = mkdtempSync(join(tmpdir(), "kit2-"));
  const offpr = (args, extra = []) => run(process.execPath, [OFFPR, ...args, "--admin", mock.admin, "--psid", psid, ...extra]);
  return { mock, dir, offpr, admin: mock.admin };
}

test("the topology version follows the synchronizer: ::37-N is v31 with hosting states, ::36-N is v30; --topology-pv overrides", async () => {
  assert.equal(protocolVersionOfPsid(PSID), 36);
  assert.equal(protocolVersionOfPsid(PSID37), 37);
  assert.throws(() => protocolVersionOfPsid("global-domain::1220ab"), /pass --topology-pv/);
  const st37 = state({ registered: [registered(PSID37)] });
  const h = await harness(st37, PSID37);
  try {
    await h.offpr(["propose", "--party", PARTY, "--add-uid", B, "--permission", "OBSERVATION", "--out-dir", h.dir]);
    const sent = st37.authorize[0].proposal;
    assert.equal(sent.protocolVersion, 37);
    assert.equal(sent.mapping, "v31");
    const ps = sent.v31.partyToParticipant.participants;
    assert.deepEqual(ps.map((x) => [x.participantUid, x.state]), [[A, "HOSTING_STATE_ACTIVE"], [C, "HOSTING_STATE_ACTIVE"], [D, "HOSTING_STATE_ACTIVE"], [B, "HOSTING_STATE_ONBOARDING"]]);
    assert.equal(ps.at(-1).permission, OBS);
    assert.equal(ps.every((x) => x.onboarding === undefined || x.onboarding === null), true, "no v30 onboarding flag in a v31 proposal");
    // the override: v30 on a PV 37 synchronizer (the store admits it)
    await h.offpr(["propose", "--party", PARTY, "--add-uid", B, "--permission", "OBSERVATION", "--out-dir", h.dir], ["--topology-pv", "36"]);
    assert.equal(st37.authorize[1].proposal.mapping, "v30");
    assert.equal(st37.authorize[1].proposal.protocolVersion, 36);
    await assert.rejects(h.offpr(["propose", "--party", PARTY, "--add-uid", B, "--permission", "OBSERVATION", "--out-dir", h.dir], ["--topology-pv", "x"]), /bad --topology-pv/);
  } finally { h.mock.stop(); }
  const st36 = state();
  const h36 = await harness(st36);
  try {
    await h36.offpr(["propose", "--party", PARTY, "--add-uid", B, "--permission", "OBSERVATION", "--out-dir", h36.dir]);
    assert.equal(st36.authorize[0].proposal.mapping, "v30");
    assert.equal(st36.authorize[0].proposal.protocolVersion, 36);
  } finally { h36.mock.stop(); }
});

test("propose-abort --unsigned: an unsigned proposal removing exactly the one onboarding host, built on the source; plain propose-abort is refused", async () => {
  const st = state({ serial: 5, item: { party: PARTY, threshold: 2, participants: hosts([A, C, D, B], B) } });
  const h = await harness(st);
  try {
    await assert.rejects(h.offpr(["propose-abort", "--party", PARTY, "--remove-uid", B, "--out-dir", h.dir]), /needs --unsigned and runs on the SOURCE/);
    assert.equal(st.authorize.length, 0, "nothing was authorized by the node");
    const out = (await h.offpr(["propose-abort", "--unsigned", "--party", PARTY, "--remove-uid", B, "--out-dir", h.dir])).stdout;
    assert.match(out, /generated an unsigned abort proposal .* serial 6/);
    assert.equal(st.authorize.length, 0, "Authorize is never called: no node signature");
    const sent = st.generate[0].proposals[0].v30.partyToParticipant;
    assert.deepEqual(sent.participants.map((x) => [x.participantUid, x.permission, x.onboarding ?? null]), [A, C, D].map((u) => [u, CONF, null]));
    assert.equal(sent.threshold, 2);
    assert.equal(st.generate[0].proposals[0].serial, 6);
    assert.ok(st.generate[0].proposals[0].store, "the store is named");
    for (const ext of ["proposal.b64", "current.b64", "party"]) assert.ok(existsSync(join(h.dir, `${STEM}.${ext}`)), ext);
    // the proposal file carries no signature, and is a proposal
    const f = Buffer.from(readFileSync(join(h.dir, `${STEM}.proposal.b64`), "utf8").trim(), "base64");
    assert.equal(f[0], 0x0a);
    assert.deepEqual([...f.subarray(f.length - 2)], [0x18, 0x01]);
    await assert.rejects(h.offpr(["propose-abort", "--unsigned", "--party", PARTY, "--remove-uid", C, "--out-dir", h.dir]), /is not the one and only onboarding host/);
    await assert.rejects(h.offpr(["propose-final", "--party", PARTY, "--hosts", [A, C, D].join(","), "--remove-uid", B, "--threshold", "2", "--out-dir", h.dir]), /still onboarding somewhere \(to give up the new host use propose-abort\)/);
    await assert.rejects(h.offpr(["propose", "--party", PARTY, "--add-uid", B, "--permission", "OBSERVATION", "--out-dir", h.dir]), /already hosts/);
  } finally { h.mock.stop(); }
  const st2 = state();
  const h2 = await harness(st2);
  try {
    await assert.rejects(h2.offpr(["propose-abort", "--unsigned", "--party", PARTY, "--remove-uid", B, "--out-dir", h2.dir]), /is not the one and only onboarding host of .* \(onboarding: none\)/);
  } finally { h2.mock.stop(); }
  const v31 = buildAbortProposal({ context: { serial: "5" }, item: { party: PARTY, threshold: 2, participants: hosts([A, C, B], B) } }, { removeUid: B, protocolVersion: 37 });
  assert.equal(v31.mapping, undefined);
  assert.deepEqual(v31.v31.partyToParticipant.participants.map((x) => x.state), ["HOSTING_STATE_ACTIVE", "HOSTING_STATE_ACTIVE"]);
});

test("import refuses a node that already saw the activation: its own store shows the onboarding mapping active", async () => {
  const st = state({ connected: [], item: { party: PARTY, threshold: 2, participants: hosts([A, C, D, B], B) }, serial: 5 });
  const h = await harness(st);
  const acs = join(h.dir, `${STEM}.acs`);
  writeFileSync(acs, "acs");
  writeFileSync(join(h.dir, `${STEM}.party`), PARTY + "\n");
  const sha = createHash("sha256").update("acs").digest("hex");
  try {
    await assert.rejects(
      h.offpr(["import", "--file", acs, "--party", PARTY, "--sha256", sha, "--confirm", h.admin]),
      (e) => /already shows the onboarding mapping .* as ACTIVE/.test(e.stderr) && /Restore the node's database from the backup taken right after isolate/.test(e.stderr)
    );
    assert.equal(st.imports.length, 0);
    // before the load the target's store shows the old mapping: fine
    st.item = { party: PARTY, threshold: 2, participants: hosts([A, C, D]) };
    st.serial = 4;
    await h.offpr(["import", "--file", acs, "--party", PARTY, "--sha256", sha, "--confirm", h.admin]);
    assert.equal(st.imports.length, 1);
  } finally { h.mock.stop(); }
});

test("import takes the party as an argument and checks the file's party against it", async () => {
  const st = state({ connected: [] });
  const h = await harness(st);
  const acs = join(h.dir, "p.acs");
  writeFileSync(acs, "acs");
  writeFileSync(join(h.dir, "p.party"), PARTY + "\n");
  const sha = createHash("sha256").update("acs").digest("hex");
  try {
    await assert.rejects(h.offpr(["import", "--file", acs, "--sha256", sha, "--confirm", h.admin]), /missing --party/);
    await assert.rejects(h.offpr(["import", "--file", acs, "--party", "other::1220" + "8".repeat(64), "--sha256", sha, "--confirm", h.admin]), /is the export of coval3::.*, not of other::/);
    assert.equal(st.imports.length, 0);
    assert.equal(st.imports.length, 0);
  } finally { h.mock.stop(); }
});

test("isolate checks the synchronizer before it disconnects anything", async () => {
  const st = state({ connected: [{ synchronizerAlias: "other", physicalSynchronizerId: PSID_OTHER }] });
  st.registered = [registered(PSID)];
  const h = await harness(st);
  try {
    await assert.rejects(h.offpr(["isolate", "--confirm", h.admin]), /not connected to .*; refusing to disconnect anything/);
    assert.equal(st.connected.length, 1, "nothing was disconnected");
    assert.equal(st.modify.length, 0);
  } finally { h.mock.stop(); }
});

test("export: the deadline is a flag, an exported party is skipped loudly, --force redoes it", async () => {
  const st = state({ acs: Buffer.from("abc") });
  const h = await harness(st);
  try {
    const args = ["export", "--party", PARTY, "--target-uid", B, "--offset", "42", "--out-dir", join(h.dir, "acs")];
    await assert.rejects(h.offpr(args, ["--export-timeout-s", "abc"]), /--export-timeout-s abc is not a number of at least 1/);
    await h.offpr(args, ["--export-timeout-s", "60"]);
    assert.equal(st.exports.length, 1);
    const again = (await h.offpr(args)).stdout;
    assert.match(again, /skipped .*: exported before \(sha256 [0-9a-f]{64}\); --force exports it again/);
    assert.equal(st.exports.length, 1);
    await h.offpr(args, ["--force"]);
    assert.equal(st.exports.length, 2);
  } finally { h.mock.stop(); }
});

test("isolate is idempotent: already isolated is a success, disconnected-but-not-manual sets manualConnect", async () => {
  const done = state({ connected: [], registered: [registered(PSID, true)] });
  const h = await harness(done);
  try {
    const out = (await h.offpr(["isolate", "--confirm", h.admin])).stdout;
    assert.match(out, /already isolated/);
    assert.match(out, /connected now: \[\]/);
    assert.equal(done.modify.length, 0, "nothing was changed");
  } finally { h.mock.stop(); }
  const half = state({ connected: [], registered: [registered(PSID, false)] });
  const h2 = await harness(half);
  try {
    const out = (await h2.offpr(["isolate", "--confirm", h2.admin])).stdout;
    assert.match(out, /manualConnect=true/);
    assert.equal(half.modify.length, 1);
    assert.equal(varintField(half.modify[0].newConfig, 3), 1);
  } finally { h2.mock.stop(); }
  const other = state({ connected: [], registered: [registered(PSID_OTHER, true)] });
  const h3 = await harness(other);
  try {
    await assert.rejects(h3.offpr(["isolate", "--confirm", h3.admin]), /expected one registered synchronizer with physical id/);
  } finally { h3.mock.stop(); }
});

test("import-snapshot refuses a node that already saw the activation, and needs --party", async () => {
  const st = state({ connected: [], item: { party: PARTY, threshold: 1, participants: hosts([A, B], B) }, serial: 3 });
  const h = await harness(st);
  const f = join(h.dir, "snap.acs");
  writeFileSync(f, "snapshot-bytes");
  const sha = createHash("sha256").update("snapshot-bytes").digest("hex");
  try {
    await assert.rejects(h.offpr(["import-snapshot", "--file", f, "--sha256", sha, "--confirm", h.admin]), /missing --party/);
    await assert.rejects(h.offpr(["import-snapshot", "--file", f, "--party", PARTY, "--sha256", sha, "--confirm", h.admin]),
      (e) => /already shows the onboarding mapping .* as ACTIVE/.test(e.stderr) && /Restore the node's database/.test(e.stderr));
    assert.equal((st.snapshots ?? []).length, 0);
  } finally { h.mock.stop(); }
});

test("import-snapshot: the repair import of a trusted snapshot, with the same guards", async () => {
  const st = state({ connected: [] });
  const h = await harness(st);
  const f = join(h.dir, "snap.acs");
  writeFileSync(f, "snapshot-bytes");
  const sha = createHash("sha256").update("snapshot-bytes").digest("hex");
  try {
    await assert.rejects(h.offpr(["import-snapshot", "--file", f, "--confirm", h.admin]), /missing --sha256/);
    await assert.rejects(h.offpr(["import-snapshot", "--file", f, "--party", PARTY, "--sha256", "0".repeat(64), "--confirm", h.admin]), /sha256 of .* is /);
    await h.offpr(["import-snapshot", "--file", f, "--party", PARTY, "--sha256", sha, "--confirm", h.admin]);
    assert.equal(Buffer.concat(st.snapshots[0].map((m) => m.acsSnapshot)).toString(), "snapshot-bytes");
    assert.equal(st.snapshots[0][0].contractImportMode, "CONTRACT_IMPORT_MODE_VALIDATION");
    assert.equal(st.snapshots[0][0].synchronizerId, PSID.split("::").slice(0, 2).join("::"));
    await assert.rejects(h.offpr(["import-snapshot", "--file", f, "--party", PARTY, "--sha256", sha, "--confirm", h.admin]), /was imported before/);
    await h.offpr(["import-snapshot", "--file", f, "--party", PARTY, "--sha256", sha, "--confirm", h.admin, "--force"]);
    assert.equal(st.snapshots.length, 2);
  } finally { h.mock.stop(); }
  const connected = state();
  const h2 = await harness(connected);
  writeFileSync(join(h2.dir, "s.acs"), "x");
  try {
    await assert.rejects(h2.offpr(["import-snapshot", "--file", join(h2.dir, "s.acs"), "--sha256", createHash("sha256").update("x").digest("hex"), "--confirm", h2.admin]), /is connected to 1 synchronizer/);
    assert.equal((connected.snapshots ?? []).length, 0);
  } finally { h2.mock.stop(); }
});

test("a signature made by a session key keeps its delegation in the proposal file and in the load back", () => {
  const delegation = {
    sessionKey: Buffer.from("session-key-spki"), sessionKeySpec: "SIGNING_KEY_SPEC_EC_CURVE25519", validityPeriodFromInclusive: "1767225600000000",
    validityPeriodDurationSeconds: 3600, format: "SIGNATURE_FORMAT_CONCAT", signature: Buffer.alloc(64, 4), signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519",
  };
  const res = { transaction: { transaction: Buffer.from("0801", "hex"), signatures: [
    { format: "SIGNATURE_FORMAT_CONCAT", signature: Buffer.alloc(64, 1), signedBy: "1220ff", signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519", signatureDelegation: delegation },
    { format: "SIGNATURE_FORMAT_CONCAT", signature: Buffer.alloc(64, 2), signedBy: "1220ee", signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519" },
  ] } };
  const file = proposalFileBytes(res);
  const d = decodeSignedTopologyTransaction(file);
  assert.equal(d.signatures.length, 2);
  assert.ok(d.signatures[0].delegation, "the delegation is in the file");
  assert.equal(d.signatures[1].delegation, undefined);
  const back = decodeDelegation(d.signatures[0].delegation);
  assert.equal(back.validityPeriodFromInclusive, "1767225600000000");
  assert.equal(back.validityPeriodDurationSeconds, 3600);
  assert.deepEqual(back.sessionKey, Buffer.from("session-key-spki"));
  const obj = signedTxObject(file);
  assert.deepEqual(obj.signatures[0].signatureDelegation, { ...delegation, signature: Buffer.alloc(64, 4) });
  assert.equal(obj.signatures[1].signatureDelegation, undefined);
  assert.equal(decodeSignature(Buffer.from(d.signatures[0].delegation)).signedBy, "", "not a signature, just bytes: nothing else read from it");
});

test("watch-connection exits 0 while the node stays isolated and 3 the moment it is connected", async () => {
  const iso = state({ connected: [] });
  const a = await harness(iso);
  const conn = state();
  const b = await harness(conn);
  const watch = (mock) => run(process.execPath, [join(KIT, "watch-connection.mjs"), "--admin", mock.admin, "--minutes", "0.02", "--every", "0.2"]);
  try {
    const ok = await watch(a.mock);
    assert.match(ok.stdout, /connected=0/);
    await assert.rejects(watch(b.mock), (e) => e.code === 3 && /RECONNECTED while it should be isolated/.test(e.stdout));
  } finally { a.mock.stop(); b.mock.stop(); }
});

test("vetting-diff and upload-dars take the same node arguments as offpr, --psid included", async () => {
  const st = state();
  const h = await harness(st);
  try {
    for (const [script, args] of [["vetting-diff.mjs", ["snapshot", "--participant", A, "--out", join(h.dir, "v.json")]], ["upload-dars.mjs", ["--dir", h.dir, "--reference", join(h.dir, "r.json"), "--synchronizer-id", "x", "--dry-run"]]]) {
      writeFileSync(join(h.dir, "r.json"), JSON.stringify({ packages: [] }));
      const r = await run(process.execPath, [join(KIT, script), ...args, "--admin", h.admin, "--psid", PSID]).catch((e) => e);
      assert.ok(!/Unknown option|unknown option/.test(String(r.stderr ?? "")), `${script} accepts --psid`);
    }
  } finally { h.mock.stop(); }
});

test("the builders still refuse what they always refused", () => {
  const cur = { context: { serial: "4" }, item: { party: PARTY, threshold: 2, participants: hosts([A, C, D]) } };
  assert.throws(() => buildHostingProposal(cur, { addUid: A, permission: "OBSERVATION", protocolVersion: 36 }), /already hosts/);
  assert.throws(() => buildFinalProposal(cur, { hosts: [A, C, D], removeUid: A, threshold: 2, protocolVersion: 36 }), /removed host is in the final set/);
  assert.equal(buildHostingProposal(cur, { addUid: B, permission: "OBSERVATION", protocolVersion: 36 }).serial, 5);
  assert.equal(C > "", true);
  assert.ok(D);
});
