/**
 * `canton-agent-wallet rehost sign --shape add|final|abort ...` (see REHOST_HELP).
 */
import { parseArgs } from "node:util";
import { loadWalletRaw } from "../store.js";
import { parseHostSpecs } from "./core.js";
import { rehostSign } from "./sign.js";

const split = (s: string | undefined): string[] | undefined =>
  s === undefined ? undefined : s.split(",").map((x) => x.trim()).filter(Boolean);

export const REHOST_HELP = [
  "canton-agent-wallet rehost sign: check one hosting proposal of your party and sign it with your key.",
  "",
  "When a party moves to another node, the new node's operator sends you a PROPOSAL; you sign only if it is exactly",
  "what you expect. This command needs no relay and no node. It prints what the proposal changes, then signs.",
  "",
  "  rehost sign --shape add   --in P.proposal.b64 --out P.signed.b64 --current A.b64 --current B.b64 --serial N",
  "                            --add-uid <uid> --hosts <uid:PERM,..> --threshold <n> [--permission OBSERVATION|CONFIRMATION]",
  "      Adds exactly ONE host, with the onboarding flag. --hosts and --threshold are the party's CURRENT hosts and",
  "      threshold, typed by YOU (from your own records), not taken from the files the operator sends.",
  "  rehost sign --shape final --in ... --out ... --current A.b64 --current B.b64 --serial N",
  "                            --final-hosts <uid,..> --removed <uid,..> --threshold <n>",
  "      The final host set: all CONFIRMATION; final + removed must be exactly the current hosts.",
  "  rehost sign --shape abort --in ... --out ... --current A.b64 --current B.b64 --serial N",
  "                            --remove-uid <uid> --hosts <uid:PERM,..> --threshold <n>",
  "      The rollback of a hosting that is still onboarding: removes that one host, changes nothing else.",
  "",
  "  --current   two readings of the party's current mapping, from two DIFFERENT nodes, different files; they must agree",
  "  --serial    the current serial as YOU read it; the proposal must be exactly one more",
  "  --party     the party (default: the one in wallet.json)",
  "  --key-file  a PKCS8 PEM, the account-page export (party + key), or a JSON export (default: wallet.json)",
  "  --check-only  print the facts and the hash, do not use the key",
  "",
  "It refuses, and signs nothing, when: the proposal's bytes are not the canonical encoding of what they decode to,",
  "the readings differ or are not what you typed, a host is added, dropped or changed that was not named, the threshold",
  "is outside 1..confirming hosts, the party's keys change, the serial is not current + 1, a uid is not canonical",
  "(<name>::1220<64 hex>), or the key does not control the party. Threshold or confirming hosts going DOWN is a loud warning.",
  "Topology v30 and v31 (protocol version 37) are read. Exit code 1 and `REFUSED ...` on a refusal.",
];

/** Run the command; returns every line (the facts, then the result). `emit` gets the facts as soon as they are known, before the key is used. */
export async function rehostCommand(argv: readonly string[], emit?: (lines: string[]) => void): Promise<string[]> {
  if (argv.includes("--help") || argv.includes("-h") || argv.length === 0) return REHOST_HELP;
  if (argv[0] !== "sign") throw new Error(`unknown rehost command ${JSON.stringify(argv[0])}\n${REHOST_HELP[0]} Try: rehost sign --help`);
  const { values: v } = parseArgs({
    args: [...argv.slice(1)],
    options: {
      shape: { type: "string" },
      in: { type: "string" },
      out: { type: "string" },
      current: { type: "string", multiple: true },
      serial: { type: "string" },
      party: { type: "string" },
      "add-uid": { type: "string" },
      permission: { type: "string" },
      hosts: { type: "string" },
      threshold: { type: "string" },
      "final-hosts": { type: "string" },
      removed: { type: "string" },
      "remove-uid": { type: "string" },
      "key-file": { type: "string" },
      "check-only": { type: "boolean", default: false },
    },
    strict: true,
  });
  if (v.shape !== "add" && v.shape !== "final" && v.shape !== "abort") throw new Error("--shape is add, final or abort (rehost sign --help)");
  if (!v.in) throw new Error("missing --in (rehost sign --help)");
  if (v.serial === undefined) throw new Error("missing --serial (rehost sign --help)");
  const wallet = v["key-file"] && !v["check-only"] ? undefined : loadWalletRaw();
  const r = await rehostSign({
    shape: v.shape,
    inFile: v.in,
    outFile: v.out,
    currentFiles: v.current ?? [],
    serial: Number(v.serial),
    party: v.party ?? undefined,
    addUid: v["add-uid"],
    permission: v.permission,
    hosts: v.hosts === undefined ? undefined : parseHostSpecs(v.hosts),
    threshold: v.threshold === undefined ? undefined : Number(v.threshold),
    finalHosts: split(v["final-hosts"]),
    removed: split(v.removed),
    removeUid: v["remove-uid"],
    keyFile: v["key-file"],
    wallet: wallet
      ? { party: wallet.party, privateKeyPkcs8Pem: wallet.privateKeyPkcs8Pem, ...(wallet.hostingKind ? { hostingKind: wallet.hostingKind } : {}) }
      : undefined,
    checkOnly: v["check-only"] ?? false,
    emit,
  });
  return r.lines;
}
