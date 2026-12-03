#!/usr/bin/env node
// Watch an isolated participant: prints its connected synchronizers and manualConnect every --every seconds
// for --minutes, and exits 3 the moment it is connected. Run it on the TARGET between `isolate` and `reconnect`.
import { createAdminClient, authFromArgs } from "./lib/admin-client.mjs";
import { ADMIN_OPTIONS, fail, parseCli, prog, requireNumbers, requireOptions } from "./lib/cli.mjs";

const USAGE = `usage: ${prog("watch-connection.mjs")} --admin <host:port> [auth, see RUNBOOK.md] --minutes 15 --every 15
Exits 3 the moment the participant is connected.`;

const { values: a } = parseCli(USAGE, {
  ...ADMIN_OPTIONS,
  minutes: { type: "string", default: "15" },
  every: { type: "string", default: "15" },
});
requireOptions(a, "watch-connection", "admin");
requireNumbers(a, "watch-connection", { minutes: 0, every: 0.1 });
let c;
try {
  c = createAdminClient(a.admin, authFromArgs(a));
} catch (e) {
  fail(`watch-connection: ${e.message}`);
}
const until = Date.now() + Number(a.minutes) * 60_000;
let code = 0;
try {
  while (Date.now() < until) {
    const conn = await c.call("sync", "ListConnectedSynchronizers", {});
    const reg = await c.call("sync", "ListRegisteredSynchronizers", { allStatuses: false });
    const list = conn.connectedSynchronizers ?? conn.results ?? [];
    const manual = reg.results.map((r) => `${r.config?.synchronizerAlias}:manualConnect=${r.config?.manualConnect}`).join(" ");
    console.log(`${new Date().toISOString()} connected=${list.length} ${manual}`);
    if (list.length > 0) {
      console.log("RECONNECTED while it should be isolated");
      code = 3;
      break;
    }
    await new Promise((r) => setTimeout(r, Number(a.every) * 1000));
  }
} catch (e) {
  console.error(`watch-connection: ${e?.details ?? e?.message ?? e}`);
  code = 1;
} finally {
  c.close();
}
process.exit(code);
