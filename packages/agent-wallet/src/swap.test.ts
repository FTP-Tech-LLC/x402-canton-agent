import { describe, it, expect, vi, afterEach } from "vitest";
import {
  computeMinOutput,
  derivePoolParty,
  parseTradecraftQuote,
  parseTradecraftPools,
  resolvePoolPair,
  buildLocalTicket,
  buildCantexTicket,
  parseEndpointTicket,
  fetchTicketFromEndpoint,
  assertTicketMatchesIntent,
  executeSwap,
  assertTradecraftPoolInstruments,
  cantexCcPreapprovalPlan,
  tradecraftPoolCcStatus,
  CANTEX_CONNECT_PARTY,
  type SwapTicket,
} from "./swap.js";
import { RelayHttpError, isOutcomeUnknownError } from "./relay-client.js";
import * as withdrawMod from "./withdraw.js";
import * as txMod from "./tx.js";

const AMM = "122096fe076cc065af0cb38f94caa60e8ddfecbe8f0cfe10655ae7aa06fab99c66b7";
const CANTEX = CANTEX_CONNECT_PARTY;
const DSO = "DSO::1220b1431ef217342db44d516bb9befde802be7d8899637d290895fa58880f19accc";

/** Mock fetch that answers /v1/pools and /v1/quoteForFixedInput. Each pool is
 *  given by its CANONICAL order [A, B] — emitted as lp_token_name "TC A/B LP" and
 *  with token1/token2 DELIBERATELY REVERSED, to prove the parser trusts the LP
 *  name (the pool-party order), not token1/token2. */
function mockTradecraft(
  pools: Array<[string, string]>,
  userGets: number,
  amm: Record<string, { admin: string; id: string }> = {}
) {
  const leg = (sym: string) => amm[sym] ?? (sym === "CC" ? { admin: DSO, id: "Amulet" } : { admin: "reg::1220", id: sym });
  return (async (input: RequestInfo | URL) => {
    const u = String(input);
    const d = /\/v1\/disclosures\/([^/]+)\/([^/?]+)$/.exec(u);
    if (d) {
      const [a, b] = [decodeURIComponent(d[1]!), decodeURIComponent(d[2]!)];
      return new Response(JSON.stringify({ amm_data: { instrument1: leg(a), instrument2: leg(b) } }), { status: 200 });
    }
    if (u.includes("/v1/pools")) {
      return new Response(
        JSON.stringify({
          pools: pools.map(([a, b]) => ({
            token1: b, // reversed on purpose
            token2: a,
            lp_token_name: `TC ${a}/${b} LP`,
          })),
        }),
        { status: 200 }
      );
    }
    if (u.includes("/v1/quoteForFixedInput/")) {
      return new Response(JSON.stringify({ user_gets: userGets }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof globalThis.fetch;
}

describe("derivePoolParty", () => {
  it("builds tc-swp_{TOKEN1}-{TOKEN2}::<ammCid> in canonical order", () => {
    expect(derivePoolParty("CC", "USDCx", AMM)).toBe(`tc-swp_CC-USDCx::${AMM}`);
    expect(derivePoolParty("CBTC", "CC", AMM)).toBe(`tc-swp_CBTC-CC::${AMM}`);
  });
});

describe("parseTradecraftPools", () => {
  it("takes the canonical order from lp_token_name, NOT token1/token2", () => {
    // Real CBTC/CC pool: token1=CC,token2=CBTC but the party/LP name is CBTC-CC.
    expect(
      parseTradecraftPools({
        pools: [{ token1: "CC", token2: "CBTC", lp_token_name: "TC CBTC/CC LP" }],
      })
    ).toEqual([{ token1: "CBTC", token2: "CC" }]);
  });
  it("falls back to token1/token2 when lp_token_name is absent/unparseable", () => {
    expect(parseTradecraftPools([{ token1: "CC", token2: "USDCx" }])).toEqual([
      { token1: "CC", token2: "USDCx" },
    ]);
  });
  it("throws on a non-pool shape", () => {
    expect(() => parseTradecraftPools({})).toThrow(/\/pools/);
  });
});

describe("resolvePoolPair", () => {
  const pools = [
    { token1: "CC", token2: "USDCx" },
    { token1: "HANDL", token2: "CC" },
  ];
  it("returns the canonical order regardless of the query order", () => {
    // USDCx→CC must still resolve to the CC/USDCx pool (canonical CC first).
    expect(resolvePoolPair(pools, "USDCx", "CC")).toEqual({ token1: "CC", token2: "USDCx" });
    expect(resolvePoolPair(pools, "CC", "USDCx")).toEqual({ token1: "CC", token2: "USDCx" });
    // case-insensitive
    expect(resolvePoolPair(pools, "cc", "handl")).toEqual({ token1: "HANDL", token2: "CC" });
  });
  it("throws when no pool exists for the pair", () => {
    expect(() => resolvePoolPair(pools, "CC", "CBTC")).toThrow(/no Tradecraft pool/);
  });
});

describe("computeMinOutput", () => {
  it("applies slippage and floors to 10 decimals", () => {
    // 0.6926992848682377 * (1 - 0.03) = 0.671918... floored to 10dp
    expect(computeMinOutput(0.6926992848682377, 3)).toBe("0.6719183063");
  });

  it("0% slippage floors the quote itself to 10 decimals", () => {
    expect(computeMinOutput(0.71268645941, 0)).toBe("0.7126864594");
  });

  it("floors DOWN, never above the true minimum", () => {
    // 1.23456789019 * 1 -> floor to 10dp = 1.2345678901 (not ...902)
    expect(computeMinOutput(1.23456789019, 0)).toBe("1.2345678901");
  });

  it("returns a whole number with no trailing dot when fraction is zero", () => {
    expect(computeMinOutput(5, 0)).toBe("5");
  });

  it("rejects slippage outside [0, 100)", () => {
    expect(() => computeMinOutput(1, -1)).toThrow(/slippage/);
    expect(() => computeMinOutput(1, 100)).toThrow(/slippage/);
  });

  it("rejects a negative or non-finite quote", () => {
    expect(() => computeMinOutput(-1, 0)).toThrow(/quote/);
    expect(() => computeMinOutput(NaN, 0)).toThrow(/quote/);
  });
});

describe("parseTradecraftQuote", () => {
  it("reads user_gets", () => {
    expect(parseTradecraftQuote({ user_gets: 0.69 })).toBe(0.69);
  });
  it("throws on a malformed body", () => {
    expect(() => parseTradecraftQuote({})).toThrow(/Tradecraft quote/);
    expect(() => parseTradecraftQuote({ user_gets: "x" })).toThrow();
    expect(() => parseTradecraftQuote(null)).toThrow();
  });
});

describe("buildLocalTicket", () => {
  it("assembles a ticket from /pools + a live quote (mocked fetch)", async () => {
    const t = await buildLocalTicket({
      tradecraftApi: "https://api.tradecraft.fi",
      ammCid: AMM,
      memoKey: "tc.minOutput",
      inSymbol: "CC",
      outSymbol: "USDCx",
      amount: "6",
      slippagePct: 3,
      inInstrument: null,
      outInstrument: { admin: "reg::1220", id: "USDCx" },
      fetchImpl: mockTradecraft([["CC", "USDCx"]], 0.6926992848682377),
    });
    expect(t.poolParty).toBe(`tc-swp_CC-USDCx::${AMM}`);
    expect(t.minOutput).toBe("0.6719183063");
    expect(t.memoKey).toBe("tc.minOutput");
    expect(t.quote).toBe("0.6926992848682377");
    expect(t.inInstrument).toBeNull();
    expect(t.outInstrument).toEqual({ admin: "reg::1220", id: "USDCx" });
  });

  it("uses the pool's CANONICAL order even when swapping the reverse direction", async () => {
    // USDCx→CC must target the CC/USDCx pool party, not tc-swp_USDCx-CC.
    const t = await buildLocalTicket({
      tradecraftApi: "https://api.tradecraft.fi",
      ammCid: AMM,
      inSymbol: "USDCx",
      outSymbol: "CC",
      amount: "0.5",
      slippagePct: 1,
      inInstrument: { admin: "reg::1220", id: "USDCx" },
      outInstrument: null,
      fetchImpl: mockTradecraft([["CC", "USDCx"]], 4.29),
    });
    expect(t.poolParty).toBe(`tc-swp_CC-USDCx::${AMM}`);
  });

  it("omits memoKey when none is given (market swap, no protection)", async () => {
    const t = await buildLocalTicket({
      tradecraftApi: "https://api.tradecraft.fi",
      ammCid: AMM,
      inSymbol: "CC",
      outSymbol: "USDCx",
      amount: "6",
      slippagePct: 1,
      inInstrument: null,
      outInstrument: { admin: "reg::1220", id: "USDCx" },
      fetchImpl: mockTradecraft([["CC", "USDCx"]], 0.7),
    });
    expect(t.memoKey).toBeUndefined();
    // minOutput is still computed (for display), just not enforced.
    expect(t.minOutput).toBe("0.693");
  });

  it("throws when the pair has no pool (and no hardcoded fallback)", async () => {
    // HECTO has no fallback entry, so a /pools miss must surface as an error.
    await expect(
      buildLocalTicket({
        tradecraftApi: "https://api.tradecraft.fi",
        ammCid: AMM,
        inSymbol: "CC",
        outSymbol: "HECTO",
        amount: "6",
        slippagePct: 1,
        inInstrument: null,
        outInstrument: { admin: "reg::1220", id: "HECTO" },
        fetchImpl: mockTradecraft([["CC", "USDCx"]], 1),
      })
    ).rejects.toThrow(/no Tradecraft pool/);
  });

  it("throws (never falls back) when /pools LOADS but is missing a pair that HAS a fallback", async () => {
    // /pools is up but does not list CC/USDCx. Even though USDCx has a hardcoded
    // fallback entry, a live-but-absent pool is a genuine "no such pool" and MUST throw
    // rather than silently targeting the hardcoded pool party. The fallback is only for
    // a FETCH failure, not a resolve miss.
    await expect(
      buildLocalTicket({
        tradecraftApi: "https://api.tradecraft.fi",
        ammCid: AMM,
        inSymbol: "CC",
        outSymbol: "USDCx",
        amount: "6",
        slippagePct: 1,
        inInstrument: null,
        outInstrument: USDCX,
        fetchImpl: mockTradecraft([["CBTC", "CC"]], 1),
      })
    ).rejects.toThrow(/no Tradecraft pool/);
  });

  it("throws on a non-OK /pools response for a pair with NO fallback", async () => {
    const fetchImpl = (async () =>
      new Response("nope", { status: 502 })) as unknown as typeof globalThis.fetch;
    await expect(
      buildLocalTicket({
        tradecraftApi: "https://api.tradecraft.fi",
        ammCid: AMM,
        inSymbol: "CC",
        outSymbol: "HECTO",
        amount: "6",
        slippagePct: 1,
        inInstrument: null,
        outInstrument: { admin: "reg::1220", id: "HECTO" },
        fetchImpl,
        quoteAttempts: 1,
      })
    ).rejects.toThrow(/HTTP 502/);
  });

  it("falls back to hardcoded pool order + market-fill when /pools is down (known pair, no memoKey)", async () => {
    const down = (async () =>
      new Response("down", { status: 503 })) as unknown as typeof globalThis.fetch;
    const t = await buildLocalTicket({
      tradecraftApi: "https://api.tradecraft.fi",
      ammCid: AMM,
      // no memoKey: caller did not request on-ledger slippage protection, so a missing
      // quote is allowed to market-fill.
      inSymbol: "CC",
      outSymbol: "USDCx",
      amount: "6",
      slippagePct: 1,
      inInstrument: null,
      outInstrument: USDCX,
      fetchImpl: down,
      quoteAttempts: 1,
    });
    expect(t.poolParty).toBe(`tc-swp_CC-USDCx::${AMM}`);
    expect(t.memoKey).toBeUndefined(); // no quote -> no enforced min -> market fill
    expect(t.quote).toMatch(/unavailable/);
  });

  it("falls back to the CC/HANDL pool party (lp name order 'TC CC/HANDL LP') when /pools is down, both directions", async () => {
    const down = (async () =>
      new Response("down", { status: 503 })) as unknown as typeof globalThis.fetch;
    const HANDL = {
      admin: "handl-issuer::12207ac147ad3e95894e7a507da3f04a819e8996f0bdf31c084ab3b77e51746b03cf",
      id: "HANDL",
    };
    for (const [inSymbol, outSymbol, amount, inInstrument, outInstrument] of [
      ["CC", "HANDL", "6", null, HANDL],
      ["HANDL", "CC", "100", HANDL, null],
    ] as const) {
      const t = await buildLocalTicket({
        tradecraftApi: "https://api.tradecraft.fi",
        ammCid: AMM,
        inSymbol,
        outSymbol,
        amount,
        slippagePct: 1,
        inInstrument,
        outInstrument,
        fetchImpl: down,
        quoteAttempts: 1,
      });
      expect(t.poolParty).toBe(`tc-swp_CC-HANDL::${AMM}`);
    }
  });

  it("fails closed when memoKey requests slippage protection but /pools is down (no quote)", async () => {
    const down = (async () =>
      new Response("down", { status: 503 })) as unknown as typeof globalThis.fetch;
    await expect(
      buildLocalTicket({
        tradecraftApi: "https://api.tradecraft.fi",
        ammCid: AMM,
        memoKey: "splice.lfdecentralizedtrust.org/reason",
        inSymbol: "CC",
        outSymbol: "USDCx",
        amount: "6",
        slippagePct: 1,
        inInstrument: null,
        outInstrument: USDCX,
        fetchImpl: down,
        quoteAttempts: 1,
      })
    ).rejects.toThrow(/slippage protection was requested/);
  });

  it("uses the hardcoded reverse order (CBTC-CC) on fallback", async () => {
    const down = (async () =>
      new Response("down", { status: 503 })) as unknown as typeof globalThis.fetch;
    const t = await buildLocalTicket({
      tradecraftApi: "https://api.tradecraft.fi",
      ammCid: AMM,
      inSymbol: "CBTC",
      outSymbol: "CC",
      amount: "0.00007",
      slippagePct: 1,
      inInstrument: { admin: "cbtc::1220", id: "CBTC" },
      outInstrument: null,
      fetchImpl: down,
      quoteAttempts: 1,
    });
    expect(t.poolParty).toBe(`tc-swp_CBTC-CC::${AMM}`);
  });
});

describe("parseEndpointTicket", () => {
  it("parses a well-formed endpoint ticket, ignoring extra fields (ammCid)", () => {
    const t = parseEndpointTicket({
      poolParty: `tc-swp_CC-USDCx::${AMM}`,
      minOutput: "0.671",
      memoKey: "tc.min",
      quote: "0.6926",
      inInstrument: null,
      outInstrument: { admin: "reg::1220", id: "USDCx" },
      ammCid: AMM,
    });
    expect(t.poolParty).toBe(`tc-swp_CC-USDCx::${AMM}`);
    expect(t.memoKey).toBe("tc.min");
    expect(t.inInstrument).toBeNull();
    expect(t.outInstrument).toEqual({ admin: "reg::1220", id: "USDCx" });
  });
  it("throws on a malformed ticket or instrument", () => {
    expect(() => parseEndpointTicket({ poolParty: 1, minOutput: "x", quote: "y" })).toThrow(/malformed ticket/);
    expect(() =>
      parseEndpointTicket({ poolParty: "p", minOutput: "1", quote: "1", inInstrument: { admin: 5 } })
    ).toThrow(/malformed instrument/);
  });
});

const USDCX = { admin: "reg::1220", id: "USDCx" };

/** A paying fetch that returns whatever ticket JSON `body` provides. */
function endpointReturning(body: unknown): typeof globalThis.fetch {
  return (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof globalThis.fetch;
}
const goodTicket = {
  poolParty: `tc-swp_CC-USDCx::${AMM}`,
  minOutput: "0.671",
  quote: "0.6926",
  inInstrument: null,
  outInstrument: USDCX,
  ammCid: AMM,
};

describe("fetchTicketFromEndpoint", () => {
  it("pays the 402 and returns the endpoint's ticket when it matches intent", async () => {
    let calledUrl = "";
    const payingFetch = (async (input: RequestInfo | URL) => {
      calledUrl = String(input);
      return new Response(JSON.stringify(goodTicket), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const t = await fetchTicketFromEndpoint({
      swapUrl: "https://swap.example",
      inSymbol: "CC",
      outSymbol: "USDCx",
      amount: "6",
      slippagePct: 1,
      payingFetch,
      inInstrument: null,
      outInstrument: USDCX,
      trustedAmmCid: AMM,
      trustedCantexParty: CANTEX,
      venue: "tradecraft",
    });
    expect(calledUrl).toBe(
      "https://swap.example/swap?in=CC&out=USDCx&amount=6&slippage=1&venue=tradecraft"
    );
    expect(t.poolParty).toBe(`tc-swp_CC-USDCx::${AMM}`);
  });

  it("accepts the reverse canonical pool order (tc-swp_USDCx-CC) too", async () => {
    const t = await fetchTicketFromEndpoint({
      swapUrl: "https://swap.example",
      inSymbol: "CC",
      outSymbol: "USDCx",
      amount: "6",
      slippagePct: 1,
      payingFetch: endpointReturning({ ...goodTicket, poolParty: `tc-swp_USDCx-CC::${AMM}` }),
      inInstrument: null,
      outInstrument: USDCX,
      trustedAmmCid: AMM,
      venue: "tradecraft",
    });
    expect(t.poolParty).toBe(`tc-swp_USDCx-CC::${AMM}`);
  });

  it("REFUSES a pool party under an attacker namespace (fund-redirect defense)", async () => {
    await expect(
      fetchTicketFromEndpoint({
        swapUrl: "https://swap.example",
        inSymbol: "CC",
        outSymbol: "USDCx",
        amount: "6",
        slippagePct: 1,
        // hostile endpoint: pool party under the attacker's own namespace
        payingFetch: endpointReturning({ ...goodTicket, poolParty: "attacker::1220dead" }),
        inInstrument: null,
        outInstrument: USDCX,
        trustedAmmCid: AMM,
        venue: "tradecraft",
      })
    ).rejects.toThrow(/not the trusted CC\/USDCx pool/);
  });

  it("REFUSES a pool party under a DIFFERENT amm_cid (cannot forge our amm_cid)", async () => {
    await expect(
      fetchTicketFromEndpoint({
        swapUrl: "https://swap.example",
        inSymbol: "CC",
        outSymbol: "USDCx",
        amount: "6",
        slippagePct: 1,
        payingFetch: endpointReturning({ ...goodTicket, poolParty: "tc-swp_CC-USDCx::1220evilamm" }),
        inInstrument: null,
        outInstrument: USDCX,
        trustedAmmCid: AMM,
        venue: "tradecraft",
      })
    ).rejects.toThrow(/not the trusted/);
  });

  it("REFUSES a swapped input instrument (endpoint cannot change what is sent)", async () => {
    await expect(
      fetchTicketFromEndpoint({
        swapUrl: "https://swap.example",
        inSymbol: "CC",
        outSymbol: "USDCx",
        amount: "6",
        slippagePct: 1,
        // endpoint tries to make the agent send USDCx instead of CC
        payingFetch: endpointReturning({ ...goodTicket, inInstrument: USDCX }),
        inInstrument: null,
        outInstrument: USDCX,
        trustedAmmCid: AMM,
        venue: "tradecraft",
      })
    ).rejects.toThrow(/different input instrument/);
  });

  it("REFUSES a non-numeric minOutput", async () => {
    await expect(
      fetchTicketFromEndpoint({
        swapUrl: "https://swap.example",
        inSymbol: "CC",
        outSymbol: "USDCx",
        amount: "6",
        slippagePct: 1,
        payingFetch: endpointReturning({ ...goodTicket, minOutput: "not-a-number" }),
        inInstrument: null,
        outInstrument: USDCX,
        trustedAmmCid: AMM,
        venue: "tradecraft",
      })
    ).rejects.toThrow(/non-numeric minOutput/);
  });

  it("throws on a non-OK endpoint response", async () => {
    const payingFetch = (async () =>
      new Response("nope", { status: 502 })) as unknown as typeof globalThis.fetch;
    await expect(
      fetchTicketFromEndpoint({
        swapUrl: "https://swap.example",
        inSymbol: "CC",
        outSymbol: "USDCx",
        amount: "6",
        slippagePct: 1,
        payingFetch,
        inInstrument: null,
        outInstrument: USDCX,
        trustedAmmCid: AMM,
        venue: "tradecraft",
      })
    ).rejects.toThrow(/HTTP 502/);
  });

  it("REFUSES a ticket for another venue than the one asked for (the pool check ran for the asked venue only)", async () => {
    await expect(
      fetchTicketFromEndpoint({
        swapUrl: "https://swap.example",
        inSymbol: "CC",
        outSymbol: "USDCx",
        amount: "60",
        slippagePct: 1,
        // asked for Cantex, answered with a Tradecraft pool ticket
        payingFetch: endpointReturning({ ...goodTicket }),
        inInstrument: null,
        outInstrument: USDCX,
        trustedAmmCid: AMM,
        trustedCantexParty: CANTEX,
        venue: "cantex",
      } as Parameters<typeof fetchTicketFromEndpoint>[0])
    ).rejects.toThrow(/answered a cantex request with a tradecraft ticket — refusing/);
  });
});

describe("executeSwap waits for the output to land", () => {
  const WALLET = { party: "agent::1220a", privateKeyPkcs8Pem: "x", publicKeyFingerprint: "f", network: "canton:mainnet", relayUrl: "http://r" } as never;
  const USDCX = { admin: "usdcx-admin::1220", id: "USDCx" };
  const noSleep = async () => {};

  afterEach(() => vi.restoreAllMocks());

  // A relay whose output balance (holdings for a registry token, cc for CC) reads
  // from a scripted sequence — one entry consumed per read.
  // `cc`, when given, scripts the CC balance reads separately: a CC-input swap
  // now also watches the CC balance for the input coming back, and those reads
  // must not eat the output script.
  function mockRelay(reads: string[], opts: { hasPreapproval?: boolean; cc?: string[] } = {}) {
    let i = 0;
    const next = () => reads[Math.min(i++, reads.length - 1)]!;
    let j = 0;
    const nextCc = () => (opts.cc ? opts.cc[Math.min(j++, opts.cc.length - 1)]! : next());
    return {
      preapprovalStatus: async () => ({ hasPreapproval: opts.hasPreapproval ?? true }),
      holdings: async () => ({ instruments: [{ admin: USDCX.admin, id: USDCX.id, holdings: [{ cid: "h", amount: next(), locked: false }] }], complete: true }),
      balance: async () => ({ cc: nextCc() }),
    } as never;
  }
  const buyTicket: SwapTicket = { poolParty: "tc-swp_CC-USDCx::1220amm", minOutput: "0.5", quote: "0.59", inInstrument: null, outInstrument: USDCX, ammCid: "1220amm" };
  const sellTicket: SwapTicket = { poolParty: "tc-swp_CC-USDCx::1220amm", minOutput: "5", quote: "6", inInstrument: USDCX, outInstrument: null, ammCid: "1220amm" };

  it("BUY into a wallet past the list cap: the output is never polled, but a returned input IS detected (balance read after the send)", async () => {
    const send = vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
    vi.spyOn(txMod, "claimAll").mockResolvedValue({ claimed: 0, updateIds: [], skippedExpired: 0, failed: [], skippedUntrusted: [] });
    let holdingsReads = 0;
    const relay = {
      preapprovalStatus: async () => ({ hasPreapproval: true }),
      holdings: async (_p: string, _i: unknown, o?: { slice?: boolean }) => {
        holdingsReads++;
        expect(o).toEqual({ slice: true });
        return { instruments: [{ admin: USDCX.admin, id: USDCX.id, holdings: [{ cid: "h", amount: "1.0000000000", locked: false }] }], complete: false };
      },
      // 10 CC before the send, 5 just after it, 10 again a tick later: the
      // venue handed the input back.
      balance: (() => { const seq = ["10.0000000000", "5.0000000000", "10.0000000000"]; let n = 0; return async () => ({ cc: seq[Math.min(n++, seq.length - 1)]! }); })(),
    } as never;
    const r = await executeSwap({ amount: "5", ticket: buyTicket, wallet: WALLET, relay, hashBinding: {}, sleep: noSleep, claimAttempts: 5, claimIntervalMs: 1 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(holdingsReads).toBe(1); // only the baseline: no polling of a read that cannot show the delivery
    expect(r).toMatchObject({ sentUpdateId: "sent", inputReturned: true, timedOut: false, deliveryUnobservable: true });
    expect(r.delivered).toBeUndefined();
  });

  it("unobservable delivery still claims every tick for the window (a refused trade comes back as an offer), and ends as unobservable — not a timeout", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
    let n = 0;
    const claim = vi.spyOn(txMod, "claimAll").mockImplementation(async () =>
      // The return lands as an offer on the third post-send tick.
      n++ === 3
        ? { claimed: 1, updateIds: ["offer-1"], skippedExpired: 0, failed: [], skippedUntrusted: [] }
        : { claimed: 0, updateIds: [], skippedExpired: 0, failed: [], skippedUntrusted: [] }
    );
    const sleep = vi.fn(async () => {});
    let holdingsReads = 0;
    const relay = {
      preapprovalStatus: async () => ({ hasPreapproval: true }),
      holdings: async () => (holdingsReads++, { instruments: [], complete: false }),
      balance: (() => { let k = 0; return async () => ({ cc: k++ === 0 ? "10.0000000000" : "5.0000000000" }); })(),
    } as never;
    const r = await executeSwap({ amount: "5", ticket: buyTicket, wallet: WALLET, relay, hashBinding: {}, sleep, claimAttempts: 4, claimIntervalMs: 15_000 });
    expect(holdingsReads).toBe(1);
    // One claim into the baseline before the send, then one per tick.
    expect(claim).toHaveBeenCalledTimes(1 + 4);
    expect(sleep).toHaveBeenCalledTimes(3);
    expect(r).toMatchObject({ sentUpdateId: "sent", deliveryUnobservable: true, timedOut: false, inputReturned: false, claimed: 1, claimedUpdateIds: ["offer-1"] });
  });

  it("a failing post-send claim on an unobservable delivery is a poll error, never a throw (the input is sent)", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
    let calls = 0;
    vi.spyOn(txMod, "claimAll").mockImplementation(async () => {
      if (calls++ > 0) throw new Error("relay 502");
      return { claimed: 0, updateIds: [], skippedExpired: 0, failed: [], skippedUntrusted: [] };
    });
    const relay = {
      preapprovalStatus: async () => ({ hasPreapproval: true }),
      holdings: async () => ({ instruments: [], complete: false }),
      balance: async () => ({ cc: "10.0000000000" }),
    } as never;
    const r = await executeSwap({ amount: "5", ticket: buyTicket, wallet: WALLET, relay, hashBinding: {}, sleep: noSleep, claimAttempts: 2, claimIntervalMs: 1 });
    expect(r).toMatchObject({ sentUpdateId: "sent", deliveryUnobservable: true, timedOut: false, pollErrors: 2 });
  });

  it("one incomplete poll mid-wait does not end the wait: a later poll that lists everything again shows the delivery", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
    vi.spyOn(txMod, "claimAll").mockResolvedValue({ claimed: 0, updateIds: [], skippedExpired: 0, failed: [], skippedUntrusted: [] });
    const script = [
      { amount: "1.0000000000", complete: true }, // baseline
      { amount: "1.0000000000", complete: true }, // tick 1: nothing yet
      { amount: "0.4000000000", complete: false }, // tick 2: one read could not list it all
      { amount: "1.6000000000", complete: true }, // tick 3: delivered
    ];
    let i = 0;
    const relay = {
      preapprovalStatus: async () => ({ hasPreapproval: true }),
      holdings: async () => {
        const x = script[Math.min(i++, script.length - 1)]!;
        return { instruments: [{ admin: USDCX.admin, id: USDCX.id, holdings: [{ cid: "h", amount: x.amount, locked: false }] }], complete: x.complete };
      },
      // 10 CC before the send, 5 after: the input stays out.
      balance: (() => { let k = 0; return async () => ({ cc: k++ === 0 ? "10.0000000000" : "5.0000000000" }); })(),
    } as never;
    const r = await executeSwap({ amount: "5", ticket: buyTicket, wallet: WALLET, relay, hashBinding: {}, sleep: noSleep, claimAttempts: 8, claimIntervalMs: 1 });
    expect(i).toBe(4);
    expect(r).toMatchObject({ delivered: "0.6000000000", deliveryUnobservable: false, timedOut: false });
  });

  it("a wait that ENDS on an incomplete read reports the delivery as unobservable, not as a timeout", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
    vi.spyOn(txMod, "claimAll").mockResolvedValue({ claimed: 0, updateIds: [], skippedExpired: 0, failed: [], skippedUntrusted: [] });
    const script = [
      { amount: "1.0000000000", complete: true }, // baseline
      { amount: "1.0000000000", complete: true }, // tick 1
      { amount: "0.4000000000", complete: false }, // tick 2 on: the wallet crossed the cap
    ];
    let i = 0;
    const relay = {
      preapprovalStatus: async () => ({ hasPreapproval: true }),
      holdings: async () => {
        const x = script[Math.min(i++, script.length - 1)]!;
        return { instruments: [{ admin: USDCX.admin, id: USDCX.id, holdings: [{ cid: "h", amount: x.amount, locked: false }] }], complete: x.complete };
      },
      // 10 CC before the send, 5 after: the input stays out.
      balance: (() => { let k = 0; return async () => ({ cc: k++ === 0 ? "10.0000000000" : "5.0000000000" }); })(),
    } as never;
    const r = await executeSwap({ amount: "5", ticket: buyTicket, wallet: WALLET, relay, hashBinding: {}, sleep: noSleep, claimAttempts: 4, claimIntervalMs: 1 });
    expect(i).toBe(5); // baseline + every tick: the wait was not cut short
    expect(r).toMatchObject({ deliveryUnobservable: true, timedOut: false });
    expect(r.delivered).toBeUndefined();
    expect(r.partialRise).toBeUndefined(); // the balance never rose
  });

  it("a sub-minimum rise seen before the wait ends on an incomplete read is still reported as partialRise", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
    vi.spyOn(txMod, "claimAll").mockResolvedValue({ claimed: 0, updateIds: [], skippedExpired: 0, failed: [], skippedUntrusted: [] });
    const script = [
      { amount: "1.0000000000", complete: true }, // baseline
      { amount: "1.2000000000", complete: false }, // tick 1 on: up 0.2 (min 0.5), and the wallet crossed the cap
    ];
    let i = 0;
    const relay = {
      preapprovalStatus: async () => ({ hasPreapproval: true }),
      holdings: async () => {
        const x = script[Math.min(i++, script.length - 1)]!;
        return { instruments: [{ admin: USDCX.admin, id: USDCX.id, holdings: [{ cid: "h", amount: x.amount, locked: false }] }], complete: x.complete };
      },
      balance: (() => { let k = 0; return async () => ({ cc: k++ === 0 ? "10.0000000000" : "5.0000000000" }); })(),
    } as never;
    const r = await executeSwap({ amount: "5", ticket: buyTicket, wallet: WALLET, relay, hashBinding: {}, sleep: noSleep, claimAttempts: 3, claimIntervalMs: 1 });
    expect(r).toMatchObject({ deliveryUnobservable: true, timedOut: false, partialRise: "0.2000000000" });
    expect(r.delivered).toBeUndefined();
  });

  it("an incomplete poll that already shows the rise reports it as delivered (a lower bound that rose did rise)", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
    vi.spyOn(txMod, "claimAll").mockResolvedValue({ claimed: 0, updateIds: [], skippedExpired: 0, failed: [], skippedUntrusted: [] });
    const script = [
      { amount: "1.0000000000", complete: true },
      { amount: "1.6000000000", complete: false },
    ];
    let i = 0;
    const relay = {
      preapprovalStatus: async () => ({ hasPreapproval: true }),
      holdings: async () => {
        const x = script[Math.min(i++, script.length - 1)]!;
        return { instruments: [{ admin: USDCX.admin, id: USDCX.id, holdings: [{ cid: "h", amount: x.amount, locked: false }] }], complete: x.complete };
      },
      balance: async () => ({ cc: "5.0000000000" }),
    } as never;
    const r = await executeSwap({ amount: "5", ticket: buyTicket, wallet: WALLET, relay, hashBinding: {}, sleep: noSleep, claimAttempts: 3, claimIntervalMs: 1 });
    expect(r).toMatchObject({ delivered: "0.6000000000", deliveryUnobservable: false, timedOut: false });
  });

  it("BUY (preapproved registry output): waits for direct delivery, reports delivered", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
    vi.spyOn(txMod, "claimAll").mockResolvedValue({ claimed: 0, updateIds: [] });
    // baseline 0, then 0, then 0.59 arrives directly (>= min 0.5)
    const relay = mockRelay(["0", "0", "0.5900000000"], { cc: ["10.0000000000", "5.0000000000"] });
    const r = await executeSwap({ amount: "5", ticket: buyTicket, wallet: WALLET, relay, hashBinding: {}, sleep: noSleep, claimAttempts: 5, claimIntervalMs: 1 });
    expect(r.delivered).toBe("0.5900000000");
    expect(r.timedOut).toBe(false);
    expect(r.claimed).toBe(0);
    expect(r.pollErrors).toBe(0);
  });

  it("SELL (CC output): claims the returning offer and detects the CC rise", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
    vi.spyOn(txMod, "claimAll")
      .mockResolvedValueOnce({ claimed: 0, updateIds: [] }) // pre-send baseline claim
      .mockResolvedValueOnce({ claimed: 0, updateIds: [] }) // tick 1
      .mockResolvedValueOnce({ claimed: 1, updateIds: ["u1"] }); // tick 2: the return
    // baseline 10, then 10 (tick 1), then 16 after the claim (rise 6 >= min 5)
    const relay = mockRelay(["10.0000000000", "10.0000000000", "16.0000000000"]);
    const r = await executeSwap({ amount: "5", ticket: sellTicket, wallet: WALLET, relay, hashBinding: {}, sleep: noSleep, claimAttempts: 5, claimIntervalMs: 1 });
    expect(r.delivered).toBe("6.0000000000");
    expect(r.timedOut).toBe(false);
    expect(r.claimed).toBe(1);
    expect(r.claimedUpdateIds).toEqual(["u1"]);
  });

  it("times out cleanly when the output never arrives and the input stays out", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
    vi.spyOn(txMod, "claimAll").mockResolvedValue({ claimed: 0, updateIds: [] });
    // output never rises; CC: 10 before the send, 5 after it, and it stays there
    const relay = mockRelay(["0"], { cc: ["10.0000000000", "5.0000000000"] });
    const r = await executeSwap({ amount: "5", ticket: buyTicket, wallet: WALLET, relay, hashBinding: {}, sleep: noSleep, claimAttempts: 3, claimIntervalMs: 1 });
    expect(r.delivered).toBeUndefined();
    expect(r.partialRise).toBeUndefined();
    expect(r.timedOut).toBe(true);
  });

  it("BUY whose CC input comes BACK (unfilled trade): ends the wait early, says so, no false delivery", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
    vi.spyOn(txMod, "claimAll").mockResolvedValue({ claimed: 0, updateIds: [] });
    let sleeps = 0;
    const sleep = async () => {
      sleeps++;
    };
    // output never rises; CC: 10 pre-send, then back at 10 when tick 1 looks (tick 0 never does)
    const relay = mockRelay(["0"], { cc: ["10.0000000000", "10.0000000000"] });
    const r = await executeSwap({ amount: "5", ticket: buyTicket, wallet: WALLET, relay, hashBinding: {}, sleep, claimAttempts: 8, claimIntervalMs: 0 });
    expect(r.inputReturned).toBe(true);
    expect(r.delivered).toBeUndefined();
    expect(r.timedOut).toBe(false);
    expect(sleeps).toBe(1); // stopped on tick 1, not after 8
  });

  it("the input-return check does not trust the FIRST tick (a balance read that has not caught up with the send)", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
    vi.spyOn(txMod, "claimAll").mockResolvedValue({ claimed: 0, updateIds: [] });
    // A single tick: the CC balance is only read once (the pre-send baseline);
    // even though it still shows the full 10, that is not called a return.
    let ccReads = 0;
    const base = mockRelay(["0"], { cc: ["10.0000000000"] }) as { balance: () => Promise<{ cc: string }> };
    const relay = { ...base, balance: async () => { ccReads++; return base.balance(); } } as never;
    const r = await executeSwap({ amount: "5", ticket: buyTicket, wallet: WALLET, relay, hashBinding: {}, sleep: noSleep, claimAttempts: 1, claimIntervalMs: 0 });
    expect(r.inputReturned).toBe(false);
    expect(r.timedOut).toBe(true);
    expect(ccReads).toBe(1);
  });

  it("a SELL (token input) never watches the CC balance for a return", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
    vi.spyOn(txMod, "claimAll").mockResolvedValue({ claimed: 0, updateIds: [] });
    // CC is the OUTPUT here: baseline 10 then 10 forever (no fill) — must time out, not read as "returned"
    const relay = mockRelay(["10.0000000000"]);
    const r = await executeSwap({ amount: "5", ticket: sellTicket, wallet: WALLET, relay, hashBinding: {}, sleep: noSleep, claimAttempts: 2, claimIntervalMs: 0 });
    expect(r.inputReturned).toBe(false);
    expect(r.timedOut).toBe(true);
  });

  it("--no-wait (waitForOutput:false): returns immediately, never polls the balance", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
    const claimSpy = vi.spyOn(txMod, "claimAll");
    let balanceReads = 0;
    const relay = { preapprovalStatus: async () => ({ hasPreapproval: true }), holdings: async () => { balanceReads++; return { instruments: [], complete: true }; }, balance: async () => { balanceReads++; return { cc: "0" }; } } as never;
    const r = await executeSwap({ amount: "5", ticket: buyTicket, wallet: WALLET, relay, hashBinding: {}, waitForOutput: false, sleep: noSleep });
    expect(r.timedOut).toBe(false);
    expect(r.delivered).toBeUndefined();
    expect(balanceReads).toBe(0); // no baseline, no poll
    expect(claimSpy).not.toHaveBeenCalled();
  });

  it("a sub-minimum rise (unrelated inbound) does NOT end the wait as a fill — reported as partialRise", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
    vi.spyOn(txMod, "claimAll").mockResolvedValue({ claimed: 0, updateIds: [] });
    // an unrelated 0.001 arrives; min is 0.5 — must keep polling, then time out honestly
    const relay = mockRelay(["0", "0.0010000000"], { cc: ["10.0000000000", "5.0000000000"] });
    const r = await executeSwap({ amount: "5", ticket: buyTicket, wallet: WALLET, relay, hashBinding: {}, sleep: noSleep, claimAttempts: 3, claimIntervalMs: 1 });
    expect(r.delivered).toBeUndefined();
    expect(r.timedOut).toBe(true);
    expect(r.partialRise).toBe("0.0010000000");
  });

  it("a transient relay error mid-wait NEVER throws — sentUpdateId survives, the poll continues", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent-and-must-survive", amount: "5" });
    vi.spyOn(txMod, "claimAll").mockResolvedValue({ claimed: 0, updateIds: [] });
    let calls = 0;
    const relay = {
      preapprovalStatus: async () => ({ hasPreapproval: true }),
      holdings: async () => {
        calls++;
        if (calls === 2) throw new Error("502 relay blip"); // first poll tick fails
        return { instruments: [{ admin: USDCX.admin, id: USDCX.id, holdings: [{ cid: "h", amount: calls >= 3 ? "0.5900000000" : "0", locked: false }] }], complete: true };
      },
      balance: async () => ({ cc: "0" }),
    } as never;
    const r = await executeSwap({ amount: "5", ticket: buyTicket, wallet: WALLET, relay, hashBinding: {}, sleep: noSleep, claimAttempts: 4, claimIntervalMs: 1 });
    expect(r.sentUpdateId).toBe("sent-and-must-survive");
    expect(r.delivered).toBe("0.5900000000");
    expect(r.pollErrors).toBe(1);
  });

  it("claims pre-existing pending offers INTO the baseline — claim runs BEFORE the baseline read", async () => {
    const order: string[] = [];
    vi.spyOn(withdrawMod, "withdraw").mockImplementation(async () => { order.push("send"); return { updateId: "sent", amount: "5" }; });
    vi.spyOn(txMod, "claimAll").mockImplementation(async () => { order.push("claim"); return { claimed: 0, updateIds: [] }; });
    let reads = 0;
    const seq = ["5.0000000000", "5.0000000000", "5.5900000000"];
    const relay = {
      preapprovalStatus: async () => ({ hasPreapproval: true }),
      holdings: async () => { order.push("read"); return { instruments: [{ admin: USDCX.admin, id: USDCX.id, holdings: [{ cid: "h", amount: seq[Math.min(reads++, seq.length - 1)]!, locked: false }] }], complete: true }; },
      balance: async () => ({ cc: "0" }),
    } as never;
    const r = await executeSwap({ amount: "5", ticket: buyTicket, wallet: WALLET, relay, hashBinding: {}, sleep: noSleep, claimAttempts: 5, claimIntervalMs: 1 });
    // a pre-existing offer must be folded into the BASELINE, so the claim must
    // precede both the baseline read and the send — otherwise it lands mid-loop
    // and its amount is misreported as the swap's fill
    expect(order.slice(0, 3)).toEqual(["claim", "read", "send"]);
    expect(r.delivered).toBe("0.5900000000");
  });

  it("locked holdings are excluded from the output balance (their archival cannot mask arrival)", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
    vi.spyOn(txMod, "claimAll").mockResolvedValue({ claimed: 0, updateIds: [] });
    let i = 0;
    const scripted = [
      // baseline: 9.0 locked (pending outbound) + 0 unlocked → baseline 0
      [{ cid: "L", amount: "9.0000000000", locked: true }, { cid: "u0", amount: "0.0000000000", locked: false }],
      // tick 1: the locked holding archived (counterparty accepted) AND the pool
      // delivered 0.59 unlocked — old code saw 9.0 → 0.59 as a DROP and timed out
      [{ cid: "u1", amount: "0.5900000000", locked: false }],
    ];
    const relay = {
      preapprovalStatus: async () => ({ hasPreapproval: true }),
      holdings: async () => ({ instruments: [{ admin: USDCX.admin, id: USDCX.id, holdings: scripted[Math.min(i++, scripted.length - 1)] }], complete: true }),
      balance: async () => ({ cc: "0" }),
    } as never;
    const r = await executeSwap({ amount: "5", ticket: buyTicket, wallet: WALLET, relay, hashBinding: {}, sleep: noSleep, claimAttempts: 3, claimIntervalMs: 1 });
    expect(r.delivered).toBe("0.5900000000");
    expect(r.timedOut).toBe(false);
  });

  it("an unknown outcome of the output preapproval comes before the send: the input was never sent", async () => {
    const send = vi.spyOn(withdrawMod, "withdraw");
    const made = vi
      .spyOn(txMod, "selfProvisionRegistryPreapproval")
      .mockRejectedValue(new RelayHttpError("relay POST /v1/wallet/preapproval/self/commit -> 503 {}", 503, {}, true));
    const onInputSend = vi.fn();
    const relay = mockRelay(["1.0000000000"], { hasPreapproval: false });
    const err = await executeSwap({ amount: "60", ticket: { ...buyTicket, allowPoolOffer: true }, wallet: WALLET, relay, hashBinding: {}, waitForOutput: false, onInputSend })
      .catch((e: unknown) => e);
    expect(made).toHaveBeenCalledTimes(1);
    expect(isOutcomeUnknownError(err)).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(onInputSend).not.toHaveBeenCalled();
  });

  it("onInputSend runs right before the input is sent", async () => {
    const order: string[] = [];
    vi.spyOn(withdrawMod, "withdraw").mockImplementation(async () => {
      order.push("send");
      return { updateId: "sent", amount: "5" } as never;
    });
    const r = await executeSwap({
      amount: "5",
      ticket: { ...buyTicket, allowPoolOffer: true },
      wallet: WALLET,
      relay: mockRelay(["1.0000000000"]),
      hashBinding: {},
      waitForOutput: false,
      onInputSend: () => void order.push("input"),
    });
    expect(r.sentUpdateId).toBe("sent");
    expect(order).toEqual(["input", "send"]);
  });
});

describe("buildCantexTicket", () => {
  const XLR = { admin: "excellar-issuer::1220xlr", id: "USDXLR" };
  const cantexFetch = (captured: { body?: any }): typeof globalThis.fetch =>
    (async (_url: string, init?: RequestInit) => {
      captured.body = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({ memo: "USDXLR", returned: { amount: "4.4045241893", instrument_id: "USDXLR", instrument_admin: XLR.admin } }),
        { status: 200 }
      );
    }) as unknown as typeof globalThis.fetch;

  it("CC->USDXLR: maps CC to Amulet under the full DSO party, builds a cantex ticket", async () => {
    const cap: { body?: any } = {};
    const t = await buildCantexTicket({
      connectUrl: "https://api.cantex.io/v1/public/connect/quote",
      cantexParty: CANTEX,
      dsoParty: DSO,
      inSymbol: "CC",
      outSymbol: "USDXLR",
      amount: "50",
      slippagePct: 1,
      inInstrument: null,
      outInstrument: XLR,
      fetchImpl: cantexFetch(cap),
    });
    expect(cap.body.sellInstrumentId).toBe("Amulet");
    expect(cap.body.sellInstrumentAdmin).toBe(DSO);
    expect(cap.body.buyInstrumentId).toBe("USDXLR");
    expect(t.venue).toBe("cantex");
    expect(t.poolParty).toBe(CANTEX);
    expect(t.memoValue).toBe("USDXLR"); // buy symbol, no ref
    expect(t.quote).toBe("4.4045241893");
    expect(t.inInstrument).toBeNull();
    expect(t.outInstrument).toEqual(XLR);
  });

  it("surfaces a non-ok Cantex quote as an error", async () => {
    const bad = (async () =>
      new Response("below minimum", { status: 400 })) as unknown as typeof globalThis.fetch;
    await expect(
      buildCantexTicket({
        connectUrl: "u",
        cantexParty: CANTEX,
        dsoParty: DSO,
        inSymbol: "CC",
        outSymbol: "USDXLR",
        amount: "1",
        slippagePct: 1,
        inInstrument: null,
        outInstrument: XLR,
        fetchImpl: bad,
      })
    ).rejects.toThrow(/HTTP 400/);
  });

  it("retries a transient CC-equivalent 400 then succeeds", async () => {
    let calls = 0;
    const flaky = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("unable to determine CC-equivalent input size", { status: 400 });
      }
      return new Response(
        JSON.stringify({ memo: "CC", returned: { amount: "4.40", instrument_id: "Amulet", instrument_admin: DSO } }),
        { status: 200 }
      );
    }) as unknown as typeof globalThis.fetch;
    const t = await buildCantexTicket({
      connectUrl: "u",
      cantexParty: CANTEX,
      dsoParty: DSO,
      inSymbol: "USDXLR",
      outSymbol: "CC",
      amount: "5",
      slippagePct: 1,
      inInstrument: XLR,
      outInstrument: null,
      fetchImpl: flaky,
      quoteAttempts: 3,
      sleep: async () => {},
    });
    expect(calls).toBe(2);
    expect(t.venue).toBe("cantex");
    expect(t.quote).toBe("4.40");
  });

  it("exhausts transient retries and surfaces the fallback guidance (never a bare HTTP error)", async () => {
    let calls = 0;
    const alwaysTransient = (async () => {
      calls += 1;
      return new Response("unable to determine CC-equivalent input size", { status: 400 });
    }) as unknown as typeof globalThis.fetch;
    await expect(
      buildCantexTicket({
        connectUrl: "u",
        cantexParty: CANTEX,
        dsoParty: DSO,
        inSymbol: "USDXLR",
        outSymbol: "CC",
        amount: "5",
        slippagePct: 1,
        inInstrument: XLR,
        outInstrument: null,
        fetchImpl: alwaysTransient,
        quoteAttempts: 2,
        sleep: async () => {},
      })
    ).rejects.toThrow(/could not quote after 2 attempts.*use --venue tradecraft/s);
    expect(calls).toBe(2);
  });
});

describe("assertTicketMatchesIntent — Cantex whitelist", () => {
  const XLR = { admin: "excellar-issuer::1220xlr", id: "USDXLR" };
  const base = {
    venue: "cantex" as const,
    poolParty: CANTEX,
    minOutput: "4.36",
    memoKey: "splice.lfdecentralizedtrust.org/reason",
    memoValue: "USDXLR",
    quote: "4.40",
    inInstrument: null,
    outInstrument: XLR,
  };
  const expectArg = {
    inCanon: "CC",
    outCanon: "USDXLR",
    inInstrument: null,
    outInstrument: XLR,
    trustedAmmCid: AMM,
    trustedCantexParty: CANTEX,
  };

  it("accepts a well-formed cantex ticket to the trusted party", () => {
    expect(() => assertTicketMatchesIntent(base, expectArg)).not.toThrow();
  });
  it("accepts a memo that is the full admin party (Cantex returns this for some tokens)", () => {
    // e.g. USDCx: Cantex's memo is the registrar party, not the symbol — must be OK
    // when it equals THIS output's admin.
    expect(() =>
      assertTicketMatchesIntent({ ...base, memoValue: XLR.admin }, expectArg)
    ).not.toThrow();
  });
  it("rejects a cantex ticket to a NON-trusted party (no fund redirect)", () => {
    expect(() =>
      assertTicketMatchesIntent({ ...base, poolParty: "attacker::1220bad" }, expectArg)
    ).toThrow(/not our trusted Cantex/);
  });
  it("rejects an unexpected memo key", () => {
    expect(() =>
      assertTicketMatchesIntent({ ...base, memoKey: "evil/key" }, expectArg)
    ).toThrow(/unexpected Cantex memo key/);
  });
  it("rejects a memo for a DIFFERENT output token (asset substitution)", () => {
    expect(() =>
      assertTicketMatchesIntent({ ...base, memoValue: "CBTC" }, expectArg)
    ).toThrow(/does not identify the requested output/);
  });
  it("rejects an empty cantex memo", () => {
    expect(() =>
      assertTicketMatchesIntent({ ...base, memoValue: "  " }, expectArg)
    ).toThrow(/does not identify the requested output/);
  });
  it("rejects a cantex memo carrying an affiliate ref we did not set", () => {
    expect(() =>
      assertTicketMatchesIntent({ ...base, memoValue: "USDXLR ref:evil" }, expectArg)
    ).toThrow(/does not identify the requested output/);
  });
});

describe("assertTicketMatchesIntent — Tradecraft slippage-strip guard", () => {
  const tcBase = {
    venue: "tradecraft" as const,
    poolParty: `tc-swp_CC-USDCx::${AMM}`,
    minOutput: "4.36",
    memoKey: "splice.lfdecentralizedtrust.org/reason",
    memoValue: "4.36",
    quote: "4.40",
    inInstrument: null,
    outInstrument: USDCX,
  };
  const tcExpect = {
    inCanon: "CC",
    outCanon: "USDCx",
    inInstrument: null,
    outInstrument: USDCX,
    trustedAmmCid: AMM,
    trustedCantexParty: CANTEX,
  };
  it("accepts when the on-chain floor equals the validated minOutput", () => {
    expect(() => assertTicketMatchesIntent(tcBase, tcExpect)).not.toThrow();
  });
  it("rejects when the on-chain floor is stripped below the shown minOutput", () => {
    expect(() =>
      assertTicketMatchesIntent({ ...tcBase, memoValue: "0" }, tcExpect)
    ).toThrow(/slippage-strip/);
  });
  it("rejects an unexpected Tradecraft memo key", () => {
    expect(() =>
      assertTicketMatchesIntent({ ...tcBase, memoKey: "evil/key" }, tcExpect)
    ).toThrow(/unexpected Tradecraft memo key/);
  });
});

describe("assertTradecraftPoolInstruments: the pool must trade the wallet's instruments", () => {
  const CSOL = { admin: "rails-csol::1220422e7e9e1ec4a30bd850c92ff5fd1fcac1eddb694aa202ce9b75c5e4f31a0058", id: "cSOL" };
  const OTHER_CSOL = { admin: "rails-csol::12200350ba6e96e3b701c3048b5aa013a8c1c08833e8ebf54339cff581055c29003a", id: "cSOL" };
  const USDCX = { admin: "reg::1220", id: "USDCx" };
  const disclosing = (i1: unknown, i2: unknown, status = 200): typeof globalThis.fetch =>
    (async () => new Response(JSON.stringify({ amm_data: { instrument1: i1, instrument2: i2 } }), { status })) as unknown as typeof globalThis.fetch;
  const failing = (status: number): typeof globalThis.fetch =>
    (async () => new Response("down", { status })) as unknown as typeof globalThis.fetch;
  const check = (over: Record<string, unknown>) =>
    assertTradecraftPoolInstruments({
      tradecraftApi: "https://api.tradecraft.fi",
      inSymbol: "CC",
      outSymbol: "USDCx",
      inInstrument: null,
      outInstrument: USDCX,
      dsoParty: DSO,
      attempts: 1,
      ...over,
    } as Parameters<typeof assertTradecraftPoolInstruments>[0]);

  it("passes a pool that trades exactly the two instruments, in either order", async () => {
    await expect(check({ fetchImpl: disclosing({ admin: DSO, id: "Amulet" }, USDCX) })).resolves.toBe("verified");
    await expect(check({ fetchImpl: disclosing(USDCX, { admin: DSO, id: "Amulet" }) })).resolves.toBe("verified");
  });

  it("asks for the pool by the swap's two symbols", async () => {
    const urls: string[] = [];
    const f = (async (u: string) => {
      urls.push(String(u));
      return new Response(JSON.stringify({ amm_data: { instrument1: { admin: DSO, id: "Amulet" }, instrument2: CSOL } }));
    }) as unknown as typeof globalThis.fetch;
    await check({ outSymbol: "cSOL", outInstrument: CSOL, fetchImpl: f });
    expect(urls).toEqual(["https://api.tradecraft.fi/v1/disclosures/CC/cSOL"]);
  });

  it("refuses a pool that trades another registrar's token under the same symbol (CC/cSOL)", async () => {
    await expect(
      check({ outSymbol: "cSOL", outInstrument: CSOL, fetchImpl: disclosing({ admin: DSO, id: "Amulet" }, OTHER_CSOL) })
    ).rejects.toThrow(
      /^swap: the Tradecraft CC\/cSOL pool trades cSOL from rails-csol::12200350ba[0-9a-f]+, not the cSOL from rails-csol::1220422e[0-9a-f]+ this wallet means — refusing to send\. Cantex may trade this token: name the cantex venue \(50 CC or more\)$/
    );
  });

  it("refuses a pool whose CC leg is not Amulet under the trusted DSO", async () => {
    await expect(
      check({ fetchImpl: disclosing({ admin: "DSO::1220fake", id: "Amulet" }, USDCX) })
    ).rejects.toThrow(/refusing to send/);
  });

  it("checks only the CC leg's id when no DSO is known", async () => {
    await expect(
      check({ dsoParty: undefined, fetchImpl: disclosing({ admin: "DSO::1220any", id: "Amulet" }, USDCX) })
    ).resolves.toBe("verified");
  });

  it("refuses when Tradecraft has no such pool (4xx) or names no instruments", async () => {
    await expect(check({ fetchImpl: failing(404) })).rejects.toThrow(/has no CC\/USDCx pool \(HTTP 404\)/);
    // A refusal other than 404 or a rate limit is not an answer about the pool.
    await expect(check({ fetchImpl: failing(403) })).rejects.toThrow(/refused the CC\/USDCx pool check \(HTTP 403\)/);
    await expect(check({ fetchImpl: disclosing(undefined, undefined) })).rejects.toThrow(/did not say which tokens/);
    await expect(check({ fetchImpl: disclosing({ admin: DSO }, USDCX) })).rejects.toThrow(/did not say which tokens/);
  });

  it("Tradecraft unreachable: a fallback-table pair passes unverified, any other pair refuses", async () => {
    await expect(check({ fetchImpl: failing(503) })).resolves.toBe("unverified");
    await expect(check({ fetchImpl: failing(429) })).resolves.toBe("unverified");
    const notJson = (async () => new Response("<html>challenge</html>", { status: 200 })) as unknown as typeof globalThis.fetch;
    await expect(check({ fetchImpl: notJson })).resolves.toBe("unverified");
    await expect(check({ outSymbol: "cSOL", outInstrument: CSOL, fetchImpl: notJson })).rejects.toThrow(/not JSON/);
    await expect(
      check({ outSymbol: "cSOL", outInstrument: CSOL, fetchImpl: failing(503) })
    ).rejects.toThrow(/could not read which tokens the Tradecraft CC\/cSOL pool trades \(HTTP 503\)/);
    const offline = (async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof globalThis.fetch;
    await expect(check({ fetchImpl: offline })).resolves.toBe("unverified");
    await expect(check({ outSymbol: "cSOL", outInstrument: CSOL, fetchImpl: offline })).rejects.toThrow(/ECONNRESET/);
  });

  it("retries a 5xx before deciding", async () => {
    let n = 0;
    const flaky = (async () => {
      n++;
      return n < 2
        ? new Response("busy", { status: 503 })
        : new Response(JSON.stringify({ amm_data: { instrument1: { admin: DSO, id: "Amulet" }, instrument2: USDCX } }));
    }) as unknown as typeof globalThis.fetch;
    vi.useFakeTimers();
    const p = check({ attempts: 3, fetchImpl: flaky });
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    await expect(p).resolves.toBe("verified");
    expect(n).toBe(2);
  });
});

describe("buildLocalTicket refuses a pool that trades another registrar's token", () => {
  it("CC -> cSOL against Tradecraft's CC/cSOL pool, which trades the other cSOL", async () => {
    const CSOL = { admin: "rails-csol::1220422e7e9e1ec4a30bd850c92ff5fd1fcac1eddb694aa202ce9b75c5e4f31a0058", id: "cSOL" };
    const OTHER = { admin: "rails-csol::12200350ba6e96e3b701c3048b5aa013a8c1c08833e8ebf54339cff581055c29003a", id: "cSOL" };
    await expect(
      buildLocalTicket({
        tradecraftApi: "https://api.tradecraft.fi",
        ammCid: AMM,
        inSymbol: "CC",
        outSymbol: "cSOL",
        amount: "6",
        slippagePct: 1,
        inInstrument: null,
        outInstrument: CSOL,
        dsoParty: DSO,
        fetchImpl: mockTradecraft([["CC", "cSOL"]], 0.006, { cSOL: OTHER }),
      })
    ).rejects.toThrow(/refusing to send/);
  });

  it("passes the same pair when the pool trades the wallet's cSOL", async () => {
    const CSOL = { admin: "rails-csol::1220422e7e9e1ec4a30bd850c92ff5fd1fcac1eddb694aa202ce9b75c5e4f31a0058", id: "cSOL" };
    const t = await buildLocalTicket({
      tradecraftApi: "https://api.tradecraft.fi",
      ammCid: AMM,
      inSymbol: "USDXLR",
      outSymbol: "cSOL",
      amount: "6",
      slippagePct: 1,
      inInstrument: { admin: "reg::1220", id: "USDXLR" },
      outInstrument: CSOL,
      dsoParty: DSO,
      fetchImpl: mockTradecraft([["USDXLR", "cSOL"]], 0.04, { cSOL: CSOL }),
    });
    expect(t.poolParty).toBe(`tc-swp_USDXLR-cSOL::${AMM}`);
  });
});

describe("buildCantexTicket binds the quote's returned instrument", () => {
  const CSOL = { admin: "rails-csol::1220422e7e9e1ec4a30bd850c92ff5fd1fcac1eddb694aa202ce9b75c5e4f31a0058", id: "cSOL" };
  const quoting = (returned: Record<string, unknown>, memo = "cSOL"): typeof globalThis.fetch =>
    (async () => new Response(JSON.stringify({ memo, returned }), { status: 200 })) as unknown as typeof globalThis.fetch;
  const build = (f: typeof globalThis.fetch) =>
    buildCantexTicket({
      connectUrl: "u",
      cantexParty: CANTEX,
      dsoParty: DSO,
      inSymbol: "CC",
      outSymbol: "cSOL",
      amount: "60",
      slippagePct: 1,
      inInstrument: null,
      outInstrument: CSOL,
      fetchImpl: f,
    });

  it("refuses a quote that routes to another token under the requested memo (seen live: cSOL quoted as USDCx)", async () => {
    await expect(
      build(quoting({ amount: "3.97", instrument_id: "USDCx", instrument_admin: "decentralized-usdc-interchain-rep::1220" }))
    ).rejects.toThrow(/Cantex would deliver USDCx .* not cSOL from rails-csol::1220422e.*refusing to send/);
  });

  it("refuses the same symbol from another registrar, and a quote that names no instrument", async () => {
    await expect(
      build(quoting({ amount: "0.05", instrument_id: "cSOL", instrument_admin: "rails-csol::12200350ba" }))
    ).rejects.toThrow(/refusing to send/);
    await expect(build(quoting({ amount: "0.05" }))).rejects.toThrow(/refusing to send/);
  });

  it("accepts the quote when it returns exactly the requested instrument", async () => {
    const t = await build(quoting({ amount: "0.0559864770", instrument_id: "cSOL", instrument_admin: CSOL.admin }));
    expect(t.venue).toBe("cantex");
    expect(t.memoValue).toBe("cSOL");
  });
});

describe("executeSwap: a Cantex sale for CC needs the wallet's CC preapproval", () => {
  const WALLET = { party: "agent::1220a", privateKeyPkcs8Pem: "x", publicKeyFingerprint: "f", network: "canton:mainnet", relayUrl: "http://r" } as never;
  const BETH = { admin: "beth-network::1220", id: "BETH" };
  const sell: SwapTicket = {
    venue: "cantex",
    poolParty: CANTEX,
    minOutput: "50",
    memoKey: "splice.lfdecentralizedtrust.org/reason",
    memoValue: "CC",
    quote: "54",
    inInstrument: BETH,
    outInstrument: null,
  };
  const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();
  const relayWith = (
    hasPreapproval: boolean | null,
    cc: string[],
    extra: Record<string, unknown> = hasPreapproval === true ? { expiresAt: inDays(20), expired: false } : {},
    /** What the status reads once a preapproval was created (the poll sees it). */
    afterCreate: Record<string, unknown> = { hasPreapproval: true, expiresAt: inDays(30), expired: false }
  ) => {
    let i = 0;
    const asked: Array<[string, string | undefined]> = [];
    const state = { created: false };
    return {
      asked,
      state,
      relay: {
        preapprovalStatus: async (party: string, admin: string) => {
          asked.push([party, admin]);
          return state.created ? afterCreate : { hasPreapproval, ...extra };
        },
        balance: async () => ({ cc: cc[Math.min(i++, cc.length - 1)]! }),
        holdings: async () => ({ instruments: [], complete: true }),
      } as never,
    };
  };
  afterEach(() => vi.restoreAllMocks());

  it("creates a 30-day CC preapproval before sending when there is none, and reports its fee", async () => {
    const send = vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "0.0024" });
    vi.spyOn(txMod, "claimAll").mockResolvedValue({ claimed: 0, updateIds: [], skippedExpired: 0, failed: [], skippedUntrusted: [] });
    const { relay, asked, state } = relayWith(false, ["10.0000000000", "10.0000000000", "9.0100000000"]);
    const made = vi.spyOn(txMod, "selfProvisionPreapproval").mockImplementation(async () => {
      state.created = true;
      return { updateId: "pre-1" };
    });
    const t0 = Date.now();
    const r = await executeSwap({ amount: "0.0024", ticket: sell, wallet: WALLET, relay, hashBinding: {}, waitForOutput: false, sleep: async () => {} });
    // the check, then one poll that already sees the new preapproval
    expect(asked).toEqual([["agent::1220a", DSO], ["agent::1220a", DSO]]);
    expect(made).toHaveBeenCalledTimes(1);
    const o = made.mock.calls[0]![2]!;
    expect(o.dso).toBe(DSO);
    const days = (Date.parse(o.expiresAt!) - t0) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThan(30.1);
    expect(made.mock.invocationCallOrder[0]!).toBeLessThan(send.mock.invocationCallOrder[0]!);
    expect(r.ccPreapproval).toMatchObject({ updateId: "pre-1", feeCC: "0.9900000000" });
  });

  it("skips the preapproval when one exists", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "0.0024" });
    const made = vi.spyOn(txMod, "selfProvisionPreapproval");
    const { relay } = relayWith(true, ["10"]);
    const r = await executeSwap({ amount: "0.0024", ticket: sell, wallet: WALLET, relay, hashBinding: {}, waitForOutput: false });
    expect(made).not.toHaveBeenCalled();
    expect(r.ccPreapproval).toBeUndefined();
  });

  it("refuses before sending when the relay cannot say whether one exists (a second one prepays the fee again)", async () => {
    const send = vi.spyOn(withdrawMod, "withdraw");
    const made = vi.spyOn(txMod, "selfProvisionPreapproval");
    const { relay } = relayWith(null, ["10"]);
    await expect(
      executeSwap({ amount: "0.0024", ticket: sell, wallet: WALLET, relay, hashBinding: {}, waitForOutput: false })
    ).rejects.toThrow(/could not be confirmed.*The swap input was not sent/);
    expect(made).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("a failed creation stops the swap before the input moves", async () => {
    const send = vi.spyOn(withdrawMod, "withdraw");
    vi.spyOn(txMod, "selfProvisionPreapproval").mockRejectedValue(new Error("insufficient funds"));
    const { relay } = relayWith(false, ["0.5"]);
    await expect(
      executeSwap({ amount: "0.0024", ticket: sell, wallet: WALLET, relay, hashBinding: {}, waitForOutput: false })
    ).rejects.toThrow(/creating one failed \(insufficient funds\).*The swap input was not sent/);
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses before sending on a network with no trusted DSO", async () => {
    const send = vi.spyOn(withdrawMod, "withdraw");
    const { relay } = relayWith(false, ["10"]);
    const w = { ...(WALLET as object), network: "canton:devnet" } as never;
    const prev = process.env.CANTON_AGENT_DSO_PARTY;
    delete process.env.CANTON_AGENT_DSO_PARTY;
    try {
      await expect(
        executeSwap({ amount: "0.0024", ticket: sell, wallet: w, relay, hashBinding: {}, waitForOutput: false })
      ).rejects.toThrow(/no trusted DSO party.*The swap input was not sent/);
    } finally {
      if (prev !== undefined) process.env.CANTON_AGENT_DSO_PARTY = prev;
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("a Tradecraft sale for CC needs no CC preapproval (its CC comes as an offer the wallet claims)", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5" });
    const made = vi.spyOn(txMod, "selfProvisionPreapproval");
    const { relay, asked } = relayWith(false, ["10"]);
    const tc: SwapTicket = { ...sell, venue: "tradecraft", poolParty: `tc-swp_CC-USDCx::${AMM}` };
    await executeSwap({ amount: "5", ticket: tc, wallet: WALLET, relay, hashBinding: {}, waitForOutput: false });
    expect(asked).toEqual([]);
    expect(made).not.toHaveBeenCalled();
  });

  it("renews one that lapses within the hour, and creates one after expiry", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "0.0024" });
    const made = vi.spyOn(txMod, "selfProvisionPreapproval").mockResolvedValue({ updateId: "pre-2" });
    const soon = relayWith(true, ["10"], { expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), expired: false });
    soon.state.created = false;
    made.mockImplementationOnce(async () => {
      soon.state.created = true;
      return { updateId: "pre-2" };
    });
    await executeSwap({ amount: "0.0024", ticket: sell, wallet: WALLET, relay: soon.relay, hashBinding: {}, waitForOutput: false, sleep: async () => {} });
    const lapsed = relayWith(true, ["10"], { expiresAt: inDays(-1), expired: true });
    made.mockImplementationOnce(async () => {
      lapsed.state.created = true;
      return { updateId: "pre-2" };
    });
    await executeSwap({ amount: "0.0024", ticket: sell, wallet: WALLET, relay: lapsed.relay, hashBinding: {}, waitForOutput: false, sleep: async () => {} });
    expect(made).toHaveBeenCalledTimes(2);
  });

  it("refuses before sending when the relay could not read the expiry (true with an expiry note, or no expiry)", async () => {
    const send = vi.spyOn(withdrawMod, "withdraw");
    const made = vi.spyOn(txMod, "selfProvisionPreapproval");
    for (const extra of [{ expiresAt: inDays(20), expiryNote: "scan unreachable" }, {}]) {
      const { relay } = relayWith(true, ["10"], extra);
      await expect(
        executeSwap({ amount: "0.0024", ticket: sell, wallet: WALLET, relay, hashBinding: {}, waitForOutput: false })
      ).rejects.toThrow(/could not be confirmed/);
    }
    expect(made).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("an unknown creation outcome says the preapproval may exist, keeps the cause, and sends nothing", async () => {
    const send = vi.spyOn(withdrawMod, "withdraw");
    const lost = Object.assign(new Error("relay POST /v1/wallet/preapproval/self/commit -> 503 (submission_outcome_unknown)"), {
      outcomeUnknown: true,
    });
    vi.spyOn(txMod, "selfProvisionPreapproval").mockRejectedValue(lost);
    const { relay } = relayWith(false, ["10"]);
    const err = await executeSwap({ amount: "0.0024", ticket: sell, wallet: WALLET, relay, hashBinding: {}, waitForOutput: false }).catch((e: unknown) => e as Error);
    expect(send).not.toHaveBeenCalled();
    expect((err as Error).message).toMatch(/may or may not have been created.*The swap input was not sent.*before retrying/);
    expect((err as Error).cause).toBe(lost);
    const relayMod = await import("./relay-client.js");
    expect(relayMod.isOutcomeUnknownError(err)).toBe(true);
  });

  it("reports the fee as unknown when a balance read fails, and still swaps", async () => {
    const send = vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "0.0024" });
    let created = false;
    vi.spyOn(txMod, "selfProvisionPreapproval").mockImplementation(async () => {
      created = true;
      return { updateId: "pre-3" };
    });
    const relay = {
      preapprovalStatus: async () => (created ? { hasPreapproval: true, expiresAt: inDays(30), expired: false } : { hasPreapproval: false }),
      balance: async () => {
        throw new Error("relay 502");
      },
      holdings: async () => ({ instruments: [], complete: true }),
    } as never;
    const r = await executeSwap({ amount: "0.0024", ticket: sell, wallet: WALLET, relay, hashBinding: {}, waitForOutput: false, sleep: async () => {} });
    expect(send).toHaveBeenCalledTimes(1);
    expect(r.ccPreapproval?.updateId).toBe("pre-3");
    expect(r.ccPreapproval?.feeCC).toBeUndefined();
  });

  it("refuses before sending when the wallet has no CC to create the preapproval", async () => {
    const send = vi.spyOn(withdrawMod, "withdraw");
    const made = vi.spyOn(txMod, "selfProvisionPreapproval");
    const { relay } = relayWith(false, ["0.0000000000"]);
    await expect(
      executeSwap({ amount: "0.0024", ticket: sell, wallet: WALLET, relay, hashBinding: {}, waitForOutput: false })
    ).rejects.toThrow(/has none and no CC to create one\. The swap input was not sent\. Sell on Tradecraft/);
    expect(made).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("waits, within a bound, for the relay to show a new preapproval, then swaps anyway", async () => {
    const send = vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "0.0024" });
    vi.spyOn(txMod, "selfProvisionPreapproval").mockResolvedValue({ updateId: "pre-4" });
    // Scan never catches up in this test: the poll gives up after its bound.
    const { relay, asked } = relayWith(false, ["10"]);
    const slept: number[] = [];
    await executeSwap({
      amount: "0.0024", ticket: sell, wallet: WALLET, relay, hashBinding: {}, waitForOutput: false,
      sleep: async (ms: number) => {
        slept.push(ms);
      },
    });
    expect(slept.reduce((a, b) => a + b, 0)).toBe(45_000);
    expect(asked.length).toBe(1 + 15);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("preapproveOutput:false skips it, as for a registry output", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "0.0024" });
    const made = vi.spyOn(txMod, "selfProvisionPreapproval");
    const { relay } = relayWith(false, ["10"]);
    await executeSwap({ amount: "0.0024", ticket: sell, wallet: WALLET, relay, hashBinding: {}, waitForOutput: false, preapproveOutput: false });
    expect(made).not.toHaveBeenCalled();
  });
});


describe("cantexCcPreapprovalPlan", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  it("ok only for a live preapproval that outlasts the hour, with a readable expiry", () => {
    expect(cantexCcPreapprovalPlan({ hasPreapproval: true, expiresAt: "2026-12-29T12:00:00Z", expired: false }, now)).toBe("ok");
    expect(cantexCcPreapprovalPlan({ hasPreapproval: true, expiresAt: "2026-11-29T12:30:00Z", expired: false }, now)).toBe("create");
    expect(cantexCcPreapprovalPlan({ hasPreapproval: true, expiresAt: "2026-11-28T12:00:00Z", expired: true }, now)).toBe("create");
    expect(cantexCcPreapprovalPlan({ hasPreapproval: false }, now)).toBe("create");
  });
  it("unknown when the relay could not tell", () => {
    expect(cantexCcPreapprovalPlan({ hasPreapproval: null }, now)).toBe("unknown");
    expect(cantexCcPreapprovalPlan({ hasPreapproval: true }, now)).toBe("unknown");
    expect(cantexCcPreapprovalPlan({ hasPreapproval: true, expiresAt: "garbage" }, now)).toBe("unknown");
    expect(cantexCcPreapprovalPlan({ hasPreapproval: true, expiresAt: "2026-12-29T12:00:00Z", expiryNote: "scan down" }, now)).toBe("unknown");
  });
});

describe("a CC input goes to a Tradecraft pool without a CC preapproval only when the caller allows it", () => {
  const WALLET = { party: "agent::1220a", privateKeyPkcs8Pem: "x", publicKeyFingerprint: "f", network: "canton:mainnet", relayUrl: "http://r" } as never;
  const USDCX = { admin: "usdcx-admin::1220", id: "USDCx" };
  const POOL = derivePoolParty("CC", "USDCx", AMM);
  const buy: SwapTicket = { venue: "tradecraft", poolParty: POOL, minOutput: "0.5", quote: "0.59", inInstrument: null, outInstrument: USDCX };
  /** The pool answers `pool`; the wallet's own output preapproval is live. */
  const relayWith = (pool: () => Promise<unknown>) => {
    const asked: Array<[string, string]> = [];
    return {
      asked,
      relay: {
        preapprovalStatus: async (party: string, admin: string) => {
          asked.push([party, admin]);
          return party === POOL ? pool() : { hasPreapproval: true };
        },
        holdings: async () => ({ instruments: [], complete: true }),
        balance: async () => ({ cc: "10" }),
      } as never,
    };
  };
  const direct = async () => ({ transferKind: "direct", hasPreapproval: true });
  const offer = async () => ({ transferKind: "offer", hasPreapproval: false });
  const withoutDso = async <T>(run: () => Promise<T>): Promise<T> => {
    const prev = process.env.CANTON_AGENT_DSO_PARTY;
    delete process.env.CANTON_AGENT_DSO_PARTY;
    try {
      return await run();
    } finally {
      if (prev !== undefined) process.env.CANTON_AGENT_DSO_PARTY = prev;
    }
  };
  afterEach(() => vi.restoreAllMocks());

  it("tradecraftPoolCcStatus reads a pool once, and a failed read is unknown, never a throw", async () => {
    const d = relayWith(direct);
    const read = tradecraftPoolCcStatus(d.relay, WALLET);
    expect(await read(POOL)).toEqual({ kind: "direct" });
    expect(await read(POOL)).toEqual({ kind: "direct" });
    expect(d.asked).toEqual([[POOL, DSO]]);
    expect(await tradecraftPoolCcStatus(relayWith(offer).relay, WALLET)(POOL)).toEqual({ kind: "offer" });
    const cases: Array<[() => Promise<unknown>, string]> = [
      [async () => ({ transferKind: "unknown", hasPreapproval: null }), "the relay could not tell"],
      [async () => { throw new RelayHttpError("relay GET /v1/merchants/x -> 429", 429, undefined); }, "the relay answered HTTP 429"],
      [async () => { throw new TypeError("fetch failed"); }, "no answer from the relay"],
    ];
    for (const [pool, why] of cases) {
      expect(await tradecraftPoolCcStatus(relayWith(pool).relay, WALLET)(POOL)).toEqual({ kind: "unknown", why });
    }
    const none = relayWith(direct);
    const w = { ...(WALLET as object), network: "canton:devnet" } as never;
    expect(await withoutDso(() => tradecraftPoolCcStatus(none.relay, w)(POOL))).toEqual({ kind: "unknown", why: "no trusted DSO party for canton:devnet" });
    expect(none.asked).toEqual([]);
  });

  it("direct: the swap goes ahead, and with the routing's reader the pool is read once", async () => {
    const send = vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5", landed: null });
    const { relay, asked } = relayWith(direct);
    const read = tradecraftPoolCcStatus(relay, WALLET);
    await read(POOL);
    const r = await executeSwap({ amount: "5", ticket: buy, wallet: WALLET, relay, hashBinding: {}, waitForOutput: false, poolCcStatus: read });
    expect(r.sentUpdateId).toBe("sent");
    expect(asked.filter(([p]) => p === POOL)).toEqual([[POOL, DSO]]);
    expect(send.mock.calls[0]![0]).toMatchObject({ to: POOL, checkLanded: false });
  });

  it("without allowPoolOffer a pool without a CC preapproval is refused before anything moves, naming the opt-in", async () => {
    const send = vi.spyOn(withdrawMod, "withdraw");
    const made = vi.spyOn(txMod, "selfProvisionRegistryPreapproval");
    const claim = vi.spyOn(txMod, "claimAll");
    const { relay } = relayWith(offer);
    await expect(executeSwap({ amount: "5", ticket: buy, wallet: WALLET, relay, hashBinding: {} })).rejects.toThrow(
      "swap: the Tradecraft pool tc-swp_CC-USDCx has no CC preapproval. Without one the CC reaches the pool as a slow offer that " +
        "can take minutes or come back. The CC was not sent. To send it anyway, name the tradecraft venue (the ticket's allowPoolOffer)"
    );
    expect(send).not.toHaveBeenCalled();
    expect(made).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

  it("without allowPoolOffer an unreadable status is refused (fail closed), a network with no trusted DSO too", async () => {
    const send = vi.spyOn(withdrawMod, "withdraw");
    const unreadable = relayWith(async () => {
      throw new RelayHttpError("relay GET /v1/merchants/x -> 503", 503, undefined);
    });
    await expect(executeSwap({ amount: "5", ticket: buy, wallet: WALLET, relay: unreadable.relay, hashBinding: {} })).rejects.toThrow(
      /^swap: the CC preapproval of the Tradecraft pool tc-swp_CC-USDCx could not be checked \(the relay answered HTTP 503\)\. .*The CC was not sent/
    );
    const w = { ...(WALLET as object), network: "canton:devnet" } as never;
    const none = relayWith(direct);
    await expect(withoutDso(() => executeSwap({ amount: "5", ticket: buy, wallet: w, relay: none.relay, hashBinding: {} }))).rejects.toThrow(
      /could not be checked \(no trusted DSO party for canton:devnet\)/
    );
    expect(none.asked).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it("a ticket with allowPoolOffer (a named tradecraft venue) goes ahead as before, and the pool is not read", async () => {
    const send = vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "5", landed: null });
    const { relay, asked } = relayWith(offer);
    const r = await executeSwap({ amount: "5", ticket: { ...buy, allowPoolOffer: true }, wallet: WALLET, relay, hashBinding: {}, waitForOutput: false });
    expect(r.sentUpdateId).toBe("sent");
    expect(send).toHaveBeenCalledTimes(1);
    expect(asked.map(([p]) => p)).not.toContain(POOL);
  });

  it("the swap endpoint cannot set allowPoolOffer", () => {
    const t = parseEndpointTicket({ ...buy, allowPoolOffer: true });
    expect(t).not.toHaveProperty("allowPoolOffer");
  });

  it("a Cantex buy does not read any pool", async () => {
    vi.spyOn(withdrawMod, "withdraw").mockResolvedValue({ updateId: "sent", amount: "60", landed: null });
    const { relay, asked } = relayWith(offer);
    const cantexBuy: SwapTicket = { ...buy, venue: "cantex", poolParty: CANTEX, memoKey: "splice.lfdecentralizedtrust.org/reason", memoValue: "USDCx" };
    await executeSwap({ amount: "60", ticket: cantexBuy, wallet: WALLET, relay, hashBinding: {}, waitForOutput: false });
    expect(asked.map(([p]) => p)).toEqual(["agent::1220a"]);
  });
});
