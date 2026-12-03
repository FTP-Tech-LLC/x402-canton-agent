// The party's current mapping from the topology read, as canonical TopologyTransaction bytes: the reading
// the owner's signer compares a proposal against.
import { encLenField, encVarintField, encStringField } from "./pb.mjs";
import { encodePartySigningKeys, KEY_FORMAT, KEY_USAGE, KEY_SPEC } from "./topology.mjs";

const PERMISSION = { PARTICIPANT_PERMISSION_SUBMISSION: 1, PARTICIPANT_PERMISSION_CONFIRMATION: 2, PARTICIPANT_PERMISSION_OBSERVATION: 3 };

/** SigningKeysWithThreshold from the topology read (gRPC object with enum
 *  names, or grpcurl JSON with base64 key bytes). */
function signingKeysFromJson(psk) {
  const num = (table, v, what) => {
    if (typeof v === "number") return v;
    if (v === undefined || v === null || v === "") return 0;
    if (!(v in table)) throw new Error(`unknown ${what} ${v}`);
    return table[v];
  };
  return encodePartySigningKeys({
    threshold: Number(psk.threshold ?? 0),
    keys: (psk.keys ?? []).map((k) => ({
      format: num(KEY_FORMAT, k.format, "key format"),
      publicKey: Buffer.isBuffer(k.publicKey) || k.publicKey instanceof Uint8Array ? Buffer.from(k.publicKey) : Buffer.from(String(k.publicKey ?? ""), "base64"),
      usage: (k.usage ?? []).map((u) => num(KEY_USAGE, u, "key usage")),
      keySpec: num(KEY_SPEC, k.keySpec, "key spec"),
    })),
  });
}

export function currentFromList(resp, party) {
  const hits = (resp?.results ?? []).filter((r) => (typeof r?.item === "object" ? r.item : r?.v30)?.party === party);
  if (hits.length !== 1) throw new Error(`expected exactly one current mapping for ${party}, got ${hits.length}`);
  const { context } = hits[0];
  const item = typeof hits[0].item === "object" ? hits[0].item : hits[0].v30;
  const perm = (p) => {
    const v = typeof p === "number" ? p : PERMISSION[p];
    if (!v) throw new Error(`unknown permission ${p}`);
    return v;
  };
  const hosts = (item.participants ?? []).map((h) =>
    Buffer.concat([
      encStringField(1, h.participantUid),
      encVarintField(2, perm(h.permission)),
      ...(h.onboarding ? [encLenField(3, Buffer.alloc(0))] : []),
    ])
  );
  const ptp = Buffer.concat([
    encStringField(1, item.party),
    ...(Number(item.threshold ?? 0) ? [encVarintField(2, Number(item.threshold))] : []),
    ...hosts.map((h) => encLenField(3, h)),
    // The real keys, so the signer can check a proposal keeps them unchanged.
    ...(item.partySigningKeys ? [encLenField(6, signingKeysFromJson(item.partySigningKeys))] : []),
  ]);
  const serial = Number(context?.serial);
  if (!Number.isInteger(serial) || serial < 1) throw new Error(`bad serial ${context?.serial}`);
  // Wrapped with its version, as a node holds it: the signer refuses a bare transaction.
  const tx = Buffer.concat([encVarintField(1, 1), encVarintField(2, serial), encLenField(3, encLenField(9, ptp))]);
  return Buffer.concat([encLenField(1, tx), encVarintField(2, 30)]);
}
