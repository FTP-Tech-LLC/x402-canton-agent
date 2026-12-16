/**
 * claimAll with `skip` signs only the accept of the row the skip judged
 * (ruling OD30): the instruction's contract id, and its sender, amount and
 * deadline (to the microsecond), through the accept expectation.
 *
 * The skip is the service's guard against our own claim (and swap) taking an
 * offer the service must accept or let return: a payer's grant, fee or funding
 * offer, a second transfer for a delivered item, a deny-listed sender's offer
 * (design §4.6, §3.2 step 5, T12). It judges the pending ROW (cid, sender,
 * amount). The relay that lists the rows also prepares the accepts, so without
 * the pin it could prepare the accept of another pending instruction, or list
 * a row with another sender or amount than the instruction it names, and get
 * the kept-back offer accepted.
 *
 * Real MainNet accepts (an instruction paying a wallet 0.27 CC, a USDCx offer),
 * a fake relay over fetch.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { generateAgentKey } from "./keys.js";
import { KNOWN_DSO_BY_NETWORK, TRUSTED_DSO_PARTY_ENV } from "./trusted-dso.js";
import type { AgentWallet } from "./store.js";
import type { PendingResult } from "./relay-client.js";
import type { HashBindingOptions, PreparedAcceptExpectation } from "./verify-prepared.js";

const seenAccept = vi.fn();
vi.mock("./verify-prepared.js", async (orig) => {
  const real = await orig<Record<string, unknown>>();
  const check = real["assertPreparedAcceptMatches"] as (b64: string, e: PreparedAcceptExpectation) => void;
  return {
    ...real,
    assertPreparedAcceptMatches: (b64: string, e: PreparedAcceptExpectation) => {
      seenAccept(e);
      check(b64, e);
    },
  };
});

const { claimAll } = await import("./tx.js");
const { RelayClient } = await import("./relay-client.js");
const { decodePrepared, PreparedTransferMismatchError } = await import("./verify-prepared.js");

type Row = PendingResult["pending"][number];

const fixture = (name: string): string =>
  readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8").trim();
const RECOMPUTE = (b64: string): string =>
  createHash("sha256").update(Buffer.from(b64, "base64")).digest("base64");
const BOUND: HashBindingOptions = { recomputeHash: RECOMPUTE };
const acceptCid = (b64: string): string =>
  decodePrepared(b64).exercises.find((e) => e.choiceId === "TransferInstruction_Accept")!.contractId!;

/* ── Canton Coin: the faucet's instruction paying an agent 0.27 CC ── */
const RAW = fixture("mainnet-accept-eventlog-0.1.21.b64");
const META = JSON.parse(fixture("mainnet-0.1.21.json")) as { accept: { party: string; sender: string } };
/** The wallet the instruction pays. */
const PARTY = META.accept.party;
/** The instruction's signed sender: in these cases, a payer the service registered. */
const PAYER = META.accept.sender;
const decoded = decodePrepared(RAW);
const NOW = Math.floor(Number(decoded.minLedgerEffectiveTime ?? decoded.preparationTime ?? 0n) / 1000) + 1000;
/** The cid of the instruction the capture accepts: the one the skip keeps back. */
const KEPT = acceptCid(RAW);
const AMOUNT = "0.2700000000";
/** The instruction's signed deadline, 1785667547824000 µs, as /pending lists it. */
const E_ISO = "2026-08-02T10:45:47.824Z";
const STRANGER = "stranger::1220" + "d".repeat(64);
/** A row the relay lists that the skip lets through. */
const OTHER = "00" + "fa".repeat(33);
const CC = { admin: KNOWN_DSO_BY_NETWORK["canton:mainnet"]!, id: "Amulet" };
const honest: Row = { cid: KEPT, amount: AMOUNT, sender: PAYER, instrumentId: CC, executeBefore: E_ISO };

/* ── registry: a real USDCx offer paying another agent 0.01 USDCx ── */
const USDCX_RAW = fixture("mainnet-usdcx-registry-accept.b64");
const USDCX_PARTY = "agent::12207b62889735d6f02727e1cf0d889aca5ea05b8b05d6786ee5f60eb537c7eaa143";
const USDCX_SENDER = "usdcx-merchant::1220c065ad977ae4e480b6ea5bcd96d6d73025a91ad27fa60d1385010ca01cdd39f9";
const USDCX = {
  admin: "decentralized-usdc-interchain-rep::12208115f1e168dd7e792320be9c4ca720c751a02a3053c7606e1c1cd3dad9bf60ef",
  id: "USDCx",
};
const USDCX_NOW = Date.parse("2026-08-23T13:03:00Z");
const usdcxRow: Row = {
  cid: acceptCid(USDCX_RAW),
  amount: "0.0100000000",
  sender: USDCX_SENDER,
  instrumentId: USDCX,
  executeBefore: "2026-08-23T13:06:39.281843Z",
};

const CTX = { values: { "amulet-rules": { tag: "AV_ContractId", value: "00rules" } } };
const DISCLOSED = [{ contractId: "00rules", templateId: "#splice-amulet:Splice.AmuletRules:AmuletRules" }];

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

const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status });

/** A relay that lists `rows` for `party` and answers every prepare with
 *  `prepared`, whatever contract the wallet asked to accept. */
function stubRelay(rows: Row[], party = PARTY, prepared = RAW) {
  const resolved: string[] = [];
  const asked: string[] = [];
  let executed = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: { method?: string; body?: string } = {}) => {
      if (/\/pending\?registry=1$/.test(url)) return json({ party, pending: rows });
      if (url.endsWith("/v1/wallet/resolve/accept")) {
        resolved.push((JSON.parse(init.body ?? "{}") as { instructionCid: string }).instructionCid);
        return json({ choiceContextData: CTX, disclosedContracts: DISCLOSED });
      }
      if (url.endsWith("/v1/wallet/submit/prepare")) {
        const b = JSON.parse(init.body ?? "{}") as { commands: Array<{ ExerciseCommand: { contractId: string } }> };
        asked.push(b.commands[0]!.ExerciseCommand.contractId);
        return json({ preparedTransaction: prepared, hash: RECOMPUTE(prepared) });
      }
      if (url.endsWith("/v1/wallet/submit/execute")) {
        executed += 1;
        return json({ updateId: `u-${executed}` });
      }
      return new Response("not found", { status: 404 });
    })
  );
  return { resolved, asked, executed: () => executed };
}

const relay = () => new RelayClient({ relayUrl: "http://relay" });

/** Run claimAll with `skip`; return what it returned or threw, and the skip's answers. */
async function claimWithSkip(
  rows: Row[],
  keep: (p: Row) => boolean,
  o: { party?: string; network?: string; prepared?: string } = {}
) {
  const r = stubRelay(rows, o.party ?? PARTY, o.prepared ?? RAW);
  const answers: Array<{ cid: string; kept: boolean }> = [];
  const out = await claimAll(relay(), walletFor(o.party ?? PARTY, o.network), {
    hashBinding: BOUND,
    skip: async (p) => {
      const kept = keep(p);
      answers.push({ cid: p.cid, kept });
      return kept;
    },
  }).catch((e: unknown) => e);
  return { ...r, answers, out };
}

/** The refusal claimAll threw: a verify refusal stops the whole claim. */
function refusal(out: unknown): string {
  expect(out).toBeInstanceOf(PreparedTransferMismatchError);
  return (out as Error).message;
}

const lastAccept = (): PreparedAcceptExpectation => seenAccept.mock.calls.at(-1)![0] as PreparedAcceptExpectation;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  delete process.env[TRUSTED_DSO_PARTY_ENV];
  seenAccept.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env[TRUSTED_DSO_PARTY_ENV];
});

describe("claimAll with skip: the signed accept is the row the skip let through", () => {
  it("signs the accept of the row it let through, held to that row's cid, sender, amount and deadline", async () => {
    const r = await claimWithSkip([honest], () => false);
    expect(r.out).toMatchObject({ claimed: 1, updateIds: ["u-1"], failed: [], skippedByCaller: 0 });
    expect(r.executed()).toBe(1);
    expect(lastAccept()).toMatchObject({
      selfParty: PARTY,
      dsoParty: CC.admin,
      instructionCid: KEPT,
      expectTransfer: { sender: PAYER, amount: AMOUNT, executeBeforeUs: 1785667547824000n },
    });
  });

  it("the accept of an instruction the skip kept back, prepared for another row, is not signed", async () => {
    // The service keeps back every offer from a registered payer (C1-04).
    const r = await claimWithSkip(
      [
        { cid: OTHER, amount: "1.0000000000", sender: STRANGER, instrumentId: CC, executeBefore: E_ISO },
        honest,
      ],
      (p) => p.sender === PAYER
    );
    expect(r.answers).toEqual([{ cid: OTHER, kept: false }]);
    // claimAll asked the relay for the accept of OTHER only ...
    expect(r.asked).toEqual([OTHER]);
    // ... and refuses the accept of KEPT it got back: that offer is the service's.
    expect(refusal(r.out)).toMatch(/accept targets .*not the instruction/);
    expect(r.executed()).toBe(0);
  });

  it("a row naming the instruction with another sender than the one it signed is not accepted", async () => {
    // The relay lists KEPT as a stranger's offer; the instruction is the payer's.
    const r = await claimWithSkip([{ ...honest, sender: STRANGER }], (p) => p.sender === PAYER);
    expect(r.answers).toEqual([{ cid: KEPT, kept: false }]);
    expect(r.asked).toEqual([KEPT]);
    // Pinning the cid alone would not catch this: the row's sender must be the signed one.
    expect(refusal(r.out)).toMatch(/not the one expected: sender/);
    expect(r.executed()).toBe(0);
  });

  it("a row naming the instruction with another amount than the one it signed is not accepted", async () => {
    // The service keeps back any offer of exactly an open item's amount,
    // whatever the sender (C1-04). The relay lists KEPT for 0.28; the
    // instruction pays 0.27.
    const r = await claimWithSkip([{ ...honest, amount: "0.2800000000" }], (p) => p.amount === AMOUNT);
    expect(r.answers).toEqual([{ cid: KEPT, kept: false }]);
    expect(refusal(r.out)).toMatch(/not the one expected: amount/);
    expect(r.executed()).toBe(0);
  });

  it("a row whose deadline is a microsecond off the signed one is not accepted", async () => {
    for (const executeBefore of ["2026-08-02T10:45:47.824001Z", "2026-08-02T10:45:47.823999Z"]) {
      const r = await claimWithSkip([{ ...honest, executeBefore }], () => false);
      expect(refusal(r.out)).toMatch(/not the one expected: executeBefore/);
      expect(r.executed()).toBe(0);
      vi.unstubAllGlobals();
    }
  });

  it("reads the row's deadline to the microsecond, with or without the fraction", async () => {
    const r = await claimWithSkip([{ ...honest, executeBefore: "2026-08-02T10:45:47.824000Z" }], () => false);
    expect(r.out).toMatchObject({ claimed: 1 });
    // A whole second is read as .000000: here it is not the signed deadline.
    const whole = await claimWithSkip([{ ...honest, executeBefore: "2026-08-02T10:45:47Z" }], () => false);
    expect(refusal(whole.out)).toMatch(/executeBefore 1785667547824000 µs \(expected 1785667547000000 µs\)/);
  });
});

describe("claimAll with skip: a row it cannot hold the accept to is not accepted", () => {
  const CANNOT = /^not accepted: the pending row does not name the sender, amount and executeBefore/;
  const unpinnable: Array<[string, Row]> = [
    ["no sender", { cid: KEPT, amount: AMOUNT, instrumentId: CC, executeBefore: E_ISO }],
    ["an empty sender", { ...honest, sender: "" }],
    ["an empty amount", { ...honest, amount: "" }],
    ["no executeBefore", { cid: KEPT, amount: AMOUNT, sender: PAYER, instrumentId: CC }],
    ["an offset instead of Z", { ...honest, executeBefore: "2026-08-02T10:45:47.824+00:00" }],
    ["seven fraction digits", { ...honest, executeBefore: "2026-08-02T10:45:47.8240000Z" }],
    // Later than now, so the expiry check (Date.parse, which rolls September 31
    // over to October 1 and reads a bare date as midnight) lets them through.
    ["a date that does not exist", { ...honest, executeBefore: "2026-09-31T10:45:47.824Z" }],
    ["a date without a time", { ...honest, executeBefore: "2026-08-03" }],
  ];
  for (const [what, row] of unpinnable) {
    it(`${what}: listed in failed, nothing resolved or prepared`, async () => {
      const r = await claimWithSkip([row], () => false);
      expect(r.out).toStrictEqual({
        claimed: 0,
        updateIds: [],
        skippedExpired: 0,
        failed: [{ cid: KEPT, error: expect.stringMatching(CANNOT) as unknown as string }],
        skippedUntrusted: [],
        skippedByCaller: 0,
      });
      expect(r.resolved).toEqual([]);
      expect(r.asked).toEqual([]);
    });
  }

  it("each Canton Coin row on a network with no trusted DSO is listed in failed, nothing prepared", async () => {
    const r = await claimWithSkip([{ ...honest, instrumentId: undefined }, honest], () => false, {
      network: "canton:devnet",
    });
    expect(r.out).toMatchObject({
      claimed: 0,
      failed: [
        { cid: KEPT, error: expect.stringMatching(/^not accepted: no trusted DSO for this network/) },
        { cid: KEPT, error: expect.stringMatching(/^not accepted: no trusted DSO for this network/) },
      ],
    });
    expect(r.resolved).toEqual([]);
    expect(r.asked).toEqual([]);
  });

  it("with the network's DSO set in the environment, the same row is claimed", async () => {
    process.env[TRUSTED_DSO_PARTY_ENV] = CC.admin;
    const r = await claimWithSkip([honest], () => false, { network: "canton:devnet" });
    expect(r.out).toMatchObject({ claimed: 1, failed: [] });
    expect(lastAccept()).toMatchObject({ dsoParty: CC.admin, instructionCid: KEPT });
  });
});

describe("claimAll with skip: a registry offer is held to its row too", () => {
  beforeEach(() => vi.setSystemTime(USDCX_NOW));
  const usdcx = { party: USDCX_PARTY, prepared: USDCX_RAW };

  it("signs the real USDCx accept for the row that names it", async () => {
    const r = await claimWithSkip([usdcxRow], () => false, usdcx);
    expect(r.out).toMatchObject({ claimed: 1, failed: [] });
    expect(lastAccept()).toMatchObject({
      instrumentAdmin: USDCX.admin,
      instructionCid: usdcxRow.cid,
      expectTransfer: { sender: USDCX_SENDER, amount: "0.0100000000", executeBeforeUs: 1787490399281843n },
    });
  });

  it("refuses it for a row that names another sender, amount or deadline", async () => {
    for (const [row, what] of [
      [{ ...usdcxRow, sender: STRANGER }, /sender/],
      [{ ...usdcxRow, amount: "0.0200000000" }, /amount/],
      [{ ...usdcxRow, executeBefore: "2026-08-23T13:06:39.281Z" }, /executeBefore/],
    ] as const) {
      const r = await claimWithSkip([row], () => false, usdcx);
      expect(refusal(r.out)).toMatch(/^registry accept: the instruction is not the one expected/);
      expect(refusal(r.out)).toMatch(what);
      expect(r.executed()).toBe(0);
      vi.unstubAllGlobals();
    }
  });
});

describe("claimAll without skip: today's checks", () => {
  it("the accept expectation names no instruction or transfer, and an unpinnable row is claimed", async () => {
    const r = stubRelay([{ cid: KEPT, amount: AMOUNT }]);
    const out = await claimAll(relay(), walletFor(PARTY), { hashBinding: BOUND });
    expect(out).toMatchObject({ claimed: 1, failed: [] });
    expect(r.executed()).toBe(1);
    const e = lastAccept();
    expect("instructionCid" in e).toBe(false);
    expect("expectTransfer" in e).toBe(false);
  });

  it("a relay that prepares another row's accept still gets it signed, as today", async () => {
    // Without skip nothing kept a row back, so nothing pins the accept to one.
    const r = stubRelay([{ cid: OTHER, amount: "1.0000000000", sender: STRANGER, instrumentId: CC, executeBefore: E_ISO }]);
    const out = await claimAll(relay(), walletFor(PARTY), { hashBinding: BOUND });
    expect(out).toMatchObject({ claimed: 1 });
    expect(r.asked).toEqual([OTHER]);
  });
});
