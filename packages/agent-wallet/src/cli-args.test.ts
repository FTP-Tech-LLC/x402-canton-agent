import { describe, it, expect } from "vitest";
import {
  flag,
  boolFlag,
  intFlag,
  positionals,
  resolveNetwork,
  resolveRelayUrl,
  DEFAULT_NETWORK,
  MISSING_RELAY_HELP,
  relayUnreachable,
  withdrawAmount,
  withdrawArgsError,
  withdrawMemo,
  payArgsError,
  payRequest,
  createHint,
  TRANSFER_REASON_KEY,
  preapprovalMode,
  payLimits,
  preapprovalInstrumentId,
  amuletPreapprovalPlan,
} from "./cli-args.js";
import { isNothingPaid } from "./cross-chain.js";
import { KNOWN_INSTRUMENTS, instrumentKey } from "./registry-parties.js";
import { RelayHttpError, RelayOutcomeUnknownError } from "./relay-client.js";

describe("cli-args.flag", () => {
  it("returns the value after the flag", () => {
    expect(flag(["--relay-url", "http://x:1"], "--relay-url")).toBe(
      "http://x:1"
    );
  });
  it("returns undefined when the flag is absent", () => {
    expect(flag(["pay", "http://x"], "--relay-url")).toBeUndefined();
  });
  it("returns undefined when the flag is last with no value", () => {
    expect(flag(["pay", "--relay-url"], "--relay-url")).toBeUndefined();
  });
});

describe("cli-args.positionals", () => {
  it("strips known --flag value pairs, keeping the URL", () => {
    expect(
      positionals(["--relay-url", "http://r:1", "https://api/x"])
    ).toEqual(["https://api/x"]);
  });
  it("works when the flag comes AFTER the positional", () => {
    expect(
      positionals(["https://api/x", "--relay-url", "http://r:1"])
    ).toEqual(["https://api/x"]);
  });
  it("strips multiple flags (--relay-url and --network)", () => {
    expect(
      positionals([
        "--network",
        "canton:mainnet",
        "https://api/x",
        "--relay-url",
        "http://r:1",
      ])
    ).toEqual(["https://api/x"]);
  });
  it("leaves a plain positional list untouched", () => {
    expect(positionals(["https://api/x"])).toEqual(["https://api/x"]);
  });
  it("does not treat an unknown --foo as a value flag", () => {
    // --foo is not in VALUE_FLAGS, so it (and its 'bar') stay as positionals.
    expect(positionals(["--foo", "bar", "https://api/x"])).toEqual([
      "--foo",
      "bar",
      "https://api/x",
    ]);
  });
  it("strips the merge value flags but leaves the --dry-run / --yes boolean switches", () => {
    // --target/--batch/--max-rounds are value flags (their values must not leak as
    // positionals); --dry-run and --yes take NO value, so they are not value flags
    // and are not consumed as one (the merge command reads them via boolFlag). A
    // --yes must NOT swallow the token after it (regression: it is not a value flag).
    expect(
      positionals(["--target", "2", "--batch", "90", "--max-rounds", "5", "--dry-run", "--yes"])
    ).toEqual(["--dry-run", "--yes"]);
  });
});

describe("cli-args.boolFlag", () => {
  it("is true only when the switch is present", () => {
    expect(boolFlag(["merge", "--dry-run"], "--dry-run")).toBe(true);
    expect(boolFlag(["merge"], "--dry-run")).toBe(false);
  });
  it("reads the merge --yes cost-gate switch", () => {
    // `--yes` acknowledges the GS-traffic cost of a >20-batch whale pass. It is a
    // boolean switch (no value), read via boolFlag exactly like --dry-run.
    expect(boolFlag(["merge", "--yes"], "--yes")).toBe(true);
    expect(boolFlag(["merge"], "--yes")).toBe(false);
    expect(boolFlag(["merge", "--dry-run", "--yes"], "--yes")).toBe(true);
  });

  it("REFUSES the equals spelling instead of reading it as absent", () => {
    // `flag()` and `flagPresent()` were both taught `--name=value` after the
    // equals form on `withdraw --amount=5` meant "amount absent", i.e. sweep the
    // whole wallet. boolFlag stayed on a bare `includes()`, so the same keystroke
    // has the same shape of consequence here: `merge --dry-run=true` reads as
    // dry-run ABSENT and submits real batch transfers instead of printing a plan.
    // `preapproval --status=true` likewise runs the real preapproval.
    //
    // Refusing, rather than parsing "true"/"false", is the deliberate choice:
    // reading presence would turn `--dry-run=false` into a dry run, and reading
    // the value would turn a typo'd `--dry-run=yes` into real transfers. Both
    // guesses pick an outcome the operator did not ask for. The bare spelling is
    // the only unambiguous one, so say that.
    for (const v of ["true", "false", "yes", "1", ""]) {
      expect(() => boolFlag(["merge", `--dry-run=${v}`], "--dry-run")).toThrow(
        /--dry-run/
      );
    }
    expect(() => boolFlag(["preapproval", "--status=true"], "--status")).toThrow(
      /--status/
    );
  });

  it("does not confuse a different flag that shares a prefix", () => {
    // `--dry-run-x=1` is not `--dry-run`. A startsWith check without the `=`
    // would have thrown on it.
    expect(boolFlag(["merge", "--dry-run-x=1"], "--dry-run")).toBe(false);
    expect(boolFlag(["merge", "--dry-runner"], "--dry-run")).toBe(false);
  });
});

describe("cli-args.intFlag", () => {
  it("parses a positive integer flag value", () => {
    expect(intFlag(["--batch", "90"], "--batch")).toBe(90);
  });
  it("returns undefined when the flag is absent", () => {
    expect(intFlag(["merge"], "--batch")).toBeUndefined();
  });
  it("throws on a non-integer value", () => {
    expect(() => intFlag(["--batch", "abc"], "--batch")).toThrow(
      /--batch must be a positive integer/
    );
  });
  it("throws on a zero / negative value", () => {
    expect(() => intFlag(["--target", "0"], "--target")).toThrow(/positive integer/);
    expect(() => intFlag(["--max-rounds", "-1"], "--max-rounds")).toThrow(
      /positive integer/
    );
  });
});

describe("cli-args.resolveRelayUrl — no dead default (fail-fast)", () => {
  it("returns undefined when neither flag nor env is set", () => {
    // The whole point: there is NO built-in relay default. The caller must
    // fail fast rather than silently hitting a dead host.
    expect(resolveRelayUrl([], {})).toBeUndefined();
  });
  it("uses the --relay-url flag when present", () => {
    expect(resolveRelayUrl(["--relay-url", "http://flag:1"], {})).toBe(
      "http://flag:1"
    );
  });
  it("falls back to CANTON_AGENT_RELAY_URL env", () => {
    expect(
      resolveRelayUrl([], { CANTON_AGENT_RELAY_URL: "http://env:1" })
    ).toBe("http://env:1");
  });
  it("flag wins over env", () => {
    expect(
      resolveRelayUrl(["--relay-url", "http://flag:1"], {
        CANTON_AGENT_RELAY_URL: "http://env:1",
      })
    ).toBe("http://flag:1");
  });
  it("does NOT fall back to the old dead sslip.io testnet relay", () => {
    const r = resolveRelayUrl([], {});
    expect(r).toBeUndefined();
    expect(r ?? "").not.toContain("sslip.io");
    expect(r ?? "").not.toContain("178-105-206-80");
  });
});

describe("cli-args.resolveNetwork", () => {
  it("defaults to canton:testnet", () => {
    expect(resolveNetwork([], {})).toBe(DEFAULT_NETWORK);
    expect(DEFAULT_NETWORK).toBe("canton:testnet");
  });
  it("uses the --network flag", () => {
    expect(resolveNetwork(["--network", "canton:mainnet"], {})).toBe(
      "canton:mainnet"
    );
  });
  it("falls back to CANTON_AGENT_NETWORK env", () => {
    expect(
      resolveNetwork([], { CANTON_AGENT_NETWORK: "canton:devnet" })
    ).toBe("canton:devnet");
  });
});

describe("cli-args.MISSING_RELAY_HELP", () => {
  it("names both the flag and the env var, with the live relay endpoint", () => {
    expect(MISSING_RELAY_HELP).toContain("--relay-url");
    expect(MISSING_RELAY_HELP).toContain("CANTON_AGENT_RELAY_URL");
    expect(MISSING_RELAY_HELP).toContain("facilitator.ftptech.xyz");
  });
  it("does not point at the dead sslip relay", () => {
    expect(MISSING_RELAY_HELP).not.toContain("sslip.io");
  });
});

describe("preapproval value flags", () => {
  it("--admin / --expires-at / --operator-token take a value; --status is boolean", () => {
    const args = [
      "preapproval",
      "--admin",
      "DSO::1220",
      "--expires-at",
      "2026-10-01T00:00:00Z",
      "--operator-token",
      "op-secret",
      "--status",
    ];
    expect(flag(args, "--admin")).toBe("DSO::1220");
    expect(flag(args, "--expires-at")).toBe("2026-10-01T00:00:00Z");
    expect(flag(args, "--operator-token")).toBe("op-secret");
    expect(boolFlag(args, "--status")).toBe(true);
  });
});

/**
 * `withdraw` sends the FULL balance when --amount is omitted. The CLI used to
 * funnel the flag through a truthiness filter, so a present-but-empty value read
 * exactly like omission — and `--amount "$AMT"` with AMT unset swept the wallet.
 */
describe("withdrawAmount — present-but-empty is not absent", () => {
  it("omitted means full balance", () => {
    expect(withdrawAmount(["--to", "p"])).toEqual({ kind: "full" });
  });

  it("an explicit amount is used verbatim", () => {
    expect(withdrawAmount(["--to", "p", "--amount", "0.25"])).toEqual({
      kind: "amount",
      amount: "0.25",
    });
  });

  it("an EMPTY value is refused, never treated as a sweep", () => {
    const r = withdrawAmount(["--to", "p", "--amount", ""]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toMatch(/no value/i);
  });

  it("whitespace is refused too", () => {
    expect(withdrawAmount(["--to", "p", "--amount", "   "]).kind).toBe("error");
  });

  it("a TRAILING --amount with nothing after it is refused", () => {
    // The unquoted-unset-variable shape: argv ends with the flag itself.
    expect(withdrawAmount(["--to", "p", "--amount"]).kind).toBe("error");
  });
});

describe("withdrawArgsError: an ignored argument is not a full sweep", () => {
  it("an amount given positionally is refused, not dropped", () => {
    // Without --amount withdraw sends the FULL balance, so a dropped "5" swept it.
    const msg = withdrawArgsError(["--to", "bob::1220aa", "5"]);
    expect(msg).toMatch(/unexpected argument "5"/);
    expect(msg).toMatch(/--amount <n>/);
  });

  it("a misspelled amount flag is refused", () => {
    expect(withdrawArgsError(["--to", "bob::1220aa", "--amt", "5"])).toMatch(/unknown option --amt/);
    expect(withdrawArgsError(["--to", "bob::1220aa", "--ammount", "5"])).toMatch(/unknown option --ammount/);
    expect(withdrawArgsError(["--to", "bob::1220aa", "--amt=5"])).toMatch(/unknown option --amt\b/);
  });

  it("every option withdraw reads passes, in either spelling", () => {
    expect(withdrawArgsError(["--to", "bob::1220aa"])).toBeUndefined();
    expect(withdrawArgsError(["--to", "bob::1220aa", "--amount", "5"])).toBeUndefined();
    expect(withdrawArgsError(["--amount=5", "--to=bob::1220aa"])).toBeUndefined();
    expect(
      withdrawArgsError([
        "--to", "bob::1220aa", "--amount", "0.5", "--admin", "reg::1220bb",
        "--id", "USDCx", "--relay-url", "http://relay",
      ])
    ).toBeUndefined();
  });

  it("a flag value is not mistaken for a positional", () => {
    // "-5" after --amount is that flag's value; withdraw() judges it.
    expect(withdrawArgsError(["--to", "bob::1220aa", "--amount", "-5"])).toBeUndefined();
  });
});

/**
 * The documented default of `preapproval` is SELF-provision. The mode used to be
 * switched by `CANTON_X402_OPERATOR_TOKEN` in the ambient environment — a name
 * that everywhere else in this repo is the FACILITATOR SERVER's own secret. On
 * the facilitator host, sourcing its .env silently changed which party becomes
 * the provider and who prepays the holding fee.
 */
describe("preapprovalMode — only the flag picks the mode", () => {
  it("no flag, clean env → self-provision", () => {
    expect(preapprovalMode([], {})).toEqual({ mode: "self", ambientIgnored: false });
  });

  it("an ambient operator token does NOT switch the mode, and is reported", () => {
    expect(
      preapprovalMode([], { CANTON_X402_OPERATOR_TOKEN: "server-secret" })
    ).toEqual({ mode: "self", ambientIgnored: true });
  });

  it("the flag DOES switch it — the legacy mode stays reachable on purpose", () => {
    // DISCRIMINATOR: this is an opt-in mode, not a removed one.
    expect(
      preapprovalMode(["--operator-token", "t"], {})
    ).toEqual({ mode: "legacy", operatorToken: "t" });
  });

  it("an empty --operator-token is not an opt-in", () => {
    expect(
      preapprovalMode(["--operator-token", ""], { CANTON_X402_OPERATOR_TOKEN: "s" })
    ).toEqual({ mode: "self", ambientIgnored: true });
  });
});

describe("--flag=value is the same instruction as --flag value", () => {
  it("withdraw --amount=5 sends 5, not the whole wallet", () => {
    // The presence check was an exact `includes("--amount")`, so the equals form
    // read as "no --amount" — which on withdraw means FULL BALANCE. A user who
    // typed an amount got their wallet swept. Published command, real money.
    const r = withdrawAmount(["withdraw", "--amount=5", "--to", "x::1220a"]);
    expect(r.kind).toBe("amount");
    if (r.kind === "amount") expect(r.amount).toBe("5");
  });

  it("the spaced form still works", () => {
    const r = withdrawAmount(["withdraw", "--amount", "5"]);
    expect(r.kind).toBe("amount");
    if (r.kind === "amount") expect(r.amount).toBe("5");
  });

  it("omitting --amount entirely still means the FULL balance", () => {
    // The discriminator: the fix must not turn an intentional full sweep into
    // an error, or every honest `withdraw --to x` breaks.
    expect(withdrawAmount(["withdraw", "--to", "x::1220a"]).kind).toBe("full");
  });

  it("--amount= with nothing after it is still refused, not treated as absent", () => {
    const r = withdrawAmount(["withdraw", "--amount="]);
    expect(r.kind).toBe("error");
  });

  it("flag() reads a value flag in either spelling", () => {
    expect(flag(["--relay-url=https://f.example"], "--relay-url")).toBe("https://f.example");
    expect(flag(["--relay-url", "https://f.example"], "--relay-url")).toBe("https://f.example");
  });

  it("--asset takes a value, so the URL after it stays the first positional (the documented `pay --asset USDCx <url>` form)", () => {
    expect(positionals(["--asset", "USDCx", "https://api.example.com/data"])).toEqual([
      "https://api.example.com/data",
    ]);
    expect(flag(["--asset", "USDCx", "https://api.example.com/data"], "--asset")).toBe("USDCx");
  });
});

describe("pay --max / --pay-to", () => {
  const usdcx = KNOWN_INSTRUMENTS.USDCx!;
  it("no flags → no limits (unchanged behaviour)", () => {
    expect(payLimits(["https://x"])).toEqual({ kind: "ok" });
  });
  it("--max without --asset caps Canton Coin", () => {
    expect(payLimits(["--max", "0.5", "https://x"])).toEqual({ kind: "ok", maxPaymentValue: "0.5" });
    expect(payLimits(["--max=2", "https://x"])).toEqual({ kind: "ok", maxPaymentValue: "2" });
  });
  it("--max with a registry --asset caps THAT token, keyed admin|id", () => {
    expect(payLimits(["--asset", "usdcx", "--max", "0.1", "https://x"])).toEqual({
      kind: "ok",
      maxPaymentValueByInstrument: { [instrumentKey(usdcx.admin, usdcx.id)]: "0.1" },
    });
  });
  it("--max with a registry --asset also caps that id from registrars trusted via env", () => {
    // On testnet/devnet USDCx comes from a registrar trusted through
    // CANTON_AGENT_REGISTRY_TRUSTED_PARTIES; a cap keyed only on MainNet's
    // registrar would never apply there.
    const env = {
      CANTON_AGENT_REGISTRY_TRUSTED_PARTIES: JSON.stringify({ "testnet-usdcx::1220ab": ["op::1220cd"] }),
    };
    expect(payLimits(["--asset", "USDCx", "--max", "0.1", "u"], env)).toEqual({
      kind: "ok",
      maxPaymentValueByInstrument: {
        [instrumentKey(usdcx.admin, usdcx.id)]: "0.1",
        [instrumentKey("testnet-usdcx::1220ab", "USDCx")]: "0.1",
      },
    });
  });
  it("--max with --asset CC caps Canton Coin", () => {
    expect(payLimits(["--asset", "CC", "--max", "1", "u"])).toEqual({ kind: "ok", maxPaymentValue: "1" });
  });
  it("refuses an unknown asset, an empty, zero or non-numeric --max — never pays uncapped", () => {
    for (const a of [
      ["--asset", "NOPE", "--max", "1", "u"],
      ["--max", "", "u"],
      ["--max"],
      ["--max", "0", "u"],
      ["--max", "1e3", "u"],
      ["--max", "-1", "u"],
    ]) {
      expect(payLimits(a).kind).toBe("error");
    }
  });
  it("--pay-to pins the payee; an empty one is refused", () => {
    expect(payLimits(["--pay-to", "m::1220", "u"])).toEqual({ kind: "ok", expectedPayTo: "m::1220" });
    expect(payLimits(["--pay-to", "", "u"]).kind).toBe("error");
  });
  it("the URL positional is not mistaken for a flag value (--max / --pay-to take one)", () => {
    expect(positionals(["--max", "0.5", "--pay-to", "m::1", "https://x"])).toEqual(["https://x"]);
  });
});

describe("payArgsError: an ignored limit is no limit", () => {
  it("refuses an option pay does not know, and a second URL", () => {
    expect(payArgsError(["https://a", "--limit", "0.01"])).toMatch(/unknown option --limit/);
    expect(payArgsError(["https://a", "--max-cc=0.01"])).toMatch(/unknown option --max-cc/);
    expect(payArgsError(["-X", "POST", "https://a"])).toMatch(/unknown option -X/);
    expect(payArgsError(["https://a", "0.01"])).toMatch(/unexpected argument "0.01"/);
  });

  it("takes every option pay reads, in both spellings", () => {
    const all = ["--max", "1", "--asset=USDCx", "--pay-to", "p::1220a", "--method", "PUT", "--header", "a: -b", "--header=c: d", "--data", "-1"];
    expect(payArgsError([...all, "--relay-url", "http://r", "--network=canton:mainnet", "https://a"])).toBeUndefined();
    expect(positionals([...all, "https://a"])).toEqual(["https://a"]);
  });
});

describe("payRequest", () => {
  const init = (...args: string[]) => {
    const r = payRequest([...args, "https://a"]);
    if (r.kind === "error") throw new Error(r.message);
    return r.init;
  };

  it("is a GET, and a POST when there is a body; JSON is sent as JSON", () => {
    expect(init()).toEqual({ method: "GET", headers: {} });
    expect(init("--data", '{"q":"x"}')).toEqual({ method: "POST", headers: { "content-type": "application/json" }, body: '{"q":"x"}' });
    expect(init("--data", "q=x")).toEqual({ method: "POST", headers: {}, body: "q=x" });
    expect(init("--method", "put", "--data=[1]").method).toBe("PUT");
  });

  it("sends every header, and leaves a content type alone", () => {
    expect(init("--header", "X-A: 1:2", "--header=Content-Type: application/ld+json", "--data", "{}").headers).toEqual({
      "X-A": "1:2",
      "Content-Type": "application/ld+json",
    });
  });

  it("refuses what would be paid for as a wrong request", () => {
    const why = (...args: string[]) => (payRequest([...args, "https://a"]) as { message?: string }).message;
    expect(why("--data", "@body.json")).toMatch(/takes the body itself, not a file: --data "\$\(cat body\.json\)"/);
    expect(why("--data", "--max", "1")).toMatch(/--data was given with no value/);
    expect(why("--header", "nonsense")).toMatch(/--header takes "<name>: <value>"/);
    expect(why("--method", "PO ST")).toMatch(/--method takes an HTTP method/);
  });
});

describe("preapproval --id for a registry token", () => {
  it("--id wins", () => {
    expect(preapprovalInstrumentId(["--id", "EURx"], KNOWN_INSTRUMENTS.USDCx!.admin)).toBe("EURx");
  });
  it("infers the one instrument this wallet knows for that registrar — CBTC is CBTC, not USDCx", () => {
    expect(preapprovalInstrumentId([], KNOWN_INSTRUMENTS.CBTC!.admin)).toBe("CBTC");
    expect(preapprovalInstrumentId([], KNOWN_INSTRUMENTS.USDCx!.admin)).toBe("USDCx");
  });
  it("undecidable (unknown registrar, or several instruments) → undefined, so the CLI requires --id", () => {
    expect(preapprovalInstrumentId([], "someone::1220")).toBeUndefined();
    // ember-silver and ember-gold share a namespace but are distinct admins; each still resolves.
    expect(preapprovalInstrumentId([], KNOWN_INSTRUMENTS.eXAG!.admin)).toBe("eXAG");
  });
});

describe("relayUnreachable: the reachability hint is for a relay that never answered", () => {
  it("a relay 502 whose body says 'fetch failed' does not get it", () => {
    // The relay WAS reached; that "fetch failed" is its own hop to the participant.
    const body = '{"error":"wallet relay pay/prepare failed","detail":"fetch failed"}';
    const e = new RelayHttpError(`relay POST /v1/wallet/pay/prepare -> 502 ${body}`, 502, JSON.parse(body));
    expect(relayUnreachable(e, e.message)).toBe(false);
  });

  it("a submission whose outcome is unknown does not get it", () => {
    const cause = new TypeError("fetch failed", { cause: new Error("other side closed") });
    const e = new RelayOutcomeUnknownError("POST", "/v1/wallet/submit/execute", cause);
    expect(relayUnreachable(e, `${e.message} ${cause.message}`)).toBe(false);
  });

  it("a connection that never opened gets it", () => {
    const e = new TypeError("fetch failed");
    expect(relayUnreachable(e, `${e.message} connect ECONNREFUSED 127.0.0.1:1`)).toBe(true);
  });

  it("a payment the x402 client could not confirm does not get it, however wrapped", () => {
    // `pay`'s paid request failing in transit: its "fetch failed" is the hop to
    // the merchant, after the payment was signed.
    const reset = new TypeError("fetch failed", { cause: new Error("read ECONNRESET") });
    const unconfirmed = Object.assign(new Error("the paid request failed in transit", { cause: reset }), {
      code: "PAYMENT_UNCONFIRMED",
    });
    expect(relayUnreachable(unconfirmed, `${unconfirmed.message} ${reset.message}`)).toBe(false);
    const wrapped = new Error("pay failed", { cause: unconfirmed });
    expect(relayUnreachable(wrapped, `${wrapped.message} ${reset.message}`)).toBe(false);
    expect(relayUnreachable(reset, reset.message)).toBe(true);
  });

  it("a 402 this wallet cannot pay does not get it: the relay had no part in it", () => {
    const down = new TypeError("fetch failed");
    const refused = Object.assign(new Error("the service cannot be reached. Nothing was charged", { cause: down }), {
      code: "NO_ACCEPTABLE_SCHEME",
    });
    expect(relayUnreachable(refused, `${refused.message} ${down.message}`)).toBe(false);
    expect(isNothingPaid(refused)).toBe(true);
    for (const other of [down, Object.assign(new Error("x"), { code: "PAYMENT_UNCONFIRMED" }), undefined, null, "x"]) {
      expect(isNothingPaid(other)).toBe(false);
    }
  });

  it("walks a looping cause chain a bounded number of steps", () => {
    const e: Error & { cause?: unknown } = new TypeError("fetch failed");
    e.cause = e;
    expect(relayUnreachable(e, e.message)).toBe(true);
  });
});

describe("amuletPreapprovalPlan: a create needs proof there is none", () => {
  // Each create prepays a new fee and leaves another live contract, so only a
  // status that was actually read may lead to one; --force is the operator
  // saying it on purpose.
  it("an unknown status (null) refuses without --force", () => {
    expect(amuletPreapprovalPlan({ hasPreapproval: null }, false)).toBe("refuse-unknown");
    expect(amuletPreapprovalPlan({ hasPreapproval: null }, true)).toBe("create");
  });
  it("a live preapproval is left alone unless forced", () => {
    expect(amuletPreapprovalPlan({ hasPreapproval: true, expiresAt: "2099-01-01T00:00:00Z" }, false)).toBe("skip");
    expect(amuletPreapprovalPlan({ hasPreapproval: true }, true)).toBe("create");
  });
  it("none, or expired, is created", () => {
    expect(amuletPreapprovalPlan({ hasPreapproval: false }, false)).toBe("create");
    expect(amuletPreapprovalPlan({ hasPreapproval: false, expired: true }, false)).toBe("create");
    expect(amuletPreapprovalPlan({ hasPreapproval: true, expired: true }, false)).toBe("create");
  });
});

describe("withdraw --memo", () => {
  it("is optional", () => {
    expect(withdrawMemo(["--to", "p", "--amount", "5"])).toEqual({ kind: "none" });
  });
  it("reads both spellings", () => {
    expect(withdrawMemo(["--to", "p", "--memo", "11494670"])).toEqual({ kind: "memo", memo: "11494670" });
    expect(withdrawMemo(["--to", "p", "--memo=11494670"])).toEqual({ kind: "memo", memo: "11494670" });
  });
  it("refuses present-but-empty, so a deposit never goes out without the tag the caller meant", () => {
    expect(withdrawMemo(["--to", "p", "--memo"]).kind).toBe("error");
    expect(withdrawMemo(["--to", "p", "--memo", ""]).kind).toBe("error");
    expect(withdrawMemo(["--to", "p", "--memo="]).kind).toBe("error");
    expect(withdrawMemo(["--to", "p", "--memo", "   "]).kind).toBe("error");
  });
  it("refuses spaces at the ends, control characters and an over-long memo", () => {
    expect(withdrawMemo(["--memo", " 11494670"]).kind).toBe("error");
    expect(withdrawMemo(["--memo", "11494670 "]).kind).toBe("error");
    expect(withdrawMemo(["--memo", "tag\nx"]).kind).toBe("error");
    expect(withdrawMemo(["--memo", "x".repeat(257)]).kind).toBe("error");
    expect(withdrawMemo(["--memo", "x".repeat(256)])).toEqual({ kind: "memo", memo: "x".repeat(256) });
  });
  it("is a known withdraw option", () => {
    expect(withdrawArgsError(["--to", "p", "--amount", "5", "--memo", "11494670"])).toBeUndefined();
    expect(withdrawArgsError(["--to", "p", "--memo=11494670"])).toBeUndefined();
  });
  it("refuses a memo that starts with '-': an unset $TAG makes the next flag the memo", () => {
    expect(withdrawMemo(["--to", "EX", "--memo", "--amount=5"]).kind).toBe("error");
    expect(withdrawMemo(["--to", "EX", "--memo", "--amount", "5"]).kind).toBe("error");
    expect(withdrawMemo(["--memo", "--to", "EX"]).kind).toBe("error");
    expect(withdrawMemo(["--memo=-x"]).kind).toBe("error");
  });
  it("refuses invisible characters but keeps ordinary non-ASCII text", () => {
    for (const bad of ["11\u200b494670", "\u202e11494670", "11\u0085", "11\u2028x", "\ufeff11", "11\u00ad", "11\u034f", "11\u3164", "11\ufe0f"]) {
      expect(withdrawMemo(["--memo", bad]).kind).toBe("error");
    }
    expect(withdrawMemo(["--memo", "Überweisung 11"])).toEqual({ kind: "memo", memo: "Überweisung 11" });
  });
  it("keys the Splice transfer reason, where exchanges read the deposit tag", () => {
    expect(TRANSFER_REASON_KEY).toBe("splice.lfdecentralizedtrust.org/reason");
  });
});

describe("create --hint", () => {
  it("defaults when absent", () => {
    expect(createHint(["--relay-url", "https://r"])).toEqual({ kind: "default" });
  });
  it("reads both spellings", () => {
    expect(createHint(["--hint", "ftp-treasury"])).toEqual({ kind: "hint", hint: "ftp-treasury" });
    expect(createHint(["--hint=ftp_treasury2"])).toEqual({ kind: "hint", hint: "ftp_treasury2" });
  });
  it("refuses an empty or malformed hint before any key is made", () => {
    for (const bad of [["--hint"], ["--hint", ""], ["--hint="], ["--hint", "ftp::treasury"], ["--hint", "-ftp"], ["--hint", "ftp treasury"], ["--hint", "ftp.treasury"], ["--hint", "a".repeat(65)]]) {
      expect(createHint(bad).kind).toBe("error");
    }
    expect(createHint(["--hint", "a".repeat(64)]).kind).toBe("hint");
  });
  it("names the command it parses for", () => {
    const r = createHint(["--hint", "a::b"], "import");
    expect(r.kind === "error" && r.message.startsWith("import --hint")).toBe(true);
  });
});
