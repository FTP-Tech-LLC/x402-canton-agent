/**
 * Pure (side-effect-free) argument helpers for the canton-agent-wallet CLI.
 *
 * Kept in their own module so they can be unit-tested without importing
 * `cli.ts` (which auto-runs `main()` on import and would call
 * `process.exit`). `cli.ts` composes these with its env + `fail()`.
 */

import { quoted } from "@ftptech/x402-canton-client";
import {
  envTrustedRegistryAdmins,
  instrumentKey,
  KNOWN_INSTRUMENTS,
  resolveSwapSymbol,
} from "./registry-parties.js";
import { isNothingPaid } from "./cross-chain.js";
import { withJsonContentType } from "./pay.js";
import { RelayHttpError, isOutcomeUnknownError } from "./relay-client.js";

export const DEFAULT_NETWORK = "canton:testnet";

/** Known `--flag <value>` options; used to strip flags out of positionals. */
export const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--relay-url",
  "--asset",
  "--in",
  "--out",
  "--slippage",
  "--max-fee",
  "--swap-merchant",
  "--network",
  "--to",
  "--amount",
  "--key-file",
  // create: the name part of a new wallet's party id.
  "--hint",
  // withdraw: the transfer's reason memo (an exchange reads its deposit tag there).
  "--memo",
  // merge: consolidate dust amulets. `--dry-run` and `--yes` are BOOLEAN flags (no
  // value), so they are intentionally NOT listed here — only the value-taking merge
  // flags are. (`--yes` acknowledges the GS-traffic cost of a >20-batch whale pass.)
  "--target",
  "--batch",
  "--max-rounds",
  // preapproval: merchant TransferPreapproval setup for the transfer-factory
  // path. --admin (instrument DSO), --expires-at (ISO-8601), --operator-token
  // (facilitator-as-provider auth). --status is a BOOLEAN flag, not listed here.
  "--admin",
  "--expires-at",
  "--days",
  "--operator-token",
  "--id",
  "--venue",
  // pay: spend ceiling and payee pin.
  "--max",
  "--pay-to",
  // pay: the request to send.
  "--method",
  "--header",
  "--data",
  // tc: Tradecraft queued mode.
  "--pair",
  "--fund",
  "--sell",
  "--amounts",
  "--count",
  "--instrument",
  "--order",
]);

/** First value following `--<name>` in `args`, or undefined. */
export function flag(args: readonly string[], name: string): string | undefined {
  // BOTH spellings. `--amount 5` and `--amount=5` are the same instruction to
  // anyone who has used a CLI, and only the first was read. The equals form fell
  // through to "flag absent", which on `withdraw` means "send the FULL balance"
  // — a user who typed an amount got their whole wallet swept. Published
  // command, real money, one keystroke apart.
  const eq = args.find((a) => a.startsWith(`${name}=`));
  if (eq !== undefined) return eq.slice(name.length + 1);
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

/** True when `--<name>` appears in either spelling: bare, or `--<name>=value`.
 *  The presence check has to agree with `flag()`, or a value the parser CAN read
 *  is treated as absent by the caller that asked whether it was given. */
export function flagPresent(args: readonly string[], name: string): boolean {
  return args.includes(name) || args.some((a) => a.startsWith(`${name}=`));
}

/**
 * True when the boolean switch `--<name>` is present anywhere in `args` (it
 * takes no value). Used by `merge --dry-run`/`--yes`, `preapproval --status`
 * and `--force`.
 *
 * THE EQUALS SPELLING IS REFUSED, NOT INTERPRETED. `flag()` and `flagPresent()`
 * above were both taught `--name=value` after the equals form on
 * `withdraw --amount=5` read as "amount absent" and swept the whole wallet.
 * This third reader stayed on a bare `includes()`, so the same keystroke has
 * the same shape of consequence: `merge --dry-run=true` reads as dry-run
 * ABSENT and submits real batch transfers instead of printing a plan;
 * `preapproval --status=true` runs the real preapproval.
 *
 * Guessing is not an option in either direction — reading mere presence turns
 * `--dry-run=false` into a dry run, and reading the value turns a typo'd
 * `--dry-run=yes` into real transfers. Both pick an outcome nobody asked for.
 * The bare spelling is the only unambiguous one, so name it and stop.
 */
export function boolFlag(args: readonly string[], name: string): boolean {
  const withValue = args.find((a) => a.startsWith(`${name}=`));
  if (withValue !== undefined) {
    throw new Error(
      `${name} is a switch and takes no value — write ${name} on its own, or ` +
        `omit it. Got ${JSON.stringify(withValue)}; refusing to guess whether ` +
        `that meant on or off.`
    );
  }
  return args.includes(name);
}

/**
 * Parse a positive-integer `--<name> <n>` flag. Returns undefined when the flag
 * is absent; THROWS on a present-but-invalid value (non-integer, ≤ 0) so a
 * fat-fingered `--batch abc` fails fast with a clear message instead of silently
 * falling back to a default. Pure (no process.exit) so it is unit-testable.
 */
export function intFlag(
  args: readonly string[],
  name: string
): number | undefined {
  const raw = flag(args, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer (got ${JSON.stringify(raw)})`);
  }
  return n;
}

/**
 * Positional args with any known `--flag <value>` pairs removed, so a command
 * can read its positional (e.g. `pay <url>`) regardless of where the flags
 * were placed on the line. A trailing `--flag` with no value still consumes
 * the (missing) value slot, matching `flag()`'s lookahead.
 */
export function positionals(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    if (VALUE_FLAGS.has(a)) {
      i += 1; // skip this flag's value
      continue;
    }
    if (a.includes("=") && VALUE_FLAGS.has(a.slice(0, a.indexOf("=")))) continue; // --max=5
    out.push(a);
  }
  return out;
}

/**
 * Resolve the relay (facilitator) URL: `--relay-url` flag wins, else the
 * CANTON_AGENT_RELAY_URL env var. There is intentionally NO default — a
 * stale built-in default silently sends an agent's payments to a dead host,
 * so the caller must fail fast when this returns undefined.
 */
export function resolveRelayUrl(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  return flag(args, "--relay-url") || env.CANTON_AGENT_RELAY_URL || undefined;
}

/** Network: `--network` flag wins, else CANTON_AGENT_NETWORK, else testnet. */
export function resolveNetwork(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): string {
  return flag(args, "--network") || env.CANTON_AGENT_NETWORK || DEFAULT_NETWORK;
}

/** The caller named a network itself (`--network` or CANTON_AGENT_NETWORK), as
 *  opposed to getting the default. Only then may the hosting check be looser
 *  than MainNet's: a relay never decides how strict the wallet is. */
export function networkIsExplicit(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return Boolean(flag(args, "--network") || env.CANTON_AGENT_NETWORK);
}

/** Message shown when no relay URL is supplied (flag or env). */
export const MISSING_RELAY_HELP =
  "no relay URL — pass --relay-url <url> or set CANTON_AGENT_RELAY_URL.\n" +
  "  e.g. canton-agent-wallet create --relay-url https://facilitator.ftptech.xyz";

/** Whether a failure gets the "could not reach the relay" hint. Not for an
 *  answer the relay sent (its body can say "fetch failed" about its own hop),
 *  nor for a submission or payment that may have landed: a re-run could send
 *  it twice. Nor for a 402 this wallet cannot pay: the relay had no part in it. */
export function relayUnreachable(err: unknown, text: string): boolean {
  if (err instanceof RelayHttpError || isOutcomeUnknownError(err) || isPaymentUnconfirmed(err) || isNothingPaid(err)) {
    return false;
  }
  return /fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|UND_ERR/i.test(text);
}

/** The x402 client's PAYMENT_UNCONFIRMED, on `err` or an error it wraps: the
 *  payment may have settled. */
function isPaymentUnconfirmed(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; cur && depth < 6; depth++) {
    if ((cur as { code?: unknown }).code === "PAYMENT_UNCONFIRMED") return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

/** Every option `withdraw` reads. All take a value. */
const WITHDRAW_FLAGS: ReadonlySet<string> = new Set([
  "--to",
  "--amount",
  "--memo",
  "--admin",
  "--id",
  "--relay-url",
]);

/** Every option `pay` reads. All take a value. */
const PAY_FLAGS: ReadonlySet<string> = new Set([
  "--max",
  "--asset",
  "--pay-to",
  "--method",
  "--header",
  "--data",
  "--relay-url",
  "--network",
]);

/** Refusal for the first argument `withdraw` would ignore: a dropped amount
 *  (`withdraw --to x 5`, `--amt 5`) would send the FULL balance. */
export function withdrawArgsError(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    const name = a.startsWith("-") ? (a.split("=")[0] as string) : undefined;
    if (name !== undefined && WITHDRAW_FLAGS.has(name)) {
      if (!a.includes("=")) i += 1; // skip this flag's value
      continue;
    }
    return (
      (name !== undefined
        ? `withdraw: unknown option ${name}`
        : `withdraw: unexpected argument ${JSON.stringify(a)}`) +
      `. Refusing: withdraw takes only --to, --amount, --memo, --admin, --id and ` +
      `--relay-url. Pass the amount as --amount <n>; omit --amount to send the FULL balance.`
    );
  }
  return undefined;
}

/** Refusal for what `pay` would ignore: with `pay <url> --limit 0.01` it would pay whatever the 402 asks. */
export function payArgsError(args: readonly string[]): string | undefined {
  let urls = 0;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    const name = a.startsWith("-") ? (a.split("=")[0] as string) : undefined;
    if (name === undefined) {
      if ((urls += 1) > 1) return `pay: unexpected argument ${JSON.stringify(a)}. Refusing: pay takes one URL.`;
    } else if (!PAY_FLAGS.has(name)) {
      return `pay: unknown option ${name}. Refusing: pay takes ${[...PAY_FLAGS].join(", ")} and one URL.`;
    } else if (!a.includes("=")) i += 1; // skip this flag's value
  }
  return undefined;
}

/** The request `pay` sends: `--method`, any number of `--header "<name>: <value>"`, `--data <body>`. */
export function payRequest(
  args: readonly string[]
): { kind: "request"; init: { method: string; headers: Record<string, string>; body?: string } } | { kind: "error"; message: string } {
  const bad = (message: string) => ({ kind: "error" as const, message: `pay ${message}` });
  const headers: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    if (a !== "--header" && !a.startsWith("--header=")) {
      if (VALUE_FLAGS.has(a)) i += 1;
      continue;
    }
    const raw = a === "--header" ? args[(i += 1)] : a.slice("--header=".length);
    const m = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):\s*(.*)$/.exec(raw ?? "");
    if (!m) return bad(`--header takes "<name>: <value>" (got ${JSON.stringify(raw ?? "")})`);
    headers[m[1] as string] = m[2] as string;
  }
  const body = flag(args, "--data");
  if (flagPresent(args, "--data") && (body === undefined || body.startsWith("--"))) return bad("--data was given with no value");
  if (body?.startsWith("@")) return bad(`--data takes the body itself, not a file: --data "$(cat ${body.slice(1)})"`);
  const method = flag(args, "--method") ?? (body === undefined ? "GET" : "POST");
  if (!/^[A-Za-z]+$/.test(method)) return bad(`--method takes an HTTP method (got ${JSON.stringify(method)})`);
  return {
    kind: "request",
    init: { method: method.toUpperCase(), headers: withJsonContentType(headers, body) ?? {}, ...(body === undefined ? {} : { body }) },
  };
}

/** Splice's transfer reason key. Exchanges read a deposit tag or memo from it. */
export const TRANSFER_REASON_KEY = "splice.lfdecentralizedtrust.org/reason";

/** The longest memo `withdraw --memo` sends. */
export const MAX_MEMO_LENGTH = 256;

/**
 * The `--memo` decision for `withdraw`. Absent means no memo.
 *
 * Present but empty is refused, like `--amount`: an exchange credits a deposit by
 * its tag, so a transfer sent without the tag the caller meant to give can be lost
 * at the exchange. A memo that starts with `-` is refused: that is what an unset
 * shell variable leaves (`--memo $TAG --amount 5` reads `--amount` as the memo).
 * Leading or trailing spaces and control or invisible characters are refused too,
 * so the signed memo is exactly what the caller sees.
 */
export function withdrawMemo(
  args: readonly string[]
): { kind: "none" } | { kind: "memo"; memo: string } | { kind: "error"; message: string } {
  if (!flagPresent(args, "--memo")) return { kind: "none" };
  const raw = flag(args, "--memo");
  if (raw === undefined || raw.trim() === "") {
    return {
      kind: "error",
      message: "withdraw --memo was given with no value — refusing. Omit --memo, or pass the memo (an exchange deposit tag, for example).",
    };
  }
  if (raw.startsWith("-")) {
    return {
      kind: "error",
      message:
        `withdraw --memo starts with "-" (got ${JSON.stringify(raw)}) — refusing: ` +
        "that is usually the next flag, taken as the memo because the memo itself was empty.",
    };
  }
  if (raw !== raw.trim()) {
    return { kind: "error", message: "withdraw --memo has leading or trailing spaces — refusing. Pass the memo exactly." };
  }
  if (raw.length > MAX_MEMO_LENGTH) {
    return { kind: "error", message: `withdraw --memo is longer than ${MAX_MEMO_LENGTH} characters — refusing.` };
  }
  // Cc: C0, DEL and C1 controls. Cf: zero-width and bidi characters. Zl, Zp: line
  // and paragraph separators. Default_Ignorable_Code_Point: the rest that render
  // as nothing (variation selectors, U+034F, U+3164). None of them show when the
  // memo is printed.
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(raw)) {
    return { kind: "error", message: "withdraw --memo contains control or invisible characters — refusing." };
  }
  return { kind: "memo", memo: raw };
}

/** A party hint is the name part of a party id, `<hint>::<fingerprint>`. */
const PARTY_HINT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * The `--hint` decision for `create` and `import`. Absent means the default hint
 * (`agent`). Present, it must be 1-64 letters, digits, `-` or `_`, starting with a
 * letter or digit; anything else is refused before a key is made or restored.
 */
export function createHint(
  args: readonly string[],
  command: "create" | "import" = "create"
): { kind: "default" } | { kind: "hint"; hint: string } | { kind: "error"; message: string } {
  if (!flagPresent(args, "--hint")) return { kind: "default" };
  const raw = flag(args, "--hint");
  if (raw === undefined || !PARTY_HINT.test(raw)) {
    return {
      kind: "error",
      message:
        `${command} --hint takes 1-64 letters, digits, - or _, starting with a letter or digit ` +
        `(got ${JSON.stringify(raw ?? "")}) — refusing.`,
    };
  }
  return { kind: "hint", hint: raw };
}

/**
 * The `--amount` decision for `withdraw`, as a value rather than a branch.
 *
 * Omitting `--amount` means "send the FULL balance". The CLI used to funnel the
 * flag through a truthiness filter, so `--amount ""` and a trailing `--amount`
 * with no value read exactly like omission — and `--amount "$AMT"` with AMT
 * unset swept the whole wallet, with no confirmation and only an after-the-fact
 * log line. withdraw() would itself have refused the empty string; the filter is
 * what turned a clean refusal into a sweep.
 *
 * Same rule `intFlag` already states for value flags: present-but-invalid fails
 * fast instead of falling back to a default. Pure, so it is testable.
 */
export function withdrawAmount(
  args: readonly string[]
): { kind: "full" } | { kind: "amount"; amount: string } | { kind: "error"; message: string } {
  if (!flagPresent(args, "--amount")) return { kind: "full" };
  const raw = flag(args, "--amount");
  if (raw === undefined || raw.trim() === "") {
    return {
      kind: "error",
      message:
        "withdraw --amount was given with no value — refusing. Omit --amount " +
        "entirely to send the FULL balance, or pass an explicit amount.",
    };
  }
  return { kind: "amount", amount: raw };
}

/**
 * Which preapproval mode `preapproval` runs in.
 *
 * ONLY the flag decides. This used to OR in `process.env.CANTON_X402_OPERATOR_TOKEN`,
 * and that name belongs to another component: everywhere else in this repo it is
 * the FACILITATOR SERVER's own secret, gating operator mutations. Sourcing the
 * facilitator's .env — ordinary on the facilitator host — silently changed which
 * party becomes the preapproval provider and who prepays the holding fee, with
 * no flag and nothing in the output before submission.
 *
 * An ambient value is not an instruction; it is reported as ignored so the
 * operator can opt in on purpose.
 */
export function preapprovalMode(
  args: readonly string[],
  env: Record<string, string | undefined>
): { mode: "self"; ambientIgnored: boolean } | { mode: "legacy"; operatorToken: string } {
  const token = flag(args, "--operator-token");
  if (token !== undefined && token.trim() !== "") {
    return { mode: "legacy", operatorToken: token };
  }
  return {
    mode: "self",
    ambientIgnored: Boolean(env["CANTON_X402_OPERATOR_TOKEN"]),
  };
}

/**
 * Exit code of `pay` when a payment was signed and the request did not end in
 * a 2xx: the payment may have settled, do not pay again. Distinct from 1 (the
 * command failed with nothing signed) so a script can tell the two apart.
 */
export const PAID_NOT_SERVED_EXIT_CODE = 2;

/**
 * What `pay` says, and exits PAID_NOT_SERVED_EXIT_CODE on, when a payment was
 * signed and the merchant's final answer is not 2xx (`status`), or the request
 * failed after signing (no `status`). It used to print the status and exit 0,
 * so a script that checks the exit code read a paid failure as success and the
 * next run paid again. `settlement` is the merchant's PAYMENT-RESPONSE id when
 * it sent one. Undefined when nothing was signed or the answer is 2xx.
 */
export function paidNotServed(o: {
  signed: boolean;
  status?: number;
  settlement?: string;
  /** The seller is paid on another network: the order, named before this line, says what became of it. */
  elsewhere?: boolean;
}): string | undefined {
  if (!o.signed) return undefined;
  if (o.status !== undefined && o.status >= 200 && o.status < 300) return undefined;
  return (
    `pay: a payment was signed and ` +
    (o.status !== undefined ? `the merchant answered HTTP ${o.status}` : `the request failed`) +
    (o.settlement ? ` (settlement ${quoted(o.settlement)})` : "") +
    (o.elsewhere
      ? `. Do NOT pay again for this request before its order says what became of the payment`
      : `. It may have settled: do NOT pay again for this request; check: canton-agent-wallet balance`)
  );
}

/**
 * What `preapproval` does with the relay's Canton Coin status answer.
 *
 * A create is not idempotent: each one prepays a new holding fee and leaves
 * another live TransferPreapproval for the same receiver. So only a status that
 * was actually read may lead to one. `hasPreapproval: null` means the relay
 * could not tell (its note says why), and reading that as "none" bought a
 * merchant a second preapproval. `--force` is the operator saying it anyway.
 *
 * Renewal keeps its old rule: skip only a preapproval that is provably live (a
 * relay that predates the expiry fix reports `true` for an expired one).
 */
export function amuletPreapprovalPlan(
  status: { hasPreapproval: boolean | null; expired?: boolean | undefined; expiresAt?: string | undefined },
  force: boolean
): "skip" | "refuse-unknown" | "create" {
  if (force) return "create";
  if (status.hasPreapproval === true && status.expired !== true) return "skip";
  if (status.hasPreapproval === null && status.expired !== true) return "refuse-unknown";
  return "create";
}

/**
 * `pay --max <amount> [--pay-to <party>]` → the signer's spend limits.
 *
 * `--max` caps the payment in the unit of what is paid. With `--asset` naming a
 * registry token that is that token's own ceiling; otherwise it is the Canton
 * Coin ceiling, and a 402 that asks for a token is then refused by the signer
 * (a CC number cannot cap a token whose unit is worth something else) with the
 * hint to add `--asset`. An asset we cannot resolve cannot be capped, so it is
 * refused rather than paid uncapped. Present-but-invalid values fail fast.
 */
export function payLimits(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env
):
  | {
      kind: "ok";
      maxPaymentValue?: string;
      maxPaymentValueByInstrument?: Record<string, string>;
      expectedPayTo?: string;
    }
  | { kind: "error"; message: string } {
  const out: {
    kind: "ok";
    maxPaymentValue?: string;
    maxPaymentValueByInstrument?: Record<string, string>;
    expectedPayTo?: string;
  } = { kind: "ok" };
  if (flagPresent(args, "--pay-to")) {
    const to = flag(args, "--pay-to")?.trim();
    if (!to) return { kind: "error", message: "pay --pay-to was given with no party — refusing." };
    out.expectedPayTo = to;
  }
  if (!flagPresent(args, "--max")) return out;
  const raw = flag(args, "--max")?.trim() ?? "";
  if (!/^\d+(\.\d+)?$/.test(raw) || Number(raw) <= 0) {
    return {
      kind: "error",
      message: `pay --max must be a positive amount (got ${JSON.stringify(raw)}) — refusing to pay uncapped.`,
    };
  }
  const asset = flag(args, "--asset");
  if (asset === undefined) {
    out.maxPaymentValue = raw;
    return out;
  }
  const sym = resolveSwapSymbol(asset);
  if (sym.kind === "cc") {
    out.maxPaymentValue = raw;
  } else if (sym.kind === "registry") {
    // Keyed on the MainNet registrar AND every registrar trusted through
    // CANTON_AGENT_REGISTRY_TRUSTED_PARTIES: on testnet/devnet the same symbol
    // comes from such a registrar, and a cap keyed only on the MainNet one would
    // never apply there. The signer looks the cap up by the instrument actually
    // paid, so a key for a registrar that does not issue this id is inert.
    const admins = new Set([sym.instrument.admin, ...envTrustedRegistryAdmins(env)]);
    out.maxPaymentValueByInstrument = Object.fromEntries(
      [...admins].map((admin) => [instrumentKey(admin, sym.instrument.id), raw])
    );
  } else {
    return {
      kind: "error",
      message:
        `pay --max with --asset ${asset}: that asset is not one this wallet knows, so the cap ` +
        `cannot be applied to it — refusing to pay uncapped.`,
    };
  }
  return out;
}

/**
 * The registry instrument id `preapproval` provisions for registrar `admin`:
 * `--id` when given, else the one instrument this wallet knows for that
 * registrar. Undefined when it cannot be decided — the caller must then
 * require `--id` rather than guess (it used to default to USDCx for EVERY
 * registrar, provisioning the wrong instrument for CBTC, USDXLR, …).
 */
export function preapprovalInstrumentId(
  args: readonly string[],
  admin: string
): string | undefined {
  const explicit = flag(args, "--id")?.trim();
  if (explicit) return explicit;
  const known = Object.values(KNOWN_INSTRUMENTS).filter((i) => i.admin === admin);
  return known.length === 1 ? known[0]!.id : undefined;
}
