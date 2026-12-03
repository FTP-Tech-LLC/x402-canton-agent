/**
 * `canton-agent-wallet rehost sign`: check one hosting proposal with core.ts, print what it changes, then sign
 * it with the party's own key. Touches no node. scripts/party-replication/sign-recovery.mjs runs this too.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import {
  checkAny,
  signProposal,
  parsePermission,
  OBSERVATION,
  CONFIRMATION,
  DIFF_LEGEND,
  type Expectation,
  type Facts,
  type HostSpec,
} from "./core.js";

export interface RehostSignOptions {
  shape: "add" | "final" | "abort";
  /** The proposal as the target's Authorize returned it (base64 file). */
  inFile: string;
  /** Where the signed proposal goes (not needed with checkOnly). */
  outFile?: string | undefined;
  /** Readings of the party's current mapping, from different nodes; at least two, all different files. */
  currentFiles: readonly string[];
  /** The current serial, read independently of the readings. */
  serial: number;
  party?: string | undefined;
  /** add: the host to add. */
  addUid?: string | undefined;
  /** add: its permission, OBSERVATION (default) or CONFIRMATION. */
  permission?: string | undefined;
  /** add and abort: the hosts the party has (add) or keeps (abort), typed by the owner, with permissions. */
  hosts?: readonly HostSpec[] | undefined;
  /** add and abort: the party's threshold, typed by the owner; final: the NEW threshold. */
  threshold?: number | undefined;
  /** final: the hosts after, and the hosts that go. */
  finalHosts?: readonly string[] | undefined;
  removed?: readonly string[] | undefined;
  /** abort: the onboarding host that goes. */
  removeUid?: string | undefined;
  /** A PKCS8 PEM, an account-page export (party + PEM), or a JSON export holding the key. Default: the wallet.json key. */
  keyFile?: string | undefined;
  /** The wallet.json (or equivalent) key and party, when no keyFile is given. */
  wallet?: { party: string; privateKeyPkcs8Pem: string; hostingKind?: string | undefined } | undefined;
  checkOnly?: boolean | undefined;
  /** Called with the facts (summary, warnings, diff, hash) once the proposal has passed every check and BEFORE the key is used. */
  emit?: ((lines: string[]) => void) | undefined;
}

export interface RehostSignResult {
  /** Everything printed, in order (what `emit` got first, then what follows the signing). */
  lines: string[];
  facts: Facts;
  /** The signed proposal (undefined with checkOnly). */
  out?: Buffer;
}

const PARTY = /^[A-Za-z0-9_-]*::1220[0-9a-f]{64}$/;
const PEM = "-----BEGIN PRIVATE KEY-----";
const PEM_BLOCK = /-----BEGIN PRIVATE KEY-----[\s\S]*?-----END PRIVATE KEY-----/;

const b64File = (f: string): Buffer => Buffer.from(readFileSync(f, "utf8").trim(), "base64");

/** The key and party in a file: JSON (a wallet.json, an export, a list of them), or text with a PKCS8 PEM
 *  in it: a bare PEM (party from --party), or the account page's export (`party: ...`, `network: ...`, the PEM). */
function* keysIn(node: unknown): Generator<[string, string]> {
  if (Array.isArray(node)) for (const x of node) yield* keysIn(x);
  else if (node && typeof node === "object") {
    const vals = Object.values(node as Record<string, unknown>);
    const party = vals.find((v): v is string => typeof v === "string" && PARTY.test(v.trim()));
    const pem = vals.find((v): v is string => typeof v === "string" && v.trim().startsWith(PEM));
    if (party && pem) yield [party.trim(), pem];
    else for (const v of vals) yield* keysIn(v);
  }
}

export function loadKey(keyFile: string, party: string | undefined): { party: string; pem: string } {
  const text = readFileSync(keyFile, "utf8");
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const all = new Map(keysIn(JSON.parse(trimmed)));
    if (all.size === 0) throw new Error(`no key and party found in ${keyFile}`);
    if (party) {
      const pem = all.get(party);
      if (!pem) throw new Error(`${keyFile} holds no key for ${party}`);
      return { party, pem };
    }
    if (all.size > 1) throw new Error(`${keyFile} holds ${all.size} keys: pass --party`);
    const [[p, pem]] = [...all] as [[string, string]];
    return { party: p, pem };
  }
  const block = PEM_BLOCK.exec(text)?.[0];
  if (!block) throw new Error(`no PKCS8 private key (-----BEGIN PRIVATE KEY-----) in ${keyFile}`);
  const named = /^party:\s*(\S+)\s*$/m.exec(text)?.[1];
  if (named && party && named !== party) throw new Error(`${keyFile} is the key of ${named}, not ${party}`);
  const p = named ?? party;
  if (!p) throw new Error("this key file names no party: pass --party");
  return { party: p, pem: block };
}

export function describeFacts(f: Facts): string[] {
  return [
    `SUMMARY ${f.summary}`,
    ...f.warnings,
    DIFF_LEGEND,
    ...f.diff,
    `hosts after: ${f.hosts.join(", ")}`,
    `hash: ${f.hash.toString("hex")}`,
  ];
}

export async function rehostSign(o: RehostSignOptions): Promise<RehostSignResult> {
  if (!Number.isInteger(o.serial) || o.serial < 1) throw new Error("bad --serial");
  if (o.currentFiles.length < 2) throw new Error("pass the current mapping twice, as read from two different nodes (--current A --current B)");
  const paths = o.currentFiles.map((f) => resolve(f));
  if (new Set(paths).size !== paths.length) throw new Error("the readings of the current mapping must be different files, from different nodes");

  let party = o.party;
  let pem: string | undefined;
  if (!o.checkOnly) {
    if (o.keyFile) {
      const k = loadKey(o.keyFile, o.party);
      party = k.party;
      pem = k.pem;
    } else if (o.wallet) {
      if (o.party && o.party !== o.wallet.party) throw new Error(`the wallet is for ${o.wallet.party}, not ${o.party}`);
      party = o.wallet.party;
      pem = o.wallet.privateKeyPkcs8Pem;
    } else {
      throw new Error("no key: there is no wallet here, pass --key-file");
    }
    if (!o.outFile) throw new Error("missing --out");
  } else if (!party && o.wallet) {
    party = o.wallet.party; // --check-only needs no key, but the wallet names the party
  }
  if (!party) throw new Error("missing --party (there is no wallet.json to take it from)");

  const currents = o.currentFiles.map(b64File);
  let expect: Expectation;
  if (o.shape === "add") {
    if (!o.addUid) throw new Error("--shape add needs --add-uid");
    if (!o.hosts?.length || o.threshold === undefined) {
      throw new Error("--shape add needs --hosts uid:PERMISSION,... and --threshold: the party's CURRENT hosts and threshold, typed by you");
    }
    const permission = o.permission ? parsePermission(o.permission) : OBSERVATION;
    if (permission !== OBSERVATION && permission !== CONFIRMATION) throw new Error("--permission is OBSERVATION or CONFIRMATION (never SUBMISSION)");
    expect = {
      shape: "add", party, addUid: o.addUid, addPermission: permission, expectHosts: o.hosts, threshold: o.threshold, currents, currentSerial: o.serial,
      covalidatedWallet: o.wallet ? (o.wallet.hostingKind === "covalidated" ? true : o.wallet.hostingKind === "single" ? false : undefined) : undefined,
    };
  } else if (o.shape === "final") {
    if (!o.finalHosts?.length || !o.removed?.length || o.threshold === undefined) {
      throw new Error("--shape final needs --final-hosts, --removed and --threshold");
    }
    expect = { shape: "final", party, finalHosts: o.finalHosts, removed: o.removed, threshold: o.threshold, currents, currentSerial: o.serial };
  } else {
    if (!o.removeUid || !o.hosts?.length || o.threshold === undefined) {
      throw new Error("--shape abort needs --remove-uid (the onboarding host), --hosts uid:PERMISSION,... (the hosts that stay) and --threshold");
    }
    expect = { shape: "abort", party, removeUid: o.removeUid, expectHosts: o.hosts, threshold: o.threshold, currents, currentSerial: o.serial };
  }

  const proposal = b64File(o.inFile);
  // Everything is checked, and shown, before the key is touched.
  const facts = checkAny(proposal, expect);
  const pre = describeFacts(facts);
  o.emit?.(pre);
  if (o.checkOnly) return { facts, lines: [...pre, "OK (not signed)"] };
  if (existsSync(o.outFile as string)) throw new Error(`${o.outFile} exists: refusing to overwrite a signed file`);
  const r = await signProposal(proposal, expect, pem as string);
  writeFileSync(o.outFile as string, r.out.toString("base64") + "\n", { flag: "wx" });
  return {
    facts: r,
    out: r.out,
    lines: [...pre, "SIGNED", `sha256(signed file): ${createHash("sha256").update(r.out).digest("hex")}`, `written: ${o.outFile}`],
  };
}
