import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readLedger } from "./policy.js";
import type * as AgentWallet from "@ftptech/canton-agent-wallet";

/** What the mocked setup does, step by step: a leg starting, a leg committing, or how it fails. */
type Step = { funding: string } | { funded: string } | "unknown" | "refused";
let steps: Step[] = [];
let setupCalls = 0;

vi.mock("@ftptech/canton-agent-wallet", async (importOriginal) => {
  const actual = await importOriginal<typeof AgentWallet>();
  const wallet = { party: "agent::1220aaa", relayUrl: "https://relay.test", network: "canton:mainnet" };
  const pool = {
    ammId: "amm-1",
    instruments: { CC: { admin: "DSO::1220dso", id: "Amulet" }, USDCx: { admin: "usdcx::1220usd", id: "USDCx" } },
    amm: { templateId: "t:A:Amm", contractId: "amm", createdEventBlob: "", synchronizerId: "s" },
    ammRules: { templateId: "t:A:AmmRules", contractId: "rules", createdEventBlob: "", synchronizerId: "s" },
  };
  return {
    ...actual,
    ensureWallet: async () => wallet,
    loadWallet: () => wallet,
    saveWallet: () => undefined,
    RelayClient: class {
      async balance() {
        return { cc: "100", amulet: 1 };
      }
    },
    resolveTrustedDsoParty: () => "DSO::1220dso",
    loadTcPool: async () => pool,
    tcQuote: async () => 1,
    tcSetup: async (
      _ctx: unknown,
      _pool: unknown,
      fund: Record<string, string>,
      hooks: { onFunding?: (s: string) => void; onFunded?: (s: string, a: string) => Promise<void> | void }
    ) => {
      setupCalls += 1;
      for (const step of steps) {
        if (step === "unknown") throw new actual.RelayHttpError("relay POST /v1/wallet/submit/execute -> 503 {}", 503, {}, true);
        if (step === "refused") throw new Error("tradecraft: not enough unlocked USDCx to fund 1 (have 0)");
        if ("funding" in step) hooks.onFunding?.(step.funding);
        else await hooks.onFunded?.(step.funded, fund[step.funded]!);
      }
      return {
        batcher: { created: false },
        allocations: { CC: { created: true, funding: fund["CC"] ?? "0" }, USDCx: { created: true, funding: fund["USDCx"] ?? "0" } },
      };
    },
  };
});

const { createServer } = await import("./server.js");

describe("tradecraft_queued_setup books the CC it committed, or may have", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "x402mcp-tc-setup-"));
    setupCalls = 0;
  });

  const run = async (fund: Record<string, string>): Promise<{ text: string; isError: boolean }> => {
    const server = createServer({
      relayUrl: "https://relay.test",
      home,
      network: "canton:mainnet",
      policy: { allowDomains: "*", fundedCeiling: false, dailyCap: 10, maxPerTx: 10 },
    } as never);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([server.connect(b), client.connect(a)]);
    const r = (await client.callTool({ name: "tradecraft_queued_setup", arguments: { pair: "CC/USDCx", fund } })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
  };
  const spent = () => readLedger(home, Date.now()).spentTodayCC;

  it("books a CC leg that committed before a later leg failed, and the cap then holds", async () => {
    steps = [{ funding: "CC" }, { funded: "CC" }, { funding: "USDCx" }, "refused"];
    expect((await run({ CC: "10", USDCx: "1" })).isError).toBe(true);
    expect(spent()).toBe(10);
    expect((await run({ CC: "10", USDCx: "1" })).text).toMatch(/would exceed the daily cap of 10 CC \(already spent 10 today\)/);
    expect(setupCalls).toBe(1);
  });

  it("books the CC leg whose outcome is unknown", async () => {
    steps = [{ funding: "CC" }, "unknown"];
    expect((await run({ CC: "10" })).isError).toBe(true);
    expect(spent()).toBe(10);
  });

  it("books nothing for an unknown outcome before any leg (the batcher) or on a token leg before the CC one", async () => {
    for (const s of [["unknown"], [{ funding: "USDCx" }, "unknown"]] as Step[][]) {
      steps = s;
      expect((await run({ CC: "10", USDCx: "1" })).isError).toBe(true);
      expect(spent()).toBe(0);
    }
  });

  it("books the committed CC leg once when a token leg after it has an unknown outcome", async () => {
    steps = [{ funding: "CC" }, { funded: "CC" }, { funding: "USDCx" }, "unknown"];
    expect((await run({ CC: "10", USDCx: "1" })).isError).toBe(true);
    expect(spent()).toBe(10);
  });

  it("books nothing for a setup refused before anything committed", async () => {
    steps = ["refused"];
    expect((await run({ CC: "10" })).isError).toBe(true);
    expect(spent()).toBe(0);
  });

  it("books a successful setup's CC once", async () => {
    steps = [{ funding: "CC" }, { funded: "CC" }, { funding: "USDCx" }, { funded: "USDCx" }];
    expect((await run({ CC: "10", USDCx: "1" })).isError).toBe(false);
    expect(spent()).toBe(10);
  });
});
