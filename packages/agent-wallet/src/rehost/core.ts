/**
 * Check a party-to-participant hosting proposal, then sign it with the party's own key.
 * Anything but these three shapes is refused before the key is touched:
 *   add    exactly one new host, with the onboarding flag; nothing else changes;
 *   final  an explicit final host set and removed list that together are the current hosts;
 *   abort  removes the one host that is still onboarding; nothing else changes.
 * Every shape needs canonical proposal bytes, two agreeing readings of the current mapping,
 * serial = current + 1 and a threshold within 1..confirming hosts. Topology v30 and v31 are read.
 */
import { createPrivateKey, createPublicKey, sign as edSign } from "node:crypto";
import {
  cantonHash,
  HASH_PURPOSE_TOPOLOGY_TRANSACTION_SIGNATURE,
  decodeSignedTopologyTransaction,
  decodeTopologyTransaction,
  appendSignature,
  PERMISSION,
  HOSTING_STATE,
  keyFingerprint,
  sameSigningKeys,
  CANONICAL_UID,
  KEY_USAGE,
  KEY_SPEC,
  type Hosting,
  type PartyToParticipant,
  type PartySigningKeys,
  type SignedTopologyTransaction,
  type TopologyTransaction,
} from "./topology.js";
import { COVALIDATED_HOSTING_MAINNET } from "../covalidators.js";

const PERM_BY_NAME: Record<string, number> = { SUBMISSION: 1, CONFIRMATION: 2, OBSERVATION: 3 };
export const SUBMISSION = 1;
export const OBSERVATION = 3;
export const CONFIRMATION = 2;

export function parsePermission(name: string): number {
  const p = PERM_BY_NAME[String(name).toUpperCase()];
  if (!p) throw new Error(`unknown permission ${name} (SUBMISSION | CONFIRMATION | OBSERVATION)`);
  return p;
}

const refuse = (why: string): never => {
  throw new Error(`refusing to sign: ${why}`);
};

const permName = (n: number): string => PERMISSION[n] ?? String(n);
const fmtHost = (h: Hosting): string =>
  `${h.uid}:${permName(h.permission)}${h.onboarding ? "+onboarding" : h.active ? "" : `+state ${HOSTING_STATE[h.state ?? 0] ?? h.state}`}`;
const hostList = (hosts: readonly Hosting[]): string => hosts.map(fmtHost).sort().join(" ");
const specList = (hosts: readonly HostSpec[]): string => hosts.map((h) => `${h.uid}:${permName(h.permission)}`).sort().join(" ");
const isConfirming = (h: Hosting): boolean => h.permission !== OBSERVATION && h.active;

/** A host the owner expects, typed by the owner: `uid:PERMISSION`. */
export interface HostSpec {
  uid: string;
  permission: number;
}

/** Parse `uid:PERM,uid:PERM` (a uid itself contains `::`, so the permission is after the LAST colon). */
export function parseHostSpecs(text: string): HostSpec[] {
  return text
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const i = x.lastIndexOf(":");
      if (i <= 0 || x[i - 1] === ":") throw new Error(`host ${JSON.stringify(x)} must be uid:PERMISSION (CONFIRMATION | OBSERVATION | SUBMISSION)`);
      return { uid: x.slice(0, i), permission: parsePermission(x.slice(i + 1)) };
    });
}

export interface AddExpectation {
  shape: "add";
  party: string;
  addUid: string;
  /** The permission the new host gets: OBSERVATION or CONFIRMATION (never SUBMISSION). */
  addPermission: number;
  /** The party's CURRENT hosts, typed by the owner (not read from anything the operator hands over). */
  expectHosts: readonly HostSpec[];
  /** The party's CURRENT threshold, typed by the owner. */
  threshold: number;
  /** TopologyTransaction bytes of the party's current mapping, read at least twice, independently. */
  currents: readonly Uint8Array[];
  /** The current serial, read independently of the readings; the proposal must be this + 1. */
  currentSerial?: number | undefined;
  /** The wallet was created co-validated (the pinned trio at threshold 2): warn if the hosts typed are not that. */
  covalidatedWallet?: boolean | undefined;
}

export interface FinalExpectation {
  shape: "final";
  party: string;
  finalHosts: readonly string[];
  /** Hosts that go. final + removed must be exactly the current hosts. */
  removed: readonly string[];
  threshold: number;
  currents: readonly Uint8Array[];
  currentSerial?: number | undefined;
}

/** Abort a hosting that is still onboarding: remove exactly the one onboarding host, change nothing else. */
export interface AbortExpectation {
  shape: "abort";
  party: string;
  /** The onboarding host that goes. */
  removeUid: string;
  /** The hosts that stay, with their permissions, typed by the owner. */
  expectHosts: readonly HostSpec[];
  /** The threshold, unchanged. */
  threshold: number;
  currents: readonly Uint8Array[];
  currentSerial?: number | undefined;
}

export type Expectation = AddExpectation | FinalExpectation | AbortExpectation;

export interface Facts {
  signed: SignedTopologyTransaction;
  tx: TopologyTransaction;
  /** What is signed: the Canton hash of the transaction bytes, computed here. */
  hash: Buffer;
  hosts: string[];
  threshold: number;
  partyKey: Buffer;
  /** One line: what this signature does. */
  summary: string;
  /** Loud warnings (threshold or confirming hosts going down, a co-validated wallet leaving the trio). */
  warnings: string[];
  /** Human-readable lines: what changes from the current mapping to the proposal. */
  diff: string[];
}

function ptpOf(tx: TopologyTransaction, what: string): PartyToParticipant {
  const m = tx.mapping;
  if (!m || m.kind !== "PartyToParticipant") return refuse(`${what} is ${m?.kind ?? "missing"}, expected PartyToParticipant`);
  return m as PartyToParticipant;
}

function decodeTx(bytes: Uint8Array, what: string): TopologyTransaction {
  try {
    return decodeTopologyTransaction(bytes);
  } catch (e) {
    return refuse(`${what}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** The party's own single key: its fingerprint is the namespace. The key must be exactly a
 *  32-byte Ed25519 point or its 44-byte SubjectPublicKeyInfo: nothing is read "from the end". */
function checkPartyKeys(m: PartyToParticipant, party: string): Buffer {
  const k = m.partySigningKeys;
  if (!k) return refuse("the proposal has no party signing keys");
  if (k.keys.length !== 1) refuse(`party signing keys: ${k.keys.length} keys, expected 1`);
  if (k.threshold !== 1) refuse(`party signing keys threshold ${k.threshold}, expected 1`);
  const key = k.keys[0] as PartySigningKeys["keys"][number];
  if (key.keySpec !== KEY_SPEC.SIGNING_KEY_SPEC_EC_CURVE25519) refuse(`party signing key spec ${key.keySpec}, expected EC_CURVE25519`);
  // Without these the party can no longer control its namespace or sign: a proposal must not take them away.
  for (const u of [KEY_USAGE.SIGNING_KEY_USAGE_NAMESPACE, KEY_USAGE.SIGNING_KEY_USAGE_PROTOCOL]) {
    if (!key.usage.includes(u)) refuse(`party signing key lacks usage ${u}`);
  }
  const namespace = party.split("::")[1];
  const pub = key.publicKey;
  let raw: Buffer;
  if (pub.length === 32) raw = pub;
  else if (pub.length === 44 && pub.subarray(0, 12).equals(SPKI_ED25519_PREFIX)) raw = pub.subarray(12);
  else return refuse("party signing key is neither a 32-byte Ed25519 key nor its SubjectPublicKeyInfo");
  // A fingerprint is over the key bytes as encoded: the point, or the whole SPKI of that same point.
  const forms = [pub, raw, Buffer.concat([SPKI_ED25519_PREFIX, raw])];
  if (!forms.some((b) => keyFingerprint(b) === namespace)) refuse("party signing key is not the party's own key");
  return raw;
}

function checkHostSet(hosts: readonly Hosting[], what: string): void {
  const seen = new Set<string>();
  for (const h of hosts) {
    // Canton normalizes a `PAR::` prefix away and keeps the strongest permission of what it then sees as
    // a duplicate: a uid in any other form than the canonical one is a way to hide a host.
    if (!CANONICAL_UID.test(h.uid)) refuse(`${what}: host ${JSON.stringify(h.uid)} is not a canonical participant uid (<name>::1220<64 hex>, no PAR:: prefix)`);
    if (seen.has(h.uid)) refuse(`${what}: ${h.uid} is listed twice`);
    seen.add(h.uid);
    if (!PERMISSION[h.permission]) refuse(`${what}: ${h.uid} has permission ${h.permission}`);
    if (!h.onboarding && !h.active) refuse(`${what}: ${h.uid} is in hosting state ${HOSTING_STATE[h.state ?? 0] ?? h.state}, not active`);
  }
}

function checkSpecs(specs: readonly HostSpec[] | undefined, what: string): HostSpec[] {
  if (!specs?.length) return refuse(`need ${what} (--hosts uid:PERMISSION,...), typed by you`);
  const seen = new Set<string>();
  for (const h of specs) {
    if (!CANONICAL_UID.test(h.uid)) refuse(`${what}: ${JSON.stringify(h.uid)} is not a canonical participant uid (<name>::1220<64 hex>, no PAR:: prefix)`);
    if (seen.has(h.uid)) refuse(`${what}: ${h.uid} is listed twice`);
    seen.add(h.uid);
  }
  return [...specs];
}

/** Threshold within 1..the confirming hosts (the ones that are not observing and not onboarding). */
function checkThreshold(m: PartyToParticipant, what: string): void {
  const confirming = m.participants.filter(isConfirming).length;
  if (m.threshold < 1 || m.threshold > confirming) {
    refuse(`${what}: threshold ${m.threshold} is not within 1..${confirming} (the confirming hosts)`);
  }
}

interface Reading {
  tx: TopologyTransaction;
  m: PartyToParticipant;
}

/** The summary two readings must agree on, whichever topology version they came in. */
function summary(r: Reading): string {
  const k = r.m.partySigningKeys;
  const keys = k
    ? `${k.threshold}:` +
      k.keys.map((x) => [x.publicKey.toString("hex"), x.format, [...x.usage].sort((a, b) => a - b).join(","), x.keySpec, x.scheme].join("|")).sort().join(",")
    : "none";
  return [r.tx.operation, r.tx.serial, r.m.party, r.m.threshold, hostList(r.m.participants), keys].join(" / ");
}

/** The current mapping, from at least two independent readings that must agree. For "abort" exactly the
 *  one host `onboardingUid` is onboarding; otherwise none is. */
function readCurrent(expect: Expectation, onboardingUid?: string): Reading {
  if (expect.currents.length < 2) refuse("need two independent readings of the current mapping (from two different nodes)");
  const readings = expect.currents.map((b, i) => {
    const tx = decodeTx(b, `current mapping reading ${i + 1}`);
    const m = ptpOf(tx, `current mapping reading ${i + 1}`);
    if (m.party !== expect.party) refuse(`current mapping reading ${i + 1} is not this party's`);
    if (tx.operation !== 1) refuse(`current mapping reading ${i + 1} has operation ${tx.operation}`);
    return { tx, m } satisfies Reading;
  });
  const first = readings[0] as Reading;
  const want = summary(first);
  readings.forEach((r, i) => {
    if (summary(r) !== want) refuse(`the readings of the current mapping differ (reading 1 vs reading ${i + 1}): [${want}] vs [${summary(r)}]`);
  });
  if (expect.currentSerial !== undefined && first.tx.serial !== expect.currentSerial) {
    refuse(`current mapping has serial ${first.tx.serial}, but the independently read serial is ${expect.currentSerial}`);
  }
  if (first.m.participants.length === 0) refuse("the current mapping has no hosts");
  checkHostSet(first.m.participants, "current mapping");
  const flagged = first.m.participants.filter((h) => h.onboarding);
  if (onboardingUid === undefined) {
    if (flagged.length) refuse("an existing host carries the onboarding flag");
  } else if (flagged.length !== 1 || flagged[0]?.uid !== onboardingUid) {
    refuse(`abort needs ${onboardingUid} to be the one and only onboarding host of the current mapping`);
  }
  // A key marker with no key in it cannot be compared with anything: refuse, never skip the check.
  if (!first.m.partySigningKeys || first.m.partySigningKeys.keys.length === 0) refuse("the current mapping has no party signing keys (an empty marker is not a key)");
  checkThreshold(first.m, "current mapping");
  return first;
}

/** Decode the proposal and run the checks every shape shares. */
function decodeAndCheckCommon(
  proposalBytes: Uint8Array,
  expect: Expectation,
  onboardingUid?: string
): { signed: SignedTopologyTransaction; tx: TopologyTransaction; m: PartyToParticipant; partyKey: Buffer; cur: Reading } {
  let signed: SignedTopologyTransaction;
  try {
    signed = decodeSignedTopologyTransaction(proposalBytes);
  } catch (e) {
    return refuse(`the proposal: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (signed.multiSigCount) refuse("the proposal carries multi-transaction signatures");
  const tx = decodeTx(signed.transaction, "the proposal");
  if (tx.operation !== 1) refuse(`operation is ${tx.operation}, expected ADD_REPLACE`);
  const m = ptpOf(tx, "mapping");
  if (m.party !== expect.party) refuse(`party is ${m.party}, expected ${expect.party}`);
  checkHostSet(m.participants, "the proposal");
  const partyKey = checkPartyKeys(m, expect.party);

  const cur = readCurrent(expect, onboardingUid);
  if (tx.serial !== cur.tx.serial + 1) refuse(`serial is ${tx.serial}, expected ${cur.tx.serial + 1}`);
  const curKeys = cur.m.partySigningKeys as PartySigningKeys;
  // Byte for byte over the whole key encoding: the key message is the same in v30 and v31.
  if (!sameSigningKeys(m.partySigningKeys as PartySigningKeys, curKeys)) refuse("party signing keys changed");
  checkThreshold(m, "the proposal");
  return { signed, tx, m, partyKey, cur };
}

function describeDiff(cur: PartyToParticipant, next: PartyToParticipant, serials: [number, number]): string[] {
  const lines: string[] = [`serial: ${serials[0]} -> ${serials[1]}`];
  const by = (hs: readonly Hosting[]): Map<string, Hosting> => new Map(hs.map((h) => [h.uid, h]));
  const a = by(cur.participants);
  const b = by(next.participants);
  for (const [uid, h] of a) {
    const n = b.get(uid);
    if (!n) lines.push(`host   - ${fmtHost(h)}`);
    else if (fmtHost(n) !== fmtHost(h)) lines.push(`host   ~ ${uid}: ${fmtHost(h).slice(uid.length + 1)} -> ${fmtHost(n).slice(uid.length + 1)}`);
    else lines.push(`host   = ${fmtHost(h)}`);
  }
  for (const [uid, h] of b) if (!a.has(uid)) lines.push(`host   + ${fmtHost(h)}`);
  lines.push(`threshold: ${cur.threshold} -> ${next.threshold}`);
  const ck = cur.partySigningKeys;
  const nk = next.partySigningKeys;
  const keyText = (k: PartySigningKeys | undefined): string =>
    k ? `${k.keys.length} key(s), threshold ${k.threshold}, ${k.keys.map((x) => keyFingerprint(x.publicKey).slice(0, 12)).join(",")}` : "none";
  lines.push(ck && nk && sameSigningKeys(ck, nk) ? `party keys: unchanged (${keyText(nk)})` : `party keys: ${keyText(ck)} -> ${keyText(nk)}`);
  return lines;
}

export const DIFF_LEGEND = "legend: host +  added, -  removed, ~  permission or state changed, =  unchanged; hosts: onboarding = receives events, does not confirm yet";

function summarize(what: string, cur: PartyToParticipant, next: PartyToParticipant): string {
  const conf = (m: PartyToParticipant): number => m.participants.filter(isConfirming).length;
  return (
    `${what}: hosts ${cur.participants.length} -> ${next.participants.length}, ` +
    `confirming hosts ${conf(cur)} -> ${conf(next)}, threshold ${cur.threshold} -> ${next.threshold}, ` +
    `party keys ${cur.partySigningKeys && next.partySigningKeys && sameSigningKeys(cur.partySigningKeys, next.partySigningKeys) ? "unchanged" : "CHANGED"}`
  );
}

function lossWarnings(cur: PartyToParticipant, next: PartyToParticipant): string[] {
  const out: string[] = [];
  const conf = (m: PartyToParticipant): number => m.participants.filter(isConfirming).length;
  if (next.threshold < cur.threshold) {
    out.push(`WARNING: the threshold goes DOWN, ${cur.threshold} -> ${next.threshold}: fewer participants have to agree for this party to act. Sign only if that is what you intend.`);
  }
  if (conf(next) < conf(cur)) {
    out.push(`WARNING: the number of CONFIRMING hosts goes DOWN, ${conf(cur)} -> ${conf(next)}. Sign only if that is what you intend.`);
  }
  return out;
}

function finish(c: ReturnType<typeof decodeAndCheckCommon>, what: string, extra: string[] = []): Facts {
  const { signed, tx, m, partyKey, cur } = c;
  // The hash is computed here from the transaction bytes: no hash from the caller or the node is signed.
  const hash = cantonHash(HASH_PURPOSE_TOPOLOGY_TRANSACTION_SIGNATURE, signed.transaction);
  return {
    signed, tx, hash, hosts: m.participants.map(fmtHost), threshold: m.threshold, partyKey,
    summary: summarize(what, cur.m, m),
    warnings: [...lossWarnings(cur.m, m), ...extra],
    diff: describeDiff(cur.m, m, [cur.tx.serial, tx.serial]),
  };
}

/** Whether the owner's typed hosts are the pinned co-validated trio at threshold 2. */
function isPinnedTrio(specs: readonly HostSpec[], threshold: number): boolean {
  const pinned = [...COVALIDATED_HOSTING_MAINNET.hosts] as string[];
  return (
    threshold === COVALIDATED_HOSTING_MAINNET.threshold &&
    specs.length === pinned.length &&
    specs.every((h) => pinned.includes(h.uid) && h.permission === CONFIRMATION)
  );
}

/** Shape "add": the current hosts unchanged plus exactly one new host with the onboarding flag. The owner types
 *  the current hosts and threshold, so whoever hands over the readings cannot choose the starting point. */
export function checkProposal(proposalBytes: Uint8Array, expect: AddExpectation): Facts {
  if (!CANONICAL_UID.test(expect.addUid ?? "")) refuse("the uid of the host to add is missing or not a canonical participant uid (<name>::1220<64 hex>)");
  if (expect.addPermission !== OBSERVATION && expect.addPermission !== CONFIRMATION) {
    refuse("the added host may be OBSERVATION or CONFIRMATION only (never SUBMISSION)");
  }
  const expectHosts = checkSpecs(expect.expectHosts, "the party's current hosts");
  if (!Number.isInteger(expect.threshold) || expect.threshold < 1) refuse("need the party's current threshold (--threshold), typed by you");
  if (expectHosts.some((h) => h.uid === expect.addUid)) refuse("the host to add is already one of the current hosts you typed");
  const c = decodeAndCheckCommon(proposalBytes, expect);
  const { m, cur } = c;

  // The readings must be what the owner typed.
  if (cur.m.threshold !== expect.threshold) refuse(`the readings say the current threshold is ${cur.m.threshold}, you typed ${expect.threshold}`);
  if (hostList(cur.m.participants) !== specList(expectHosts)) {
    refuse(`the readings say the current hosts are [${hostList(cur.m.participants)}], you typed [${specList(expectHosts)}]`);
  }

  const added = m.participants.filter((h) => h.uid === expect.addUid);
  if (added.length !== 1) refuse(`target ${expect.addUid} appears ${added.length} times`);
  const target = added[0] as Hosting;
  if (!target.onboarding) refuse("target is added without the onboarding flag");
  if (target.permission !== expect.addPermission) {
    refuse(`target permission is ${permName(target.permission)}, expected ${permName(expect.addPermission)}`);
  }
  const others = m.participants.filter((h) => h.uid !== expect.addUid);
  if (others.some((h) => h.onboarding)) refuse("an existing host carries the onboarding flag");
  if (m.participants.length !== cur.m.participants.length + 1) refuse("exactly one host may be added");
  const want = hostList(cur.m.participants);
  const got = hostList(others);
  if (want !== got) refuse(`existing hosts changed: [${want}] -> [${got}]`);
  if (m.threshold !== expect.threshold) refuse(`threshold changed ${expect.threshold} -> ${m.threshold}`);

  const extra: string[] = [];
  if (!isPinnedTrio(expectHosts, expect.threshold)) {
    if (expect.covalidatedWallet === true) {
      extra.push("WARNING: this wallet was created co-validated (the pinned trio at threshold 2), but the hosts and threshold you typed are not that. Stop and check what the party's hosting really is.");
    } else if (expect.covalidatedWallet === undefined) {
      extra.push("note: the hosts you typed are not the pinned co-validated trio at threshold 2. If this wallet was created co-validated, stop and check.");
    }
  }
  return finish(c, `adds ${expect.addUid} as ${permName(expect.addPermission)} (onboarding)`, extra);
}

/** Shape "final": exactly `finalHosts` (all CONFIRMATION and active), `removed` gone, final + removed = the
 *  current hosts, threshold = `threshold`, party keys unchanged. */
export function checkFinalProposal(proposalBytes: Uint8Array, expect: FinalExpectation): Facts {
  if (!expect.finalHosts?.length || !Number.isInteger(expect.threshold)) refuse("need finalHosts and threshold");
  if (!Array.isArray(expect.removed) || expect.removed.length === 0) refuse("need an explicit list of removed hosts");
  for (const uid of [...expect.finalHosts, ...expect.removed]) {
    if (!CANONICAL_UID.test(uid)) refuse(`${JSON.stringify(uid)} is not a canonical participant uid (<name>::1220<64 hex>, no PAR:: prefix)`);
  }
  const finalSet = new Set(expect.finalHosts);
  const removedSet = new Set(expect.removed);
  if (finalSet.size !== expect.finalHosts.length) refuse("duplicate host in the expected final set");
  if (removedSet.size !== expect.removed.length) refuse("duplicate host in the removed list");
  for (const uid of expect.removed) if (finalSet.has(uid)) refuse(`${uid} is both removed and in the expected final set`);
  const c = decodeAndCheckCommon(proposalBytes, expect);
  const { m, cur } = c;

  // Nothing may vanish or appear without being named: final + removed = current.
  const currentUids = new Set(cur.m.participants.map((h) => h.uid));
  const named = new Set([...finalSet, ...removedSet]);
  for (const uid of currentUids) if (!named.has(uid)) refuse(`current host ${uid} is neither in the final set nor in the removed list`);
  for (const uid of named) if (!currentUids.has(uid)) refuse(`${uid} is not a current host`);

  for (const h of m.participants) {
    if (removedSet.has(h.uid)) refuse(`${h.uid} is still a host`);
    if (h.onboarding) refuse(`${h.uid} carries the onboarding flag`);
    if (h.permission !== CONFIRMATION) refuse(`${h.uid} permission is ${permName(h.permission)}, expected CONFIRMATION`);
  }
  const got = m.participants.map((h) => h.uid).sort();
  const want = [...finalSet].sort();
  if (got.join(" ") !== want.join(" ")) refuse(`hosts are [${got.join(" ")}], expected [${want.join(" ")}]`);
  if (m.threshold !== expect.threshold) refuse(`threshold is ${m.threshold}, expected ${expect.threshold}`);
  return finish(c, `final host set (removes ${[...removedSet].join(", ")})`);
}

/** Shape "abort", the rollback: the current mapping has exactly one host that is still onboarding, and the
 *  proposal removes it and changes nothing else (hosts and permissions, threshold, party keys). */
export function checkAbortProposal(proposalBytes: Uint8Array, expect: AbortExpectation): Facts {
  if (!CANONICAL_UID.test(expect.removeUid ?? "")) refuse("the uid of the onboarding host to remove is missing or not a canonical participant uid");
  const expectHosts = checkSpecs(expect.expectHosts, "the hosts that stay");
  if (!Number.isInteger(expect.threshold) || expect.threshold < 1) refuse("need the party's threshold (--threshold), typed by you");
  if (expectHosts.some((h) => h.uid === expect.removeUid)) refuse("the host to remove is also in the hosts that stay");
  const c = decodeAndCheckCommon(proposalBytes, expect, expect.removeUid);
  const { m, cur } = c;
  const remaining = cur.m.participants.filter((h) => h.uid !== expect.removeUid);
  if (hostList(remaining) !== specList(expectHosts)) refuse(`the readings say the hosts that stay are [${hostList(remaining)}], you typed [${specList(expectHosts)}]`);
  if (cur.m.threshold !== expect.threshold) refuse(`the readings say the threshold is ${cur.m.threshold}, you typed ${expect.threshold}`);
  if (m.participants.some((h) => h.uid === expect.removeUid)) refuse(`${expect.removeUid} is still a host`);
  if (m.participants.some((h) => h.onboarding)) refuse("a host in the proposal carries the onboarding flag");
  if (hostList(m.participants) !== hostList(remaining)) refuse(`hosts changed beyond the removal: [${hostList(remaining)}] -> [${hostList(m.participants)}]`);
  if (m.threshold !== expect.threshold) refuse(`threshold changed ${expect.threshold} -> ${m.threshold}`);
  return finish(c, `ABORT: removes the onboarding host ${expect.removeUid}`);
}

/** Both Canton fingerprint forms of a key: over the SPKI and over the raw point. */
export function defaultFingerprintsOf(spki: Uint8Array): string[] {
  return [keyFingerprint(spki), keyFingerprint(spki.subarray(spki.length - 32))];
}

/** Check a proposal of any shape (no key touched). */
export function checkAny(proposalBytes: Uint8Array, expect: Expectation): Facts {
  if (expect.shape === "final") return checkFinalProposal(proposalBytes, expect);
  if (expect.shape === "abort") return checkAbortProposal(proposalBytes, expect);
  return checkProposal(proposalBytes, expect);
}

/** Sign the checked hash with the party's Ed25519 key. */
export async function signProposal(
  proposalBytes: Uint8Array,
  expect: Expectation,
  pkcs8Pem: string,
  fingerprintsOf: (spki: Buffer) => string[] | Promise<string[]> = defaultFingerprintsOf
): Promise<Facts & { signedBy: string; signature: Buffer; out: Buffer }> {
  const facts = checkAny(proposalBytes, expect);
  const key = createPrivateKey(pkcs8Pem.trim());
  if (key.asymmetricKeyType !== "ed25519") throw new Error("refusing to sign: not an Ed25519 key");
  const spki = createPublicKey(key).export({ type: "spki", format: "der" });
  const namespace = expect.party.split("::")[1] as string;
  const fps = await fingerprintsOf(spki);
  if (!fps.includes(namespace)) throw new Error("refusing to sign: this key does not control the party");
  if (!facts.partyKey.equals(spki.subarray(spki.length - 32))) {
    throw new Error("refusing to sign: the proposal's party signing key is not this key");
  }
  if (facts.signed.signatures.some((s) => s.signedBy === namespace)) {
    throw new Error("refusing to sign: the proposal already carries this party's signature");
  }
  const signature = edSign(null, facts.hash, key); // raw R||S, i.e. SIGNATURE_FORMAT_CONCAT
  const out = appendSignature(proposalBytes, { signature, signedBy: namespace });
  return { ...facts, signedBy: namespace, signature, out };
}
