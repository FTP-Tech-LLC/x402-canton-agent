// A bare v30 TopologyTransaction carrying one PartyToParticipant, for the mock node's Authorize answer.
import { encLenField, encVarintField, encStringField } from "../lib/pb.mjs";

export function encodeTx({ serial, party, threshold, participants }) {
  const hosts = participants.map((h) =>
    encLenField(3, Buffer.concat([encStringField(1, h.uid), encVarintField(2, h.permission), ...(h.onboarding ? [encLenField(3, Buffer.alloc(0))] : [])]))
  );
  const ptp = Buffer.concat([encStringField(1, party), ...(threshold ? [encVarintField(2, threshold)] : []), ...hosts]);
  return Buffer.concat([encVarintField(1, 1), encVarintField(2, serial), encLenField(3, encLenField(9, ptp))]);
}
