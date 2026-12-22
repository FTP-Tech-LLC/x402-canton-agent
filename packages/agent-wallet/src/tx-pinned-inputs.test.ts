/**
 * transfer() with the holdings to spend and an exact deadline (the send
 * engine's sends, ruling OD31): the signed transfer spends exactly those
 * holdings, or nothing is signed.
 *
 * The engine pins S's inputs and writes them before submit (I2), then calls
 * transfer() with inputHoldingCids = those inputs, executeBeforeMs = E and, for
 * an outside receiver, expectDirect. The witness's "nothing was sent" verdicts
 * rest on those inputs: W3 and WD2 give `not_sent` (`dead`) when the pinned
 * inputs are still active after E + M and no update id is known, "because the
 * inputs were never spent" (design §4.4), and the admin lookup on Scan uses the
 * same rule (§9.4). A relay, or anyone between the wallet and the relay, could
 * otherwise prepare the same transfer spending another holding of S, execute
 * it, and answer 503: the pinned inputs stay active, WD2 says `not_sent`, and a
 * second Release pays the recipient again.
 *
 * Real MainNet one-step capture (0.01 CC through the receiver's
 * TransferPreapproval), through the function that signs.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { generateAgentKey } from "./keys.js";
import type { AgentWallet } from "./store.js";
import type { HashBindingOptions, PreparedTransferExpectation } from "./verify-prepared.js";

const seenExpect = vi.fn();
vi.mock("./verify-prepared.js", async (orig) => {
  const real = await orig<Record<string, unknown>>();
  const check = real["assertPreparedTransferMatches"] as (b64: string, e: PreparedTransferExpectation) => void;
  return {
    ...real,
    assertPreparedTransferMatches: (b64: string, e: PreparedTransferExpectation) => {
      seenExpect(e);
      check(b64, e);
    },
  };
});

const { transfer } = await import("./tx.js");
const { decodePrepared, extractTransfer, PreparedTransferMismatchError } = await import("./verify-prepared.js");

const fx = (name: string): string =>
  readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8").trim();
const RECOMPUTE = (b64: string): string =>
  createHash("sha256").update(Buffer.from(b64, "base64")).digest("base64");
const BOUND: HashBindingOptions = { recomputeHash: RECOMPUTE };
const DSO = "DSO::1220b1431ef217342db44d516bb9befde802be7d8899637d290895fa58880f19accc";

/** Real MainNet: 0.01 CC to an outside receiver through its TransferPreapproval. */
const CC = fx("mainnet-transfer-preapproval-0.1.21.b64");
const ROOT = (() => {
  const d = decodePrepared(CC);
  const ex = d.exercises.find((e) => e.choiceId === "TransferFactory_Transfer")!;
  return { cid: ex.contractId!, t: extractTransfer(ex.chosenValue), prepMs: Number(d.preparationTime! / 1000n) };
})();
/** The capture's own deadline, in whole milliseconds as the engine sets it. */
const E_MS = Number(ROOT.t.executeBeforeUs! / 1000n);
/** A holding the engine pinned and wrote before submit: not the one the capture spends. */
const PINNED = ["00" + "ab".repeat(33)];

function walletFor(party: string): AgentWallet {
  const k = generateAgentKey();
  return {
    network: "canton:mainnet",
    relayUrl: "http://relay",
    party,
    publicKeySpkiB64: k.publicKeySpkiB64,
    privateKeyPkcs8Pem: k.privateKeyPkcs8Pem,
    publicKeyFingerprint: "fp",
    createdAt: "t",
  };
}

interface PrepareBody {
  commands: Array<{ ExerciseCommand: { choiceArgument: { transfer: { inputHoldingCids: string[] } } } }>;
}

/** A relay that answers every prepare with the capture, whatever inputs it was
 *  asked to spend; its balance lists `listed`. */
function relayReturningCapture(listed: string[] = PINNED) {
  const asked: string[][] = [];
  const executed: unknown[] = [];
  const relay = {
    balance: async () => ({ holdings: listed.map((cid) => ({ cid, amount: "1.0000000000" })) }),
    resolveTransferFactory: async () => ({
      factoryId: ROOT.cid,
      transferKind: "direct",
      transferFactoryTemplateId: "#x:TransferFactory",
      instrumentId: { admin: DSO, id: "Amulet" },
      choiceContextData: { values: {} },
      disclosedContracts: [],
    }),
    submitPrepare: async (b: PrepareBody) => {
      asked.push(b.commands[0]!.ExerciseCommand.choiceArgument.transfer.inputHoldingCids);
      return { preparedTransaction: CC, hash: RECOMPUTE(CC) };
    },
    submitExecute: async (b: unknown) => {
      executed.push(b);
      return { updateId: "u1" };
    },
  };
  return { relay: relay as never, asked, executed };
}

/** transfer() of the captured payment with the given extra options. */
function send(extra: { inputHoldingCids?: string[]; executeBeforeMs?: number; expectDirect?: boolean }, listed?: string[]) {
  const { relay, asked, executed } = relayReturningCapture(listed);
  const run = transfer(relay, walletFor(ROOT.t.sender), {
    receiver: ROOT.t.receiver,
    amount: ROOT.t.amount,
    expectInstrumentAdmin: DSO,
    hashBinding: BOUND,
    ...extra,
  });
  return { run, asked, executed };
}

const lastExpect = (): PreparedTransferExpectation => seenExpect.mock.calls.at(-1)![0] as PreparedTransferExpectation;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ROOT.prepMs + 1000);
  seenExpect.mockReset();
});
afterEach(() => vi.useRealTimers());

describe("transfer() with pinned inputs and an exact deadline", () => {
  it("does not sign a transfer that spends other holdings than the pinned ones", async () => {
    expect(ROOT.t.inputHoldingCids).not.toContain(PINNED[0]);
    const { run, asked, executed } = send({
      inputHoldingCids: PINNED,
      executeBeforeMs: E_MS,
      expectDirect: true,
    });
    const out = await run.catch((e: unknown) => e);
    // The wallet asked to spend the pinned holding ...
    expect(asked).toEqual([PINNED]);
    // ... and refuses bytes that spend another one: the pinned holding would
    // stay active while the transfer lands.
    expect(out).toBeInstanceOf(PreparedTransferMismatchError);
    expect((out as Error).message).toMatch(/intended exactly/);
    expect(executed).toHaveLength(0);
  });

  it("signs the transfer that spends exactly the pinned holdings, and the expectation names them", async () => {
    const { run, executed } = send({
      inputHoldingCids: ROOT.t.inputHoldingCids,
      executeBeforeMs: E_MS,
      expectDirect: true,
    });
    await expect(run).resolves.toBe("u1");
    expect(executed).toHaveLength(1);
    const e = lastExpect();
    expect(e.inputHoldingCidsExact).toEqual(ROOT.t.inputHoldingCids);
    expect(e.executeBeforeExactUs).toBe(ROOT.t.executeBeforeUs);
    expect(e.requireDirect).toBe(true);
  });

  it("pins the inputs with the exact deadline alone, without expectDirect", async () => {
    const { run, executed } = send({ inputHoldingCids: PINNED, executeBeforeMs: E_MS });
    await expect(run).rejects.toThrow(/intended exactly/);
    expect(executed).toHaveLength(0);
    expect(lastExpect().inputHoldingCidsExact).toEqual(PINNED);
    expect("requireDirect" in lastExpect()).toBe(false);
  });
});

describe("transfer() without both: today's behaviour", () => {
  it("named inputs without executeBeforeMs: not pinned, the capture is signed as today", async () => {
    const { run, executed } = send({ inputHoldingCids: PINNED });
    await expect(run).resolves.toBe("u1");
    expect(executed).toHaveLength(1);
    expect("inputHoldingCidsExact" in lastExpect()).toBe(false);
    expect("executeBeforeExactUs" in lastExpect()).toBe(false);
  });

  it("executeBeforeMs without named inputs: the balance's holdings are not pinned, signed as today", async () => {
    const { run, asked, executed } = send({ executeBeforeMs: E_MS }, PINNED);
    await expect(run).resolves.toBe("u1");
    expect(asked).toEqual([PINNED]);
    expect(executed).toHaveLength(1);
    expect("inputHoldingCidsExact" in lastExpect()).toBe(false);
    expect(lastExpect().executeBeforeExactUs).toBe(ROOT.t.executeBeforeUs);
  });
});
