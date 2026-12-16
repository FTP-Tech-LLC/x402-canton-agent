/**
 * transfer() with `expectDirect` (design §9.5, C1-12): a send to an outside
 * party lands in one step through that party's TransferPreapproval, or nothing
 * is signed. The real MainNet one-step capture, and the same tree edited the way
 * a relay could, through the function that signs.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generateAgentKey } from "./keys.js";
import type { AgentWallet } from "./store.js";
import type { HashBindingOptions, PreparedTransferExpectation } from "./verify-prepared.js";
import { buildPrepared, transferTail, withChildCreate } from "./_prepared-fixture.js";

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

const fx = (n: string): string => readFileSync(join(__dirname, "__fixtures__", n), "utf8").trim();
const RECOMPUTE = (b64: string): string =>
  createHash("sha256").update(Buffer.from(b64, "base64")).digest("base64");
const BOUND: HashBindingOptions = { recomputeHash: RECOMPUTE };
const DSO = "DSO::1220b1431ef217342db44d516bb9befde802be7d8899637d290895fa58880f19accc";

/** Real MainNet: 0.01 CC to Cantex through its TransferPreapproval, one step. */
const CC = fx("mainnet-transfer-preapproval-0.1.21.b64");
const ROOT = (() => {
  const d = decodePrepared(CC);
  const ex = d.exercises.find((e) => e.choiceId === "TransferFactory_Transfer")!;
  return { cid: ex.contractId, t: extractTransfer(ex.chosenValue), prepMs: Number(d.preparationTime! / 1000n) };
})();
/** The same tree, plus the pending instruction a two-step transfer creates. */
const TWO_STEP = withChildCreate(CC, {
  template: "Splice.AmuletTransferInstruction:AmuletTransferInstruction",
  signatories: [DSO, ROOT.t.sender],
  stakeholders: [DSO, ROOT.t.sender, ROOT.t.receiver],
});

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
  commands: Array<{
    ExerciseCommand: {
      contractId: string;
      choiceArgument: { transfer: Parameters<typeof transferTail>[0] & { sender: string; receiver: string; amount: string } };
    };
  }>;
}

/** A relay that answers the prepare with `prepared(command)`. */
function relayReturning(factoryId: string, prepared: (b: PrepareBody) => string) {
  const executed: unknown[] = [];
  const relay = {
    resolveTransferFactory: async () => ({
      factoryId,
      transferKind: "direct",
      transferFactoryTemplateId: "#x:TransferFactory",
      instrumentId: { admin: DSO, id: "Amulet" },
      choiceContextData: { values: {} },
      disclosedContracts: [],
    }),
    submitPrepare: async (b: PrepareBody) => {
      const bytes = prepared(b);
      return { preparedTransaction: bytes, hash: RECOMPUTE(bytes) };
    },
    submitExecute: async (b: unknown) => {
      executed.push(b);
      return { updateId: "u1" };
    },
  };
  return { relay: relay as never, executed };
}

/** transfer() of the captured payment, its relay answering with `bytes`. */
function sendCaptured(bytes: string, extra: { expectDirect?: boolean | undefined; executeBeforeMs?: number | undefined }) {
  const { relay, executed } = relayReturning(ROOT.cid, () => bytes);
  const run = transfer(relay, walletFor(ROOT.t.sender), {
    receiver: ROOT.t.receiver,
    amount: ROOT.t.amount,
    expectInstrumentAdmin: DSO,
    inputHoldingCids: ROOT.t.inputHoldingCids,
    hashBinding: BOUND,
    ...extra,
  });
  return { run, executed };
}

/** An honest relay for a synthetic tree: the root transfer alone, with no
 *  delivery through a preapproval (what a receiver without one gets). With
 *  `expectInstrumentAdmin` the tree lists its root contract signed by that DSO
 *  alone, as every real Canton Coin transfer does, so that pin passes. */
function sendWithoutDelivery(extra: { expectDirect?: boolean | undefined; expectInstrumentAdmin?: string }) {
  const SENDER = "agent::1220" + "bb".repeat(32);
  const RECEIVER = "outside::1220" + "cc".repeat(32);
  const { relay, executed } = relayReturning("fc1", (b) => {
    const cmd = b.commands[0]!.ExerciseCommand;
    const t = cmd.choiceArgument.transfer;
    return buildPrepared({
      sender: t.sender,
      receiver: t.receiver,
      amount: t.amount,
      admin: DSO,
      id: "Amulet",
      contractId: cmd.contractId,
      transferExtra: transferTail(t),
      ...(extra.expectInstrumentAdmin !== undefined ? { rootInput: [extra.expectInstrumentAdmin] } : {}),
    });
  });
  const run = transfer(relay, walletFor(SENDER), {
    receiver: RECEIVER,
    amount: "1.0000000000",
    inputHoldingCids: ["h1"],
    hashBinding: BOUND,
    ...extra,
  });
  return { run, executed };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ROOT.prepMs + 1000);
  seenExpect.mockReset();
});
afterEach(() => vi.useRealTimers());

describe("transfer() with expectDirect", () => {
  it("signs and executes the real one-step delivery through the receiver's preapproval", async () => {
    const { run, executed } = sendCaptured(CC, { expectDirect: true });
    await expect(run).resolves.toBe("u1");
    expect(executed).toHaveLength(1);
    expect((seenExpect.mock.calls[0]![0] as PreparedTransferExpectation).requireDirect).toBe(true);
  });

  it("with the exact deadline too: the capture's own executeBefore passes", async () => {
    const { run, executed } = sendCaptured(CC, {
      expectDirect: true,
      executeBeforeMs: Number(ROOT.t.executeBeforeUs! / 1000n),
    });
    await expect(run).resolves.toBe("u1");
    expect(executed).toHaveLength(1);
    const e = seenExpect.mock.calls[0]![0] as PreparedTransferExpectation;
    expect(e.requireDirect).toBe(true);
    expect(e.executeBeforeExactUs).toBe(ROOT.t.executeBeforeUs);
  });

  it("refuses the same tree with a pending instruction in it, and executes nothing", async () => {
    const { run, executed } = sendCaptured(TWO_STEP, { expectDirect: true });
    await expect(run).rejects.toBeInstanceOf(PreparedTransferMismatchError);
    await expect(sendCaptured(TWO_STEP, { expectDirect: true }).run).rejects.toThrow(
      /creates "Splice.AmuletTransferInstruction:AmuletTransferInstruction"/
    );
    expect(executed).toHaveLength(0);
  });

  it("refuses a transfer that does not deliver through a preapproval, and executes nothing", async () => {
    const { run, executed } = sendWithoutDelivery({ expectDirect: true, expectInstrumentAdmin: DSO });
    await expect(run).rejects.toThrow(/not a one-step delivery through the receiver's TransferPreapproval/);
    expect(executed).toHaveLength(0);
    // The same tree under the same admin pin, without expectDirect, is signed.
    await expect(sendWithoutDelivery({ expectInstrumentAdmin: DSO }).run).resolves.toBe("u1");
  });

  it("refuses without expectInstrumentAdmin, even the real one-step delivery, and executes nothing", async () => {
    const { relay, executed } = relayReturning(ROOT.cid, () => CC);
    const run = transfer(relay, walletFor(ROOT.t.sender), {
      receiver: ROOT.t.receiver,
      amount: ROOT.t.amount,
      inputHoldingCids: ROOT.t.inputHoldingCids,
      hashBinding: BOUND,
      expectDirect: true,
    });
    await expect(run).rejects.toThrow(/a direct transfer was required with no instrument admin pinned/);
    expect(executed).toHaveLength(0);
  });

  it("any value other than false or undefined asks for a direct transfer", async () => {
    const { run, executed } = sendWithoutDelivery({
      expectDirect: "yes" as unknown as boolean,
      expectInstrumentAdmin: DSO,
    });
    await expect(run).rejects.toBeInstanceOf(PreparedTransferMismatchError);
    expect(executed).toHaveLength(0);
    expect((seenExpect.mock.calls[0]![0] as PreparedTransferExpectation).requireDirect).toBe(true);
  });
});

describe("transfer() without expectDirect: today's behaviour", () => {
  for (const extra of [{}, { expectDirect: false }, { expectDirect: undefined }]) {
    const label = JSON.stringify(extra);
    it(`${label}: the tree with a pending instruction is signed, as today`, async () => {
      const { run, executed } = sendCaptured(TWO_STEP, extra);
      await expect(run).resolves.toBe("u1");
      expect(executed).toHaveLength(1);
      expect("requireDirect" in (seenExpect.mock.calls[0]![0] as object)).toBe(false);
    });

    it(`${label}: the transfer with no preapproval delivery is signed, as today`, async () => {
      const { run, executed } = sendWithoutDelivery(extra);
      await expect(run).resolves.toBe("u1");
      expect(executed).toHaveLength(1);
      expect("requireDirect" in (seenExpect.mock.calls[0]![0] as object)).toBe(false);
    });
  }

  it("the one-step capture is signed, as today", async () => {
    const { run, executed } = sendCaptured(CC, {});
    await expect(run).resolves.toBe("u1");
    expect(executed).toHaveLength(1);
  });
});
