// Pure helpers for the offline party replication driver (no I/O), so the
// request shapes are unit-tested before they ever reach a node.
import { decodeSignedTopologyTransaction, encodeSignatureAny, encodeDelegation, decodeDelegation } from "./topology.mjs";
import { currentFromList } from "./convert.mjs";
import { encLenField, encVarintField } from "./pb.mjs";

/** The topology protocol version of a synchronizer, from its physical id (`name::1220…::37-0` is PV 37). */
export function protocolVersionOfPsid(psid) {
  const m = /::(\d+)-\d+$/.exec(String(psid ?? ""));
  if (!m) throw new Error(`cannot read the protocol version from the physical synchronizer id ${psid}: pass --topology-pv`);
  return Number(m[1]);
}

/** PV 37 and later: topology transactions are v31 (a hosting STATE instead of the onboarding flag). */
export const V31_FROM_PROTOCOL_VERSION = 37;

const PERMISSION_NAME = { SUBMISSION: "PARTICIPANT_PERMISSION_SUBMISSION", CONFIRMATION: "PARTICIPANT_PERMISSION_CONFIRMATION", OBSERVATION: "PARTICIPANT_PERMISSION_OBSERVATION" };

/** "global-domain::1220…::35-2" -> "global-domain::1220…" (physical -> logical). */
export function logicalOf(psid) {
  const parts = psid.split("::");
  if (parts.length === 3 && /^\d+-\d+$/.test(parts[2])) return parts.slice(0, 2).join("::");
  if (parts.length === 2) return psid;
  throw new Error(`not a synchronizer id: ${psid}`);
}

/** The Authorize `proposal` for a PartyToParticipant: in the layout of `protocolVersion`.
 *  `hosts`: [{participantUid, permission, onboarding}] (permission is the enum name). */
function proposalOf({ serial, party, threshold, hosts, partySigningKeys, protocolVersion }) {
  const v31 = protocolVersion >= V31_FROM_PROTOCOL_VERSION;
  const participants = hosts.map((h) =>
    v31
      ? { participantUid: h.participantUid, permission: h.permission, state: h.onboarding ? "HOSTING_STATE_ONBOARDING" : "HOSTING_STATE_ACTIVE" }
      : { participantUid: h.participantUid, permission: h.permission, ...(h.onboarding ? { onboarding: {} } : {}) }
  );
  const mapping = { partyToParticipant: { party, threshold, participants, ...(partySigningKeys ? { partySigningKeys } : {}) } };
  return {
    change: "TOPOLOGY_CHANGE_OP_ADD_REPLACE",
    serial,
    ...(v31 ? { v31: mapping } : { v30: mapping }),
    protocolVersion,
  };
}

function currentSerialOf(result) {
  const serial = Number(result.context?.serial);
  if (!Number.isInteger(serial) || serial < 1) throw new Error(`bad current serial ${result.context?.serial}`);
  return serial;
}

/** From the party's one current PartyToParticipant result (ListPartyToParticipant),
 *  the Authorize proposal that adds `addUid` with the onboarding flag and
 *  changes nothing else. */
export function buildHostingProposal(result, { addUid, permission, protocolVersion }) {
  const item = result?.item;
  if (!item?.party) throw new Error("no current mapping");
  const perm = PERMISSION_NAME[String(permission).toUpperCase()];
  if (!perm) throw new Error(`unknown permission ${permission}`);
  const existing = item.participants ?? [];
  if (existing.some((h) => h.participantUid === addUid)) throw new Error(`${addUid} already hosts ${item.party}`);
  if (existing.some((h) => h.onboarding)) throw new Error(`${item.party} is already onboarding somewhere`);
  return proposalOf({
    serial: currentSerialOf(result) + 1,
    party: item.party,
    threshold: item.threshold,
    hosts: [...existing.map((h) => ({ participantUid: h.participantUid, permission: h.permission })), { participantUid: addUid, permission: perm, onboarding: true }],
    partySigningKeys: item.partySigningKeys,
    protocolVersion,
  });
}

/** The final proposal of a recovery: exactly `hosts`, all CONFIRMATION, no
 *  onboarding flag, `threshold`, the keys as they are. `removeUid` must be a
 *  current host and must not be in `hosts`. */
export function buildFinalProposal(result, { hosts, removeUid, threshold, protocolVersion }) {
  const item = result?.item;
  if (!item?.party) throw new Error("no current mapping");
  const existing = (item.participants ?? []).map((h) => h.participantUid);
  if (!existing.includes(removeUid)) throw new Error(`${removeUid} is not a current host of ${item.party}`);
  if (hosts.includes(removeUid)) throw new Error("the removed host is in the final set");
  if (item.participants.some((h) => h.onboarding)) throw new Error(`${item.party} is still onboarding somewhere (to give up the new host use propose-abort)`);
  for (const uid of hosts) if (!existing.includes(uid)) throw new Error(`${uid} is not a current host of ${item.party}`);
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > hosts.length) throw new Error(`bad threshold ${threshold} for ${hosts.length} hosts`);
  return proposalOf({
    serial: currentSerialOf(result) + 1,
    party: item.party,
    threshold,
    hosts: hosts.map((uid) => ({ participantUid: uid, permission: PERMISSION_NAME.CONFIRMATION })),
    partySigningKeys: item.partySigningKeys,
    protocolVersion,
  });
}

/** The rollback of a hosting that is still onboarding: the same mapping without `removeUid`, which must be the
 *  one and only host with the onboarding flag. Every other host keeps its permission; threshold and keys stay. */
export function buildAbortProposal(result, { removeUid, protocolVersion }) {
  const item = result?.item;
  if (!item?.party) throw new Error("no current mapping");
  const existing = item.participants ?? [];
  const flagged = existing.filter((h) => h.onboarding);
  if (flagged.length !== 1 || flagged[0].participantUid !== removeUid) {
    throw new Error(`${removeUid} is not the one and only onboarding host of ${item.party} (onboarding: ${flagged.map((h) => h.participantUid).join(", ") || "none"})`);
  }
  const rest = existing.filter((h) => h.participantUid !== removeUid);
  if (rest.length === 0) throw new Error("removing the onboarding host would leave the party with no host");
  return proposalOf({
    serial: currentSerialOf(result) + 1,
    party: item.party,
    threshold: item.threshold,
    hosts: rest.map((h) => ({ participantUid: h.participantUid, permission: h.permission })),
    partySigningKeys: item.partySigningKeys,
    protocolVersion,
  });
}

const SIGNATURE_FORMAT_NUM = { SIGNATURE_FORMAT_RAW: 1, SIGNATURE_FORMAT_DER: 2, SIGNATURE_FORMAT_CONCAT: 3 };
const SIGNATURE_SPEC_NUM = { SIGNING_ALGORITHM_SPEC_ED25519: 1, SIGNING_ALGORITHM_SPEC_EC_DSA_SHA_256: 2, SIGNING_ALGORITHM_SPEC_EC_DSA_SHA_384: 3 };
const KEY_SPEC_NUM = { SIGNING_KEY_SPEC_EC_CURVE25519: 1, SIGNING_KEY_SPEC_EC_P256: 2, SIGNING_KEY_SPEC_EC_P384: 3, SIGNING_KEY_SPEC_EC_SECP256K1: 4 };
const num = (table, v, what) => {
  if (typeof v === "number") return v;
  if (v === undefined || v === null || v === "" || v === "SIGNATURE_FORMAT_UNSPECIFIED") return 0;
  if (!(v in table)) throw new Error(`unsupported ${what} ${v}`);
  return table[v];
};

/** A node's SignatureDelegation (gRPC object) as the raw message bytes, nothing dropped. */
function delegationBytes(d) {
  return encodeDelegation({
    sessionKey: d.sessionKey,
    sessionKeySpec: num(KEY_SPEC_NUM, d.sessionKeySpec, "session key spec"),
    validityPeriodFromInclusive: d.validityPeriodFromInclusive,
    validityPeriodDurationSeconds: Number(d.validityPeriodDurationSeconds ?? 0),
    format: num(SIGNATURE_FORMAT_NUM, d.format, "delegation signature format"),
    signature: d.signature,
    signingAlgorithmSpec: num(SIGNATURE_SPEC_NUM, d.signingAlgorithmSpec, "delegation algorithm spec"),
  });
}

/** The proposal file: the transaction bytes exactly as the node serialized
 *  them, flagged as a proposal, with the signatures the node's Authorize
 *  attached (the target's own, a session-key delegation included). The party's
 *  signature is appended later. */
export function proposalFileBytes(authorizeResponse) {
  const t = authorizeResponse?.transaction;
  if (!t?.transaction?.length) throw new Error("no transaction in the Authorize answer");
  const sigs = (t.signatures ?? []).map((g) => {
    const format = num(SIGNATURE_FORMAT_NUM, g.format, "signature format");
    const spec = num(SIGNATURE_SPEC_NUM, g.signingAlgorithmSpec, "signature algorithm");
    if (!format || !spec) throw new Error(`unsupported signature ${g.format}/${g.signingAlgorithmSpec}`);
    return encLenField(2, encodeSignatureAny({ format, spec, signature: Buffer.from(g.signature), signedBy: g.signedBy, delegation: g.signatureDelegation ? delegationBytes(g.signatureDelegation) : undefined }));
  });
  return Buffer.concat([encLenField(1, Buffer.from(t.transaction)), ...sigs, encVarintField(3, 1)]);
}

/** The current mapping as TopologyTransaction bytes (wrapped with its version), for the owner's signer. */
export const currentTxBytes = (result) => currentFromList({ results: [result] }, result.item.party);

/** Chunk an ACS snapshot into ImportPartyAcs messages; metadata rides on the first. */
export function acsImportMessages(buf, { synchronizerId, partyId, workflowIdPrefix = "offpr", chunk = 1 << 20 }) {
  const meta = { synchronizerId, workflowIdPrefix, contractImportMode: "CONTRACT_IMPORT_MODE_VALIDATION", partyId };
  if (buf.length === 0) return [{ acsSnapshot: Buffer.alloc(0), ...meta }];
  const out = [];
  for (let i = 0; i < buf.length; i += chunk) {
    const piece = buf.subarray(i, Math.min(i + chunk, buf.length));
    out.push(i === 0 ? { acsSnapshot: piece, ...meta } : { acsSnapshot: piece });
  }
  return out;
}

/** Chunk an ACS snapshot into ParticipantRepairService.ImportAcs messages (no party: a snapshot of many). */
export function repairImportMessages(buf, { synchronizerId, workflowIdPrefix = "offpr-snapshot", chunk = 1 << 20 }) {
  const meta = { synchronizerId, workflowIdPrefix, contractImportMode: "CONTRACT_IMPORT_MODE_VALIDATION" };
  if (buf.length === 0) return [{ acsSnapshot: Buffer.alloc(0), ...meta }];
  const out = [];
  for (let i = 0; i < buf.length; i += chunk) {
    const piece = buf.subarray(i, Math.min(i + chunk, buf.length));
    out.push(i === 0 ? { acsSnapshot: piece, ...meta } : { acsSnapshot: piece });
  }
  return out;
}

const FORMAT = { 1: "SIGNATURE_FORMAT_RAW", 2: "SIGNATURE_FORMAT_DER", 3: "SIGNATURE_FORMAT_CONCAT" };
const SPEC = { 1: "SIGNING_ALGORITHM_SPEC_ED25519", 2: "SIGNING_ALGORITHM_SPEC_EC_DSA_SHA_256", 3: "SIGNING_ALGORITHM_SPEC_EC_DSA_SHA_384" };
const KEY_SPEC_NAME = { 1: "SIGNING_KEY_SPEC_EC_CURVE25519", 2: "SIGNING_KEY_SPEC_EC_P256", 3: "SIGNING_KEY_SPEC_EC_P384", 4: "SIGNING_KEY_SPEC_EC_SECP256K1" };

/** A signed proposal file's bytes as the object AddTransactions takes. */
export function signedTxObject(bytes) {
  const s = decodeSignedTopologyTransaction(bytes);
  if (s.multiSigCount) throw new Error("multi-transaction signatures are not supported here");
  return {
    transaction: s.transaction,
    signatures: s.signatures.map((g) => {
      if (!FORMAT[g.format] || !SPEC[g.spec]) throw new Error(`unsupported signature format ${g.format}/${g.spec}`);
      const d = g.delegation ? decodeDelegation(g.delegation) : undefined;
      return {
        format: FORMAT[g.format], signature: g.signature, signedBy: g.signedBy, signingAlgorithmSpec: SPEC[g.spec],
        ...(d ? { signatureDelegation: { ...d, sessionKeySpec: KEY_SPEC_NAME[d.sessionKeySpec] ?? d.sessionKeySpec, format: FORMAT[d.format] ?? d.format, signingAlgorithmSpec: SPEC[d.signingAlgorithmSpec] ?? d.signingAlgorithmSpec } } : {}),
      };
    }),
    proposal: s.proposal,
  };
}

/** Party id -> a file-name-safe stem. */
export const fileStem = (party) => party.replace(/::/g, "__").replace(/[^A-Za-z0-9_.-]/g, "_");
