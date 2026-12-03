// Argument parsing shared by the kit's scripts: the admin API options, `--help`, and usage errors as one line
// on stderr (exit 1) instead of a stack trace.
import { parseArgs } from "node:util";
import { basename } from "node:path";

/** How a script reaches the admin API. RUNBOOK.md "Auth" explains each option. */
export const ADMIN_OPTIONS = {
  admin: { type: "string" },
  psid: { type: "string" },
  tls: { type: "boolean", default: false },
  "ca-file": { type: "string" },
  "token-file": { type: "string" },
  header: { type: "string" },
  "header-file": { type: "string" },
  authority: { type: "string" },
};

/** How the script was started, for its usage line: `node offpr.mjs` in a checkout, the bin name after `npm i -g`. */
export function prog(file) {
  const run = basename(process.argv[1] ?? file);
  return run.endsWith(".mjs") ? `node ${run}` : run;
}

/** Prints `message` on stderr and exits 1. */
export function fail(message) {
  console.error(message);
  process.exit(1);
}

/** parseArgs plus `--help` / `-h`, which prints `usage` and exits 0. An unknown or malformed option fails. */
export function parseCli(usage, options, { positionals = false } = {}) {
  let parsed;
  try {
    parsed = parseArgs({ allowPositionals: positionals, options: { ...options, help: { type: "boolean", short: "h", default: false } } });
  } catch (e) {
    fail(`${e.message}; --help prints the usage`);
  }
  if (parsed.values.help) {
    console.log(usage);
    process.exit(0);
  }
  return parsed;
}

/** Fails with `<label>: missing --<name>` for the first option that is not set. */
export function requireOptions(values, label, ...names) {
  for (const name of names) if (!values[name]) fail(`${label}: missing --${name}`);
}

/** Fails unless each named option, when set, is a number of at least its minimum: `{ "timeout-s": 1 }`. */
export function requireNumbers(values, label, minimums) {
  for (const [name, min] of Object.entries(minimums)) {
    const raw = values[name];
    if (raw === undefined) continue;
    const n = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(n) || n < min) fail(`${label}: --${name} ${raw} is not a number of at least ${min}`);
  }
}
