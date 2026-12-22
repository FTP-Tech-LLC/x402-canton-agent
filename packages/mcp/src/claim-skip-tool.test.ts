/**
 * WalletToolDeps.claimSkip (design §9.5, §2(a), C1-02): with it, `claim` asks
 * it about each pending row and says how many offers it left for the service;
 * `swap` hands it to executeSwap. Without it, today's calls and texts.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type * as AgentWallet from "@ftptech/canton-agent-wallet";
import type { WalletToolDeps } from "./tools.js";

const WALLET = { party: "agent::1220aaa", relayUrl: "https://relay.test", network: "canton:mainnet" };
const RELAY = { balance: async () => ({ cc: "701.5", amulet: 1 }) };

const seen = {
  claimArgs: [] as unknown[][],
  executeOpts: [] as Array<Record<string, unknown>>,
};
let claimResult: Record<string, unknown> = {};

vi.mock("@ftptech/canton-agent-wallet", async (importOriginal) => {
  const real = await importOriginal<typeof AgentWallet>();
  return {
    ...real,
    claimAll: async (...args: unknown[]) => {
      seen.claimArgs.push(args);
      return claimResult;
    },
    reclaimExpiredOffers: async () => ({ supported: true, reclaimed: [], waiting: [], failed: [], skippedUntrusted: [] }),
    resolveSwapTicket: async () => ({
      ticket: {
        venue: "cantex",
        poolParty: real.CANTEX_CONNECT_PARTY,
        minOutput: "0.53",
        memoKey: real.CANTEX_MEMO_KEY,
        memoValue: "USDCx",
        quote: "0.5412",
        inInstrument: null,
        outInstrument: real.KNOWN_INSTRUMENTS["USDCx"],
      },
      notes: [],
    }),
    executeSwap: async (opts: Record<string, unknown>) => {
      seen.executeOpts.push(opts);
      return { sentUpdateId: "1220sent", claimed: 0, claimedUpdateIds: [], delivered: "0.54", timedOut: false, pollErrors: 0 };
    },
  };
});

const { registerWalletTools } = await import("./tools.js");

async function call(name: string, args: Record<string, unknown>, extra: Partial<WalletToolDeps> = {}) {
  const server = new McpServer({ name: "t", version: "0" });
  registerWalletTools(server, {
    getWallet: async () => WALLET as never,
    relayFor: () => RELAY as never,
    payingFetchFor: async () => fetch,
    policy: { allowDomains: "*", fundedCeiling: false },
    ledger: {
      read: async () => ({ date: "d", spentTodayCC: 0, lifetimeOutCC: 0, lifetimeClaimedCC: 0 }),
      recordOutbound: async () => undefined,
      recordClaimedHighWater: async () => undefined,
    },
    ...extra,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
  return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
}

const result = (o: Record<string, unknown> = {}) => ({
  claimed: 1,
  updateIds: ["u1"],
  skippedExpired: 0,
  failed: [],
  skippedUntrusted: [],
  skippedByCaller: 0,
  ...o,
});
const skip = async (): Promise<boolean> => true;

beforeEach(() => {
  seen.claimArgs.length = 0;
  seen.executeOpts.length = 0;
  claimResult = result();
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 404 }));
});

describe("claim without claimSkip: today's call and text", () => {
  it("calls claimAll with exactly two arguments", async () => {
    const r = await call("claim", {});
    expect(seen.claimArgs).toHaveLength(1);
    expect(seen.claimArgs[0]).toHaveLength(2);
    expect(seen.claimArgs[0]![1]).toBe(WALLET);
    expect(r).toEqual({ text: "claimed 1 transfer(s); balance now 701.5 CC", isError: false });
  });

  it("says nothing about offers left for the service, whatever claimAll counts", async () => {
    claimResult = result({ skippedByCaller: 2, skippedExpired: 1 });
    expect(await call("claim", {})).toEqual({
      text: "claimed 1 transfer(s); balance now 701.5 CC — 1 expired (skipped)",
      isError: false,
    });
  });
});

describe("claim with claimSkip", () => {
  it("passes it to claimAll as skip, and nothing else", async () => {
    await call("claim", {}, { claimSkip: skip });
    expect(seen.claimArgs).toHaveLength(1);
    expect(seen.claimArgs[0]).toHaveLength(3);
    expect(seen.claimArgs[0]![2]).toStrictEqual({ skip });
    expect((seen.claimArgs[0]![2] as { skip: unknown }).skip).toBe(skip);
  });

  it("adds the clause when it left offers for the service", async () => {
    claimResult = result({ skippedByCaller: 2 });
    expect(await call("claim", {}, { claimSkip: skip })).toEqual({
      text: "claimed 1 transfer(s); balance now 701.5 CC — 2 offer(s) left for the service to accept or return",
      isError: false,
    });
    claimResult = result({ claimed: 0, updateIds: [], skippedByCaller: 1 });
    expect(await call("claim", {}, { claimSkip: skip })).toEqual({
      text: "nothing to claim; balance 701.5 CC — 1 offer(s) left for the service to accept or return",
      isError: false,
    });
  });

  it("and not when it left none", async () => {
    claimResult = result({ skippedByCaller: 0 });
    expect(await call("claim", {}, { claimSkip: skip })).toEqual({
      text: "claimed 1 transfer(s); balance now 701.5 CC",
      isError: false,
    });
  });

  it("places it after the other skipped rows and before the failures", async () => {
    claimResult = result({
      claimed: 0,
      updateIds: [],
      skippedExpired: 1,
      skippedUntrusted: [{ cid: "00eurx", admin: "some-registrar::1220beef" }],
      failed: [{ cid: "00abcdef0123456789", error: "relay 502" }],
      skippedByCaller: 3,
    });
    expect(await call("claim", {}, { claimSkip: skip })).toEqual({
      text:
        "claim: every attempted accept failed — nothing was claimed — 1 expired (skipped); " +
        "1 offer(s) of an untrusted-registrar token skipped (some-registrar::1220beef); " +
        "3 offer(s) left for the service to accept or return; 1 failed: 00abcdef0123… relay 502",
      isError: true,
    });
  });
});

describe("swap passes claimSkip on to executeSwap", () => {
  const swapArgs = { in: "CC", out: "USDCx", amount: "60", direct: true };

  it("with it", async () => {
    const r = await call("swap", swapArgs, { claimSkip: skip });
    expect(r.isError).toBe(false);
    expect(seen.executeOpts).toHaveLength(1);
    expect(seen.executeOpts[0]!["claimSkip"]).toBe(skip);
  });

  it("without it, no claimSkip key at all", async () => {
    for (const extra of [{}, { claimSkip: undefined }]) {
      seen.executeOpts.length = 0;
      const r = await call("swap", swapArgs, extra);
      expect(r.isError).toBe(false);
      expect(seen.executeOpts).toHaveLength(1);
      expect(Object.keys(seen.executeOpts[0]!)).toEqual(["amount", "ticket", "apiKey", "waitForOutput", "wallet", "relay", "poolCcStatus", "onInputSend"]);
    }
  });
});

const DSO_MAINNET = "DSO::1220b1431ef217342db44d516bb9befde802be7d8899637d290895fa58880f19accc";
const later = () => new Date(Date.now() + 3_600_000).toISOString();
const ccRow = (cid: string, sender = "stranger::1220aa") =>
  ({ cid, sender, amount: "1.5", instrumentId: { admin: DSO_MAINNET, id: "Amulet" }, executeBefore: later() });

/** A relay that answers get_balance's two reads and records every request. */
function balanceRelay(pending: unknown[] | Error) {
  const requests: string[] = [];
  const relay = {
    balance: async (party: string) => {
      requests.push(`balance ${party}`);
      return { cc: "701.5", amulet: 1 };
    },
    pending: async (party: string) => {
      requests.push(`pending ${party}`);
      if (pending instanceof Error) throw pending;
      return { party, pending };
    },
  };
  return { relayFor: () => relay as never, requests };
}

describe("get_balance without claimSkip: today's bytes and relay requests (F1)", () => {
  it("counts every claimable offer in the hint and makes the two reads it always made", async () => {
    const { relayFor, requests } = balanceRelay([
      ccRow("00a"),
      ccRow("00b", "payer::1220bb"),
      { ...ccRow("00c"), executeBefore: "2020-01-01T00:00:00Z" },
    ]);
    expect(await call("get_balance", {}, { relayFor })).toEqual({
      text: `701.5 CC (1 amulet) for ${WALLET.party}; 2 incoming transfers waiting — call \`claim\` to accept`,
      isError: false,
    });
    expect(requests).toEqual([`balance ${WALLET.party}`, `pending ${WALLET.party}`]);
  });

  it("C3: reads the clock once after the pending list, as today, however many offers wait", async () => {
    const reads: number[] = [];
    for (const n of [1, 25]) {
      const rows = Array.from({ length: n }, (_, i) => ccRow(`r${i}`));
      let afterPending = false;
      let read = 0;
      const relay = {
        balance: async () => ({ cc: "701.5", amulet: 1 }),
        pending: async (party: string) => {
          afterPending = true;
          return { party, pending: rows };
        },
      };
      const realNow = Date.now.bind(Date);
      const spy = vi.spyOn(Date, "now").mockImplementation(() => {
        if (afterPending) read += 1;
        return realNow();
      });
      // The bound's monotonic clock is read only with a claimSkip.
      const realPerf = performance.now.bind(performance);
      const perf = vi.spyOn(performance, "now").mockImplementation(() => {
        if (afterPending) read += 100;
        return realPerf();
      });
      try {
        expect((await call("get_balance", {}, { relayFor: () => relay as never })).text).toBe(
          `701.5 CC (1 amulet) for ${WALLET.party}; ${n} incoming transfer${n === 1 ? "" : "s"} waiting — call \`claim\` to accept`
        );
      } finally {
        spy.mockRestore();
        perf.mockRestore();
      }
      reads.push(read);
    }
    expect(reads).toEqual([1, 1]);
  });
});

describe("get_balance with claimSkip (S5): the hint counts only what claim takes", () => {
  it("asks it about each claimable row; the rows it leaves are told in claim's words", async () => {
    const asked: string[] = [];
    const skipRows = new Set(["00b", "00d"]);
    const claimSkip = async (p: { cid: string }) => {
      asked.push(p.cid);
      return skipRows.has(p.cid);
    };
    const { relayFor, requests } = balanceRelay([
      ccRow("00a"),
      ccRow("00b", "payer::1220bb"),
      { ...ccRow("00c"), executeBefore: "2020-01-01T00:00:00Z" },
      ccRow("00d", "denied::1220dd"),
      { ...ccRow("00e"), instrumentId: { admin: "reg::1220unknown", id: "TOK" } },
    ]);
    expect(await call("get_balance", {}, { relayFor, claimSkip })).toEqual({
      text:
        `701.5 CC (1 amulet) for ${WALLET.party}; 1 incoming transfer waiting — call \`claim\` to accept; ` +
        "2 offer(s) left for the service to accept or return",
      isError: false,
    });
    // Only the claimable rows (00c expired, 00e an unanchored token): the reads it made are today's.
    expect(asked).toEqual(["00a", "00b", "00d"]);
    expect(requests).toEqual([`balance ${WALLET.party}`, `pending ${WALLET.party}`]);
    expect(seen.claimArgs).toEqual([]);
  });

  it("when it leaves every row there is no call to claim, only the rows left", async () => {
    const { relayFor } = balanceRelay([ccRow("00a"), ccRow("00b")]);
    expect((await call("get_balance", {}, { relayFor, claimSkip: skip })).text).toBe(
      `701.5 CC (1 amulet) for ${WALLET.party}; 2 offer(s) left for the service to accept or return`
    );
  });

  it("a check that fails, or answers anything but false, counts its row as left", async () => {
    const { relayFor } = balanceRelay([ccRow("00a"), ccRow("00b"), ccRow("00c"), ccRow("00d")]);
    const claimSkip = async (p: { cid: string }): Promise<boolean> => {
      if (p.cid === "00a") throw new Error("db down");
      if (p.cid === "00b") return undefined as unknown as boolean;
      return p.cid === "00c";
    };
    expect((await call("get_balance", {}, { relayFor, claimSkip })).text).toBe(
      `701.5 CC (1 amulet) for ${WALLET.party}; 1 incoming transfer waiting — call \`claim\` to accept; ` +
        "3 offer(s) left for the service to accept or return"
    );
  });

  it("asks about 20 rows at most; the rows past the 20th count as waiting, as before", async () => {
    const rows = Array.from({ length: 25 }, (_, i) => ccRow(`r${String(i).padStart(2, "0")}`));
    const asked: string[] = [];
    const claimSkip = async (p: { cid: string }) => {
      asked.push(p.cid);
      return true;
    };
    const { relayFor } = balanceRelay(rows);
    expect((await call("get_balance", {}, { relayFor, claimSkip })).text).toBe(
      `701.5 CC (1 amulet) for ${WALLET.party}; 5 incoming transfers waiting — call \`claim\` to accept; ` +
        "20 offer(s) left for the service to accept or return"
    );
    expect(asked).toEqual(rows.slice(0, 20).map((r) => r.cid));
  });

  it("C3: stops asking 2 s after it began; the check in flight is awaited, and the rows not asked count as waiting", async () => {
    const rows = Array.from({ length: 10 }, (_, i) => ccRow(`r${i}`));
    const run = async (checkMs: number) => {
      // The bound reads the monotonic clock; here it moves only inside the checks. It starts on a whole millisecond,
      // so the steps add up exactly: from a start with a fraction, two steps of 1000 can come to 1999.999… .
      let clock = Math.ceil(performance.now());
      const asked: string[] = [];
      const claimSkip = async (p: { cid: string }) => {
        asked.push(p.cid);
        clock += checkMs;
        return true;
      };
      const { relayFor, requests } = balanceRelay(rows);
      const spy = vi.spyOn(performance, "now").mockImplementation(() => clock);
      try {
        const { text } = await call("get_balance", {}, { relayFor, claimSkip });
        return { text, asked, requests };
      } finally {
        spy.mockRestore();
      }
    };
    const line = (live: number, left: number) =>
      `701.5 CC (1 amulet) for ${WALLET.party}; ${live} incoming transfers waiting — call \`claim\` to accept; ` +
      `${left} offer(s) left for the service to accept or return`;
    // Asked at 0, 0.7 and 1.4 s; the third check ends at 2.1 s and its answer counts; no fourth is asked.
    expect(await run(700)).toEqual({ text: line(7, 3), asked: ["r0", "r1", "r2"],
      requests: [`balance ${WALLET.party}`, `pending ${WALLET.party}`] });
    // At 2 s exactly it asks no more.
    expect((await run(1000)).asked).toEqual(["r0", "r1"]);
    // One check that takes 5 s is awaited to its end, and nothing more is asked.
    expect(await run(5000)).toMatchObject({ text: line(9, 1), asked: ["r0"] });
  });

  it("C3: the 2 s are elapsed time: a wall clock set back an hour while it asks does not keep it asking", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => ccRow(`j${i}`));
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    let back = 0;
    const realNow = Date.now.bind(Date);
    const spy = vi.spyOn(Date, "now").mockImplementation(() => realNow() - back);
    const asked: string[] = [];
    try {
      const { text } = await call("get_balance", {}, {
        relayFor: balanceRelay(rows).relayFor,
        claimSkip: async (p: { cid: string }) => {
          asked.push(p.cid);
          // An NTP step, a VM resumed from a pause, `date -s`: the wall clock goes back during the first check.
          if (asked.length === 1) back = 3_600_000;
          await wait(250);
          return true;
        },
      });
      // Checks of 250 ms each: at most 9 begin within 2 s (8 unless a timer fires early), never all 20.
      expect(asked.length).toBeGreaterThanOrEqual(1);
      expect(asked.length).toBeLessThanOrEqual(9);
      expect(text).toBe(
        `701.5 CC (1 amulet) for ${WALLET.party}; ${20 - asked.length} incoming transfers waiting — call \`claim\` to accept; ` +
          `${asked.length} offer(s) left for the service to accept or return`
      );
    } finally {
      spy.mockRestore();
    }
  }, 20_000);

  it("whatever fails, the balance line stands: a pending list that cannot be read asks nothing", async () => {
    const asked: string[] = [];
    const claimSkip = async (p: { cid: string }) => {
      asked.push(p.cid);
      return true;
    };
    const { relayFor } = balanceRelay(new Error("relay 502"));
    expect((await call("get_balance", {}, { relayFor, claimSkip })).text).toBe(`701.5 CC (1 amulet) for ${WALLET.party}`);
    expect(asked).toEqual([]);
  });
});
