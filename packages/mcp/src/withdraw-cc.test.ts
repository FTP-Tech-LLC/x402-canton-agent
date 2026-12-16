/**
 * withdrawCC (design §9.5, §7.11, C4-02): the Canton Coin body of the withdraw
 * tool, moved into an exported function that the web Send CC route calls. The
 * tool's results, bookings and history rows are today's, written below as
 * literals (first run against the tool before the move), and a memo lands in
 * the transfer meta as the reason a receiving exchange reads.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type * as Wallet from "@ftptech/canton-agent-wallet";
import type { WalletToolDeps } from "./tools.js";
import type { OperationRecord } from "./policy.js";
import type { SpendPolicy } from "./config.js";

const withdrawMock = vi.fn();
vi.mock("@ftptech/canton-agent-wallet", async (importOriginal) => {
  const real = await importOriginal<typeof Wallet>();
  return { ...real, withdraw: (...args: unknown[]) => withdrawMock(...args) };
});

const tools = await import("./tools.js");
const { CANTEX_CONNECT_PARTY } = await import("@ftptech/canton-agent-wallet");

const W = { party: "agent::1220aaa", relayUrl: "https://relay.test", network: "canton:mainnet" } as never;
const R = { balance: async () => ({ cc: "10", amulet: 1 }) } as never;
const TO = "bob::1220bbb";
const OPEN: SpendPolicy = { allowDomains: "*", fundedCeiling: false };

const CANCELLED = "withdraw cancelled before sending: the client stopped waiting; nothing was sent. Call get_balance.";
const VENUE =
  "withdraw refused: that is a swap venue. Use swap: it sets up the delivery of what you buy, and a plain send to a venue can lose it. Nothing was sent.";
const SWEEP_UNDER_CAP =
  "withdraw blocked: a per-tx cap is set, so an explicit amount is required (refusing a full-balance sweep).";
const OFFER =
  " It went as an offer: bob::1220bbb has no CC preapproval, so it reaches them only when they accept it in their wallet. " +
  "Until then the CC is locked and not in this wallet's balance, and this wallet cannot take it back.";
const UNCHECKED = " (Whether it landed directly or waits for the receiver to accept could not be checked.)";

function harness(policy: SpendPolicy = OPEN) {
  const log: string[] = [];
  const outbound: number[] = [];
  const ops: OperationRecord[] = [];
  let walletReads = 0;
  const deps: WalletToolDeps = {
    getWallet: async () => {
      walletReads += 1;
      return W;
    },
    relayFor: () => R,
    payingFetchFor: async () => fetch,
    apiKey: "k-test",
    policy,
    ledger: {
      read: async () => ({ date: "d", spentTodayCC: 0, lifetimeOutCC: 0, lifetimeClaimedCC: 0 }),
      recordOutbound: async (cc: number) => {
        outbound.push(cc);
      },
      recordClaimedHighWater: async () => undefined,
      recordOperation: async (op: OperationRecord) => {
        ops.push(op);
      },
    },
    serialize: async <T,>(fn: () => Promise<T>): Promise<T> => {
      log.push("enter");
      try {
        return await fn();
      } finally {
        log.push("exit");
      }
    },
  };
  const tool = async (args: Record<string, unknown>) => {
    const server = new McpServer({ name: "t", version: "0" });
    tools.registerWalletTools(server, deps);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([server.connect(b), client.connect(a)]);
    const r = (await client.callTool({ name: "withdraw", arguments: args })) as {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    };
    return { content: r.content, isError: r.isError === true };
  };
  return { deps, tool, log, outbound, ops, walletReads: () => walletReads };
}

/** withdraw() answers with the amount it was asked to send. */
const sends = (landed: boolean | null) =>
  withdrawMock.mockImplementation(async (o: { amount?: string }) => {
    return { updateId: "u1", amount: o.amount ?? "?", landed };
  });
const ok = (text: string) => ({ content: [{ type: "text", text }], isError: false });
const err = (text: string) => ({ content: [{ type: "text", text }], isError: true });
const row = (amountCC: number): OperationRecord => ({
  kind: "withdraw",
  amountCC,
  detail: `to ${TO}`,
  updateId: "u1",
  ok: true,
});

beforeEach(() => {
  withdrawMock.mockReset();
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 404 }));
});

describe("the withdraw tool, branch by branch, as today", () => {
  it("refuses a swap venue in the slot, sending nothing", async () => {
    for (const to of ["tc-swp_CC-USDCx::122096fe", ` ${CANTEX_CONNECT_PARTY} `]) {
      const h = harness();
      expect(await h.tool({ to, amount: "1" })).toEqual(err(VENUE));
      expect(h.log).toEqual(["enter", "exit"]);
      expect(h.walletReads()).toBe(0);
      expect([h.outbound, h.ops]).toEqual([[], []]);
    }
    expect(withdrawMock).not.toHaveBeenCalled();
  });

  it("refuses a sweep under a per-tx cap", async () => {
    for (const amount of [undefined, "  "]) {
      const h = harness({ ...OPEN, maxPerTx: 5 });
      expect(await h.tool(amount === undefined ? { to: TO } : { to: TO, amount })).toEqual(err(SWEEP_UNDER_CAP));
      expect([h.outbound, h.ops]).toEqual([[], []]);
    }
    expect(withdrawMock).not.toHaveBeenCalled();
  });

  it("sweeps the balance it read, and books that number", async () => {
    sends(true);
    const h = harness();
    expect(await h.tool({ to: TO })).toEqual(ok(`withdrew 10 CC to ${TO}; updateId u1`));
    expect(withdrawMock.mock.calls).toEqual([[{ to: TO, amount: "10", apiKey: "k-test", wallet: W, relay: R }]]);
    expect(h.outbound).toEqual([10]);
    expect(h.ops).toEqual([row(10)]);
  });

  it("refuses what the policy refuses, sending and booking nothing", async () => {
    const cases: Array<[SpendPolicy, string, string]> = [
      [{ ...OPEN, maxPerTx: 5 }, "7", "blocked by spend policy: withdraw blocked: 7 CC exceeds the per-tx cap of 5 CC."],
      [
        { ...OPEN, withdrawAllowlist: ["carol::1220ccc"], withdrawAllowlistUrl: "https://pay.example/account" },
        "1",
        "blocked by spend policy: withdraw blocked: bob::1220bbb is not a withdrawal address the owner confirmed. " +
          "The owner can add it on https://pay.example/account.",
      ],
      [OPEN, "0", "blocked by spend policy: withdraw blocked: non-positive amount 0"],
    ];
    for (const [policy, amount, text] of cases) {
      const h = harness(policy);
      expect(await h.tool({ to: TO, amount })).toEqual(err(text));
      expect([h.outbound, h.ops]).toEqual([[], []]);
    }
    expect(withdrawMock).not.toHaveBeenCalled();
  });

  it("sends, books and records one row, and says how it landed", async () => {
    const said: Array<[boolean | null, string]> = [
      [true, `withdrew 1.5 CC to ${TO}; updateId u1`],
      [false, `withdrew 1.5 CC to ${TO}; updateId u1${OFFER}`],
      [null, `withdrew 1.5 CC to ${TO}; updateId u1${UNCHECKED}`],
    ];
    for (const [landed, text] of said) {
      withdrawMock.mockReset();
      sends(landed);
      const h = harness();
      expect(await h.tool({ to: TO, amount: " 1.5 " })).toEqual(ok(text));
      expect(withdrawMock.mock.calls).toEqual([[{ to: TO, amount: "1.5", apiKey: "k-test", wallet: W, relay: R }]]);
      expect(h.outbound).toEqual([1.5]);
      expect(h.ops).toEqual([row(1.5)]);
      expect(h.log).toEqual(["enter", "exit"]);
    }
  });

  it("a refused send books nothing and writes no row", async () => {
    withdrawMock.mockRejectedValue(new Error("relay refused: 400"));
    const h = harness();
    expect(await h.tool({ to: TO, amount: "1" })).toEqual(err("withdraw failed: relay refused: 400"));
    expect([h.outbound, h.ops]).toEqual([[], []]);
  });

  it("a send whose outcome is unknown is booked, and still answers the error", async () => {
    withdrawMock.mockRejectedValue(
      new Error("withdraw failed", { cause: Object.assign(new Error("504"), { outcomeUnknown: true }) })
    );
    const h = harness();
    expect(await h.tool({ to: TO, amount: "2.5" })).toEqual(err("withdraw failed: withdraw failed (504)"));
    expect(h.outbound).toEqual([2.5]);
    expect(h.ops).toEqual([]);

    const sweep = harness();
    expect(await sweep.tool({ to: TO })).toEqual(err("withdraw failed: withdraw failed (504)"));
    expect(sweep.outbound).toEqual([10]);
  });
});

describe("withdrawCC", () => {
  it("returns the tool's answers as {sent} and {error}", async () => {
    sends(false);
    let h = harness();
    expect(await tools.withdrawCC(h.deps, { to: TO, amount: "1.5" })).toEqual({
      sent: { to: TO, amount: "1.5", updateId: "u1", landed: false },
    });
    expect(h.outbound).toEqual([1.5]);
    expect(h.ops).toEqual([row(1.5)]);

    h = harness();
    expect(await tools.withdrawCC(h.deps, { to: "tc-swp_CC-USDCx::122096fe", amount: "1" })).toEqual({ error: VENUE });
    h = harness({ ...OPEN, maxPerTx: 5 });
    expect(await tools.withdrawCC(h.deps, { to: TO, amount: "" })).toEqual({ error: SWEEP_UNDER_CAP });
    expect(await tools.withdrawCC(h.deps, { to: TO, amount: "7" })).toEqual({
      error: "blocked by spend policy: withdraw blocked: 7 CC exceeds the per-tx cap of 5 CC.",
    });

    withdrawMock.mockReset();
    withdrawMock.mockRejectedValue(Object.assign(new Error("relay timed out after submitting"), { outcomeUnknown: true }));
    h = harness();
    expect(await tools.withdrawCC(h.deps, { to: TO, amount: "2" })).toEqual({
      error: "withdraw failed: relay timed out after submitting",
    });
    expect(h.outbound).toEqual([2]);
  });

  it("takes the user's slot once, with the send inside it", async () => {
    const h = harness();
    withdrawMock.mockImplementation(async (o: { amount?: string }) => {
      h.log.push("send");
      return { updateId: "u1", amount: o.amount ?? "?", landed: true };
    });
    await tools.withdrawCC(h.deps, { to: TO, amount: "1" });
    expect(h.log).toEqual(["enter", "send", "exit"]);
  });

  it("without a memo, sends exactly today's withdraw() options", async () => {
    sends(true);
    for (const a of [{ to: TO, amount: "1.5" }, { to: TO, amount: "1.5", memo: undefined, signal: undefined }]) {
      withdrawMock.mockClear();
      await tools.withdrawCC(harness().deps, a);
      expect(withdrawMock.mock.calls).toEqual([[{ to: TO, amount: "1.5", apiKey: "k-test", wallet: W, relay: R }]]);
      expect(Object.keys(withdrawMock.mock.calls[0]![0] as object)).toEqual(["to", "amount", "apiKey", "wallet", "relay"]);
    }
  });

  it("puts a memo into the transfer meta as the reason, verbatim", async () => {
    sends(true);
    const h = harness();
    const r = await tools.withdrawCC(h.deps, { to: TO, amount: "1.5", memo: "deposit tag 4417 / ünïcode" });
    expect(r).toEqual({ sent: { to: TO, amount: "1.5", updateId: "u1", landed: true } });
    expect(withdrawMock.mock.calls).toEqual([
      [
        {
          to: TO,
          amount: "1.5",
          apiKey: "k-test",
          meta: { "splice.lfdecentralizedtrust.org/reason": "deposit tag 4417 / ünïcode" },
          wallet: W,
          relay: R,
        },
      ],
    ]);
    expect(h.ops).toEqual([row(1.5)]);
  });

  it("a blank amount is today's sweep (the caller must ask for an amount itself)", async () => {
    sends(true);
    const h = harness();
    expect(await tools.withdrawCC(h.deps, { to: TO, amount: "" })).toEqual({
      sent: { to: TO, amount: "10", updateId: "u1", landed: true },
    });
    expect(h.outbound).toEqual([10]);
  });

  it("an aborted signal sends nothing, reads nothing, and says so", async () => {
    const h = harness();
    const stop = new AbortController();
    stop.abort();
    expect(await tools.withdrawCC(h.deps, { to: TO, amount: "1", signal: stop.signal })).toEqual({ error: CANCELLED });
    expect(h.log).toEqual(["enter", "exit"]);
    expect(h.walletReads()).toBe(0);
    expect(withdrawMock).not.toHaveBeenCalled();
  });

  it("without deps.serialize it runs the body directly, once", async () => {
    sends(true);
    const h = harness();
    const { serialize: _none, ...noQueue } = h.deps;
    expect(await tools.withdrawCC(noQueue, { to: TO, amount: "1" })).toEqual({
      sent: { to: TO, amount: "1", updateId: "u1", landed: true },
    });
    expect(withdrawMock).toHaveBeenCalledTimes(1);
    expect(h.log).toEqual([]);
  });
});
