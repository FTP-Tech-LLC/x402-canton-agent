/**
 * acceptTransferInstruction (design §9.5, C1-11): accept one named Canton Coin
 * instruction, held before signing to the sender, amount and deadline the
 * caller expects, the receiver (this wallet) and the network's DSO. Against the
 * real MainNet accept (the faucet paying an agent 0.27 CC), served by a fake
 * relay over fetch, with the instruction's signed transfer edited the way a
 * relay could edit the bytes it prepares.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { acceptTransferInstruction, InstructionNotPendingError } from "./tx.js";
import { RelayClient, RelayHttpError, isOutcomeUnknownError } from "./relay-client.js";
import { decodePrepared, PreparedTransferMismatchError, type HashBindingOptions } from "./verify-prepared.js";
import { generateAgentKey } from "./keys.js";
import { KNOWN_DSO_BY_NETWORK, TRUSTED_DSO_PARTY_ENV } from "./trusted-dso.js";
import type { AgentWallet } from "./store.js";

const fixture = (name: string): string =>
  readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8").trim();
const RAW = fixture("mainnet-accept-eventlog-0.1.21.b64");
const META = JSON.parse(fixture("mainnet-0.1.21.json")) as {
  accept: { party: string; sender: string; amount: string };
};
const PARTY = META.accept.party;
const SENDER = META.accept.sender;
const decoded = decodePrepared(RAW);
const NOW = Math.floor(Number(decoded.minLedgerEffectiveTime ?? decoded.preparationTime ?? 0n) / 1000) + 1000;
const ROOT_CID = decoded.exercises.find((e) => e.choiceId === "TransferInstruction_Accept")!.contractId!;
/** The instruction's signed executeBefore, 2026-08-02T10:45:47.824Z. */
const E = 1785667547824000n;
const EXPECT = { sender: SENDER, amount: "0.2700000000", executeBeforeUs: E };

const RECOMPUTE = (b64: string): string =>
  createHash("sha256").update(Buffer.from(b64, "base64")).digest("base64");
const BOUND: HashBindingOptions = { recomputeHash: RECOMPUTE };
const TI_IFACE =
  "#splice-api-token-transfer-instruction-v1:Splice.Api.Token.TransferInstructionV1:TransferInstruction";
const CTX = { values: { "amulet-rules": { tag: "AV_ContractId", value: "00rules" } } };
const DISCLOSED = [{ contractId: "00rules", templateId: "#splice-amulet:Splice.AmuletRules:AmuletRules" }];

/* ── a protobuf editor that keeps field order ── */
interface Field {
  field: number;
  wire: number;
  v?: bigint;
  bytes?: Buffer;
}
function readVarint(buf: Buffer, i: number): [bigint, number] {
  let x = 0n;
  let shift = 0n;
  let b: number;
  do {
    b = buf[i++]!;
    x |= BigInt(b & 0x7f) << shift;
    shift += 7n;
  } while (b & 0x80);
  return [x, i];
}
function parse(buf: Buffer): Field[] {
  const out: Field[] = [];
  let i = 0;
  while (i < buf.length) {
    let key: bigint;
    [key, i] = readVarint(buf, i);
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (wire === 0) {
      let v: bigint;
      [v, i] = readVarint(buf, i);
      out.push({ field, wire, v });
    } else if (wire === 1 || wire === 5) {
      const n = wire === 1 ? 8 : 4;
      out.push({ field, wire, bytes: buf.subarray(i, i + n) });
      i += n;
    } else if (wire === 2) {
      let n: bigint;
      [n, i] = readVarint(buf, i);
      out.push({ field, wire, bytes: buf.subarray(i, i + Number(n)) });
      i += Number(n);
    } else throw new Error(`wire ${wire}`);
  }
  return out;
}
function varint(x: bigint): Buffer {
  const b: number[] = [];
  do {
    let c = Number(x & 0x7fn);
    x >>= 7n;
    if (x) c |= 0x80;
    b.push(c);
  } while (x);
  return Buffer.from(b);
}
function encode(fields: Field[]): Buffer {
  return Buffer.concat(
    fields.map((f) => {
      const key = varint((BigInt(f.field) << 3n) | BigInt(f.wire));
      if (f.wire === 0) return Buffer.concat([key, varint(f.v!)]);
      if (f.wire === 1 || f.wire === 5) return Buffer.concat([key, f.bytes!]);
      return Buffer.concat([key, varint(BigInt(f.bytes!.length)), f.bytes!]);
    })
  );
}
const len = (field: number, bytes: Buffer): Field => ({ field, wire: 2, bytes });
const str = (field: number, s: string): Field => len(field, Buffer.from(s, "utf8"));
const utf8 = (f: Field | undefined): string => Buffer.from(f?.bytes ?? []).toString("utf8");
const vParty = (p: string): Buffer => encode([str(7, p)]);
const vNumeric = (n: string): Buffer => encode([str(6, n)]);
function vTimestamp(us: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(us);
  return encode([{ field: 5, wire: 1, bytes: b }]);
}
function editRecord(value: Buffer, edit: (entries: Field[]) => Field[]): Buffer {
  const v = parse(value);
  const rI = v.findIndex((x) => x.field === 14);
  const rec = parse(v[rI]!.bytes!);
  v[rI] = len(14, encode([...rec.filter((x) => x.field !== 2), ...edit(rec.filter((x) => x.field === 2))]));
  return encode(v);
}
function editEntryValue(entry: Field, edit: (value: Buffer) => Buffer): Field {
  const rf = parse(entry.bytes!);
  const vI = rf.findIndex((x) => x.field === 2);
  rf[vI] = len(2, edit(rf[vI]!.bytes!));
  return len(2, encode(rf));
}
const at = (pos: number, edit: (value: Buffer) => Buffer) => (entries: Field[]) =>
  entries.map((e, i) => (i === pos ? editEntryValue(e, edit) : e));

/** The accepted instruction as the participant authenticates it (its
 *  Metadata.input_contracts entry), with the `transfer` it signed edited. */
function editInstructionTransfer(b64: string, edit: (entries: Field[]) => Field[]): string {
  const top = parse(Buffer.from(b64, "base64"));
  const mdI = top.findIndex((f) => f.field === 2);
  const md = parse(top[mdI]!.bytes!).map((f) => {
    if (f.field !== 7) return f;
    const ic = parse(f.bytes!);
    const cI = ic.findIndex((x) => x.field === 1);
    const c = parse(ic[cI]!.bytes!);
    if (utf8(c.find((x) => x.field === 2)) !== ROOT_CID) return f;
    const aI = c.findIndex((x) => x.field === 5);
    c[aI] = len(5, editRecord(c[aI]!.bytes!, at(1, (transfer) => editRecord(transfer, edit))));
    ic[cI] = len(1, encode(c));
    return len(7, encode(ic));
  });
  top[mdI] = len(2, encode(md));
  return encode(top).toString("base64");
}
const SENDER_POS = 0;
const AMOUNT_POS = 2;
const EXECUTE_BEFORE_POS = 5;

function walletFor(party: string, network = "canton:mainnet"): AgentWallet {
  const k = generateAgentKey();
  return {
    network,
    relayUrl: "http://relay",
    party,
    publicKeySpkiB64: k.publicKeySpkiB64,
    privateKeyPkcs8Pem: k.privateKeyPkcs8Pem,
    publicKeyFingerprint: "fp",
    createdAt: "t",
  };
}

interface Seen {
  method: string;
  url: string;
  body: string | undefined;
}
interface Script {
  /** The pending rows (default: the instruction and another one). */
  pendingCids?: string[];
  pendingResponse?: () => Response;
  prepared?: string;
  prepareResponse?: () => Response;
  executeResponse?: (body: { submissionId: string }) => Response;
}
const json = (v: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(v), { status, headers });

function stubRelay(s: Script = {}) {
  const seen: Seen[] = [];
  const fetchMock = vi.fn(async (url: string, init: { method?: string; body?: string } = {}) => {
    seen.push({ method: init.method ?? "GET", url, body: init.body });
    if (/\/pending\?registry=1$/.test(url)) {
      if (s.pendingResponse) return s.pendingResponse();
      const cids = s.pendingCids ?? ["00other", ROOT_CID];
      return json({
        party: PARTY,
        pending: cids.map((cid) => ({
          cid,
          amount: "0.2700000000",
          sender: SENDER,
          instrumentId: { admin: KNOWN_DSO_BY_NETWORK["canton:mainnet"], id: "Amulet" },
        })),
      });
    }
    if (url.endsWith("/v1/wallet/resolve/accept")) {
      return json({ choiceContextData: CTX, disclosedContracts: DISCLOSED });
    }
    if (url.endsWith("/v1/wallet/submit/prepare")) {
      if (s.prepareResponse) return s.prepareResponse();
      const bytes = s.prepared ?? RAW;
      return json({ preparedTransaction: bytes, hash: RECOMPUTE(bytes) });
    }
    if (url.endsWith("/v1/wallet/submit/execute")) {
      const body = JSON.parse(init.body ?? "{}") as { submissionId: string };
      return s.executeResponse ? s.executeResponse(body) : json({ updateId: "u-accept" });
    }
    return new Response("not found", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  const routes = () => seen.map((r) => `${r.method} ${r.url.replace("http://relay", "")}`);
  const executed = () => seen.filter((r) => r.url.endsWith("/submit/execute")).length;
  return { seen, fetchMock, routes, executed };
}

const relay = () => new RelayClient({ relayUrl: "http://relay" });
const accept = (
  cid = ROOT_CID,
  expectTransfer: { sender: string; amount: string; executeBeforeUs: bigint } = EXPECT,
  w: AgentWallet = walletFor(PARTY)
) => acceptTransferInstruction(relay(), w, cid, { expect: expectTransfer, hashBinding: BOUND });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  delete process.env[TRUSTED_DSO_PARTY_ENV];
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env[TRUSTED_DSO_PARTY_ENV];
});

const PENDING_ROUTE = `GET /v1/wallet/${encodeURIComponent(PARTY)}/pending?registry=1`;

describe("acceptTransferInstruction: the named instruction", () => {
  it("is accepted: pending read, resolve on it, prepare of its accept, execute", async () => {
    const r = stubRelay();
    await expect(accept()).resolves.toEqual({ updateId: "u-accept" });
    expect(r.routes()).toEqual([
      PENDING_ROUTE,
      "POST /v1/wallet/resolve/accept",
      "POST /v1/wallet/submit/prepare",
      "POST /v1/wallet/submit/execute",
    ]);
    expect(JSON.parse(r.seen[1]!.body!)).toStrictEqual({ instructionCid: ROOT_CID });
    expect(JSON.parse(r.seen[2]!.body!)).toStrictEqual({
      userId: "agent",
      commandId: `agent-${NOW}-i`,
      actAs: [PARTY],
      commands: [
        {
          ExerciseCommand: {
            templateId: TI_IFACE,
            contractId: ROOT_CID,
            choice: "TransferInstruction_Accept",
            choiceArgument: { extraArgs: { context: CTX, meta: { values: {} } } },
          },
        },
      ],
      disclosedContracts: DISCLOSED,
      packageIdSelectionPreference: [],
      verboseHashing: false,
    });
    expect(JSON.parse(r.seen[3]!.body!).submissionId).toBe(`agent-exec-${NOW}-i`);
  });

  it("compares the amount by value", async () => {
    stubRelay();
    await expect(accept(ROOT_CID, { ...EXPECT, amount: "0.27" })).resolves.toEqual({ updateId: "u-accept" });
  });

  it("a cid absent from the pending list throws InstructionNotPendingError, with no resolve and no prepare", async () => {
    const r = stubRelay({ pendingCids: ["00other"] });
    const err = await accept().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InstructionNotPendingError);
    expect((err as InstructionNotPendingError).cid).toBe(ROOT_CID);
    expect(r.routes()).toEqual([PENDING_ROUTE]);
  });

  it("an empty pending list is the same answer", async () => {
    const r = stubRelay({ pendingCids: [] });
    await expect(accept()).rejects.toBeInstanceOf(InstructionNotPendingError);
    expect(r.routes()).toEqual([PENDING_ROUTE]);
  });

  it("a failed pending read propagates as itself, with nothing after it", async () => {
    const r = stubRelay({ pendingResponse: () => json({ error: "participant unavailable" }, 502) });
    const err = await accept().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RelayHttpError);
    expect(err).not.toBeInstanceOf(InstructionNotPendingError);
    expect((err as RelayHttpError).status).toBe(502);
    expect(r.routes()).toEqual([PENDING_ROUTE]);
  });

  it("without a trusted DSO for the network it throws before any call", async () => {
    const r = stubRelay();
    await expect(accept(ROOT_CID, EXPECT, walletFor(PARTY, "canton:devnet"))).rejects.toThrow(/no trusted DSO/);
    expect(r.fetchMock).not.toHaveBeenCalled();
  });

  it("a deadline that is not a bigint is refused before any call", async () => {
    const r = stubRelay();
    for (const bad of [Number(E), undefined, String(E)]) {
      await expect(
        accept(ROOT_CID, { ...EXPECT, executeBeforeUs: bad as unknown as bigint })
      ).rejects.toThrow(/executeBeforeUs/);
    }
    expect(r.fetchMock).not.toHaveBeenCalled();
  });
});

describe("acceptTransferInstruction refuses, before signing, an accept that is not the expected one", () => {
  const refused = async (run: () => Promise<unknown>, r: { executed: () => number }, why: RegExp) => {
    const err = await run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PreparedTransferMismatchError);
    expect((err as Error).message).toMatch(why);
    expect(r.executed()).toBe(0);
  };

  it("an instruction from another sender", async () => {
    const other = "FTP-validator-2::1220" + "c".repeat(64);
    let r = stubRelay({ prepared: editInstructionTransfer(RAW, at(SENDER_POS, () => vParty(other))) });
    await refused(() => accept(), r, /sender/);
    r = stubRelay();
    await refused(() => accept(ROOT_CID, { ...EXPECT, sender: other }), r, /sender/);
  });

  it("an instruction for another amount", async () => {
    let r = stubRelay({ prepared: editInstructionTransfer(RAW, at(AMOUNT_POS, () => vNumeric("0.2800000000"))) });
    await refused(() => accept(), r, /amount/);
    r = stubRelay();
    await refused(() => accept(ROOT_CID, { ...EXPECT, amount: "0.2699999999" }), r, /amount/);
  });

  it("a deadline 1 µs earlier or later, in the signed bytes or in the expectation", async () => {
    for (const delta of [-1n, 1n]) {
      let r = stubRelay({
        prepared: editInstructionTransfer(RAW, at(EXECUTE_BEFORE_POS, () => vTimestamp(E + delta))),
      });
      await refused(() => accept(), r, /executeBefore/);
      r = stubRelay();
      await refused(() => accept(ROOT_CID, { ...EXPECT, executeBeforeUs: E + delta }), r, /executeBefore/);
    }
  });

  it("an instruction that pays another party", async () => {
    const r = stubRelay();
    const other = "agent::1220" + "e".repeat(64);
    const err = await accept(ROOT_CID, EXPECT, walletFor(other)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PreparedTransferMismatchError);
    expect(r.executed()).toBe(0);
  });

  it("the accept of another instruction than the one named", async () => {
    const r = stubRelay({ pendingCids: ["00named", ROOT_CID] });
    await refused(() => accept("00named"), r, /not the instruction/);
  });
});

describe("acceptTransferInstruction: relay failures", () => {
  it("a 503 on execute keeps the submission id we sent on the thrown RelayHttpError", async () => {
    let sent = "";
    stubRelay({
      executeResponse: (b) => {
        sent = b.submissionId;
        return json(
          { error: "submission_outcome_unknown", where: "submit/execute", submissionId: b.submissionId },
          503,
          { "retry-after": "3" }
        );
      },
    });
    const err = await accept().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RelayHttpError);
    expect((err as RelayHttpError).status).toBe(503);
    expect(sent).toBe(`agent-exec-${NOW}-i`);
    expect(((err as RelayHttpError).body as { submissionId?: string }).submissionId).toBe(sent);
    expect(isOutcomeUnknownError(err)).toBe(true);
  });

  it("a 429 on prepare is a RelayHttpError 429, with no execute", async () => {
    const r = stubRelay({ prepareResponse: () => json({ error: "busy" }, 429, { "retry-after": "5" }) });
    const err = await accept().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RelayHttpError);
    expect((err as RelayHttpError).status).toBe(429);
    expect((err as RelayHttpError).retryAfterSeconds).toBe(5);
    expect(isOutcomeUnknownError(err)).toBe(false);
    expect(r.executed()).toBe(0);
  });
});
