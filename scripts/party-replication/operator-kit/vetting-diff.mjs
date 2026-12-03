#!/usr/bin/env node
// The packages a participant has vetted, with names and versions, and the difference between two
// participants. The target must vet every package the party's contracts use before the hosting change. Read-only.
import { readFileSync, writeFileSync } from "node:fs";
import { createAdminClient, authFromArgs } from "./lib/admin-client.mjs";
import { ADMIN_OPTIONS, fail, parseCli, prog, requireOptions } from "./lib/cli.mjs";

const USAGE = `usage: ${prog("vetting-diff.mjs")} snapshot --admin <addr> [auth, see RUNBOOK.md] --participant <uid> --out a.json
       ${prog("vetting-diff.mjs")} diff a.json b.json`;

const { positionals, values: a } = parseCli(USAGE, {
  ...ADMIN_OPTIONS,
  participant: { type: "string" },
  out: { type: "string" },
}, { positionals: true });

if (positionals[0] === "snapshot") {
  requireOptions(a, "snapshot", "admin", "participant", "out");
  let c;
  try {
    c = createAdminClient(a.admin, authFromArgs(a));
  } catch (e) {
    fail(`snapshot: ${e.message}`);
  }
  try {
    const st = await c.call("read", "ListAvailableStores", {});
    const psid = a.psid ?? st.storeIds.map((s) => s.synchronizer?.physicalId).filter(Boolean).sort().at(-1);
    const r = await c.call("read", "ListVettedPackages", { baseQuery: { store: { synchronizer: { physicalId: psid } }, headState: {} }, filterParticipant: a.participant }, 120_000);
    const vetted = [...new Set(r.results.flatMap((x) => (x.item.packages ?? []).map((p) => p.packageId)))];
    const desc = new Map();
    for (const d of (await c.call("pkg", "ListPackages", { limit: 10_000, filterName: "" }, 120_000)).packageDescriptions ?? []) {
      desc.set(d.packageId, { name: d.name, version: d.version });
    }
    const packages = vetted.sort().map((id) => ({ id, ...(desc.get(id) ?? { name: "?", version: "?" }) }));
    writeFileSync(a.out, JSON.stringify({ participant: a.participant, psid, packages }, null, 1));
    console.log(`${a.participant}: ${packages.length} vetted on ${psid} -> ${a.out}`);
  } catch (e) {
    console.error(`snapshot: ${e?.details ?? e?.message ?? e}`);
    process.exitCode = 1;
  } finally {
    c.close();
  }
} else if (positionals[0] === "diff" && positionals.length === 3) {
  let A, B;
  try {
    [A, B] = positionals.slice(1).map((f) => {
      const s = JSON.parse(readFileSync(f, "utf8"));
      if (!Array.isArray(s?.packages)) throw new Error(`${f} is not a vetting-diff snapshot`);
      return s;
    });
  } catch (e) {
    fail(`diff: ${e.message}`);
  }
  const idsB = new Set(B.packages.map((p) => p.id));
  const idsA = new Set(A.packages.map((p) => p.id));
  const missing = A.packages.filter((p) => !idsB.has(p.id));
  console.log(`vetted on ${A.participant} but NOT on ${B.participant}: ${missing.length}`);
  for (const p of missing) console.log(`  ${p.name} ${p.version}  ${p.id.slice(0, 16)}…`);
  console.log(`vetted only on ${B.participant}: ${B.packages.filter((p) => !idsA.has(p.id)).length}`);
} else {
  fail(USAGE);
}
