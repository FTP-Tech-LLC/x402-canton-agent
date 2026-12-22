/**
 * claimAll's per-row `skip` and executeSwap's `claimSkip` (design §9.5, C1-02):
 * the caller is asked about each pending row when claimAll reaches it, and a
 * row it keeps is never resolved or prepared. A row it lets through is claimed
 * held to that row (ruling OD30, see claim-skip-binding.test.ts), so with
 * `skip` each row here names the sender, amount and deadline of a real MainNet
 * accept, and the relay prepares that accept on the row's own cid. Without
 * `skip`, today's calls.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as txMod from "./tx.js";
import * as withdrawMod from "./withdraw.js";
import { executeSwap, type SwapTicket } from "./swap.js";
import { RelayClient, type PendingResult } from "./relay-client.js";
import { generateAgentKey } from "./keys.js";
import { buildPreparedAccept } from "./_prepared-fixture.js";
import { KNOWN_DSO_BY_NETWORK, TRUSTED_DSO_PARTY_ENV } from "./trusted-dso.js";
import type { AgentWallet } from "./store.js";
import { decodePrepared, type HashBindingOptions } from "./verify-prepared.js";

type Row = PendingResult["pending"][number];

const RECOMPUTE = (b64: string): string =>
  createHash("sha256").update(Buffer.from(b64, "base64")).digest("base64");
const BOUND: HashBindingOptions = { recomputeHash: RECOMPUTE };

function walletOf(network: string, party: string): AgentWallet {
  const k = generateAgentKey();
  return {
    network,
    relayUrl: "http://relay",
    party,
    publicKeySpkiB64: k.publicKeySpkiB64,
    privateKeyPkcs8Pem: k.privateKeyPkcs8Pem,
    publicKeyFingerprint: "agentfp",
    createdAt: "t",
  };
}

const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status });

/** A relay over fetch with `rows` pending for `party`, answering each prepare
 *  with `accept(cid)`. It logs every request into `routes`, the instruction of
 *  each resolve into `resolved` and each prepare into `log`, by `name(cid)`. */
function stubRelay(o: {
  party: string;
  rows: Row[];
  accept: (cid: string) => string;
  name?: (cid: string) => string;
  log?: string[];
  onExecute?: (n: number) => void;
}) {
  const name = o.name ?? ((cid: string) => cid);
  const routes: string[] = [];
  const resolved: string[] = [];
  let executes = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: { method?: string; body?: string } = {}) => {
      const path = url.replace("http://relay", "");
      routes.push(`${init.method ?? "GET"} ${path}`);
      if (path.endsWith("/pending?registry=1")) return json({ party: o.party, pending: o.rows });
      if (path === "/v1/wallet/resolve/accept") {
        resolved.push(name((JSON.parse(init.body ?? "{}") as { instructionCid: string }).instructionCid));
        return json({ choiceContextData: { values: {} }, disclosedContracts: [] });
      }
      if (path === "/v1/wallet/submit/prepare") {
        const b = JSON.parse(init.body ?? "{}") as { commands: Array<{ ExerciseCommand: { contractId: string } }> };
        const cid = b.commands[0]!.ExerciseCommand.contractId;
        o.log?.push(`prepare:${name(cid)}`);
        const bytes = o.accept(cid);
        return json({ preparedTransaction: bytes, hash: RECOMPUTE(bytes) });
      }
      if (path === "/v1/wallet/submit/execute") {
        executes += 1;
        o.onExecute?.(executes);
        return json({ updateId: `u${executes}` });
      }
      return new Response("not found", { status: 404 });
    })
  );
  return { routes, resolved };
}

const relay = () => new RelayClient({ relayUrl: "http://relay" });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env[TRUSTED_DSO_PARTY_ENV];
});

/* ── with skip: the real MainNet accept of an instruction paying this wallet 0.27 CC ── */
const fixture = (name: string): string =>
  readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8").trim();
const RAW = fixture("mainnet-accept-eventlog-0.1.21.b64");
const META = JSON.parse(fixture("mainnet-0.1.21.json")) as { accept: { party: string; sender: string; amount: string } };
const decoded = decodePrepared(RAW);
/** The instruction the capture accepts. */
const CAPTURED = decoded.exercises.find((e) => e.choiceId === "TransferInstruction_Accept")!.contractId!;
const SKIP_NOW = Math.floor(Number(decoded.minLedgerEffectiveTime ?? decoded.preparationTime ?? 0n) / 1000) + 1000;
/** The instruction's signed deadline, as /pending lists it. */
const E_ISO = "2026-08-02T10:45:47.824Z";
const AMULET = { admin: KNOWN_DSO_BY_NETWORK["canton:mainnet"]!, id: "Amulet" };

/** Rows are named by label: each gets a cid as long as the captured one, ending in the label's hex. */
const LABELS = new Map<string, string>();
function cidOf(label: string): string {
  const hex = Buffer.from(label, "utf8").toString("hex");
  const cid = CAPTURED.slice(0, CAPTURED.length - hex.length) + hex;
  LABELS.set(cid, label);
  return cid;
}
const labelOf = (cid: string): string => LABELS.get(cid) ?? cid;

/** The captured accept, run on `cid` (written twice: the exercise and its input contract). */
function acceptOn(cid: string): string {
  const bytes = Buffer.from(RAW, "base64");
  const from = Buffer.from(CAPTURED, "utf8");
  let n = 0;
  for (let i = bytes.indexOf(from); i !== -1; i = bytes.indexOf(from, i + from.length)) {
    Buffer.from(cid, "utf8").copy(bytes, i);
    n += 1;
  }
  if (n !== 2 || cid.length !== CAPTURED.length) throw new Error(`the capture cannot be moved to ${cid}`);
  return bytes.toString("base64");
}

/** A pending row as the relay lists it: the capture's sender, amount and deadline. */
const row = (label: string, extra: Partial<Row> = {}): Row => ({
  cid: cidOf(label),
  amount: META.accept.amount,
  sender: META.accept.sender,
  instrumentId: AMULET,
  executeBefore: E_ISO,
  ...extra,
});

const skipRelay = (rows: Row[], log?: string[], onExecute?: (n: number) => void) =>
  stubRelay({
    party: META.accept.party,
    rows,
    accept: acceptOn,
    name: labelOf,
    ...(log !== undefined ? { log } : {}),
    ...(onExecute !== undefined ? { onExecute } : {}),
  });
const skipWallet = () => walletOf("canton:mainnet", META.accept.party);

describe("claimAll with skip", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(SKIP_NOW);
    delete process.env[TRUSTED_DSO_PARTY_ENV];
  });

  it("asks about each row when it reaches it, after the rows before it were claimed", async () => {
    const log: string[] = [];
    skipRelay([row("a"), row("b"), row("c")], log);
    const seen: Row[] = [];
    const r = await txMod.claimAll(relay(), skipWallet(), {
      hashBinding: BOUND,
      skip: async (p) => {
        log.push(`skip:${labelOf(p.cid)}`);
        seen.push(p);
        return false;
      },
    });
    expect(log).toEqual(["skip:a", "prepare:a", "skip:b", "prepare:b", "skip:c", "prepare:c"]);
    expect(seen).toEqual([row("a"), row("b"), row("c")]);
    expect(r).toMatchObject({ claimed: 3, skippedByCaller: 0, failed: [] });
  });

  it("skips a row that became the service's while earlier rows were being claimed", async () => {
    const ours = new Set<string>();
    const log: string[] = [];
    const { resolved } = skipRelay([row("a"), row("b"), row("c")], log, (n) => {
      if (n === 1) ours.add("c");
    });
    const r = await txMod.claimAll(relay(), skipWallet(), {
      hashBinding: BOUND,
      skip: async (p) => ours.has(labelOf(p.cid)),
    });
    expect(resolved).toEqual(["a", "b"]);
    expect(log).toEqual(["prepare:a", "prepare:b"]);
    expect(r).toStrictEqual({
      claimed: 2,
      updateIds: ["u1", "u2"],
      skippedExpired: 0,
      failed: [],
      skippedUntrusted: [],
      skippedByCaller: 1,
    });
  });

  it("a skip that throws, or answers anything but false, counts as skip", async () => {
    const log: string[] = [];
    const { resolved } = skipRelay(
      ["throws", "rejects", "true", "undefined", "null", "zero", "text", "keep"].map((c) => row(c)),
      log
    );
    const answers: Record<string, () => Promise<boolean>> = {
      throws: () => {
        throw new Error("store unavailable");
      },
      rejects: async () => {
        throw new Error("store unavailable");
      },
      true: async () => true,
      undefined: async () => undefined as unknown as boolean,
      null: async () => null as unknown as boolean,
      zero: async () => 0 as unknown as boolean,
      text: async () => "false" as unknown as boolean,
      keep: async () => false,
    };
    const r = await txMod.claimAll(relay(), skipWallet(), {
      hashBinding: BOUND,
      skip: (p) => answers[labelOf(p.cid)]!(),
    });
    expect(resolved).toEqual(["keep"]);
    expect(log).toEqual(["prepare:keep"]);
    expect(r).toMatchObject({ claimed: 1, skippedByCaller: 7, failed: [] });
  });

  it("is asked before the expiry and trust checks", async () => {
    const rows = [
      row("expired", { executeBefore: new Date(SKIP_NOW - 1).toISOString() }),
      row("unanchored", { instrumentId: { admin: "unknown-registrar::1220beef", id: "EURX" } }),
      row("live"),
    ];
    skipRelay(rows);
    const asked: string[] = [];
    const all = await txMod.claimAll(relay(), skipWallet(), {
      hashBinding: BOUND,
      skip: async (p) => (asked.push(labelOf(p.cid)), labelOf(p.cid) !== "live"),
    });
    expect(asked).toEqual(["expired", "unanchored", "live"]);
    expect(all).toMatchObject({ claimed: 1, skippedByCaller: 2, skippedExpired: 0, skippedUntrusted: [] });

    skipRelay(rows);
    const none = await txMod.claimAll(relay(), skipWallet(), { hashBinding: BOUND, skip: async () => false });
    expect(none).toMatchObject({
      claimed: 1,
      skippedByCaller: 0,
      skippedExpired: 1,
      skippedUntrusted: [{ cid: cidOf("unanchored"), admin: "unknown-registrar::1220beef" }],
    });
  });
});

/* ── without skip: a synthetic accept and rows that name only cid and amount ── */
const PARTY = "agent::1220abcd";
const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const plainRow = (cid: string): Row => ({ cid, amount: "1.0000000000" });

describe("claimAll without skip: today's calls", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    delete process.env[TRUSTED_DSO_PARTY_ENV];
  });

  for (const opts of [{ hashBinding: BOUND }, { hashBinding: BOUND, skip: undefined }]) {
    it(`${opts.skip === undefined && "skip" in opts ? "skip: undefined" : "no skip"}: the same requests, and skippedByCaller 0`, async () => {
      const { routes } = stubRelay({
        party: PARTY,
        rows: [plainRow("a"), plainRow("b")],
        accept: () => buildPreparedAccept({ selfParty: PARTY }),
      });
      const r = await txMod.claimAll(relay(), walletOf("canton:testnet", PARTY), opts);
      expect(routes).toEqual([
        "GET /v1/wallet/agent%3A%3A1220abcd/pending?registry=1",
        "POST /v1/wallet/resolve/accept",
        "POST /v1/wallet/submit/prepare",
        "POST /v1/wallet/submit/execute",
        "POST /v1/wallet/resolve/accept",
        "POST /v1/wallet/submit/prepare",
        "POST /v1/wallet/submit/execute",
      ]);
      expect(r).toStrictEqual({
        claimed: 2,
        updateIds: ["u1", "u2"],
        skippedExpired: 0,
        failed: [],
        skippedUntrusted: [],
        skippedByCaller: 0,
      });
    });
  }
});

describe("executeSwap passes claimSkip on to claimAll", () => {
  const WALLET = {
    party: "agent::1220a",
    privateKeyPkcs8Pem: "x",
    publicKeyFingerprint: "f",
    network: "canton:mainnet",
    relayUrl: "http://r",
  } as never;
  const USDCX = { admin: "usdcx-admin::1220", id: "USDCx" };
  const buy: SwapTicket = {
    poolParty: "tc-swp_CC-USDCx::1220amm",
    minOutput: "0.5",
    quote: "0.59",
    inInstrument: null,
    outInstrument: USDCX,
    ammCid: "1220amm",
  };
  /** The output rises past the minimum on the first tick; the CC input stays out. */
  const swapRelay = () => {
    const out = ["1.0000000000", "2.0000000000"];
    let i = 0;
    let k = 0;
    return {
      preapprovalStatus: async () => ({ hasPreapproval: true }),
      holdings: async () => ({
        instruments: [
          { admin: USDCX.admin, id: USDCX.id, holdings: [{ cid: "h", amount: out[Math.min(i++, 1)]!, locked: false }] },
        ],
        complete: true,
      }),
      balance: async () => ({ cc: k++ === 0 ? "10.0000000000" : "5.0000000000" }),
    } as never;
  };
  const claimed = { claimed: 0, updateIds: [], skippedExpired: 0, failed: [], skippedUntrusted: [], skippedByCaller: 0 };
  const HB: HashBindingOptions = {};

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  it("as skip, to the claim before the send and to the claim on each tick", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
    const claim = vi.spyOn(txMod, "claimAll").mockResolvedValue(claimed);
    const skip = async (): Promise<boolean> => true;
    const r = await executeSwap({
      amount: "5",
      ticket: buy,
      wallet: WALLET,
      relay: swapRelay(),
      hashBinding: HB,
      sleep: async () => {},
      claimAttempts: 1,
      claimIntervalMs: 0,
      claimSkip: skip,
    });
    expect(r.sentUpdateId).toBe("sent");
    expect(claim).toHaveBeenCalledTimes(2);
    for (const call of claim.mock.calls) {
      expect(call[2]).toStrictEqual({ hashBinding: HB, skip });
      expect(call[2]!.skip).toBe(skip);
    }
  });

  for (const extra of [{}, { claimSkip: undefined }]) {
    it(`${"claimSkip" in extra ? "claimSkip: undefined" : "without claimSkip"}: exactly { hashBinding }, as today`, async () => {
      vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
      const claim = vi.spyOn(txMod, "claimAll").mockResolvedValue(claimed);
      await executeSwap({
        amount: "5",
        ticket: buy,
        wallet: WALLET,
        relay: swapRelay(),
        hashBinding: HB,
        sleep: async () => {},
        claimAttempts: 1,
        claimIntervalMs: 0,
        ...extra,
      });
      expect(claim).toHaveBeenCalledTimes(2);
      for (const call of claim.mock.calls) expect(call[2]).toStrictEqual({ hashBinding: HB });
    });
  }
});
