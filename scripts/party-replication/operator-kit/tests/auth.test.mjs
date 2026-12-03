// node --test
// The admin API auth options: plain, TLS, a bearer token and a custom secret header (what a hosted
// node wants). TLS needs a certificate: made here with openssl (the tests that need it are skipped
// when openssl is missing).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { startMock, proposalAnswer, PSID, A, C, D, registered } from "./mock-server.mjs";
import { encodeTx } from "./tx.mjs";
import { authFromArgs, createAdminClient } from "../lib/admin-client.mjs";

const run = promisify(execFile);
const OFFPR = fileURLToPath(new URL("../offpr.mjs", import.meta.url));
const PARTY = "coval3::1220" + "9".repeat(64);
const CONF = "PARTICIPANT_PERMISSION_CONFIRMATION";

let opensslOk = true;
try {
  execFileSync("openssl", ["version"], { stdio: "ignore" });
} catch {
  opensslOk = false;
}

function certs() {
  const dir = mkdtempSync(join(tmpdir(), "kit-tls-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });
  return { dir, key: readFileSync(join(dir, "k.pem")), cert: readFileSync(join(dir, "c.pem")), caFile: join(dir, "c.pem") };
}
const state = () => ({
  serial: 4,
  registered: [registered(PSID)],
  item: { party: PARTY, threshold: 2, participants: [A, C, D].map((participantUid) => ({ participantUid, permission: CONF })) },
  authorizeAnswer: proposalAnswer(encodeTx),
});
const status = (admin, auth) => run(process.execPath, [OFFPR, "status", "--admin", admin, "--psid", PSID, "--party", PARTY, ...auth]);

test("plain gRPC: no auth flags, no metadata", async () => {
  const st = state();
  const mock = await startMock(st);
  try {
    assert.match((await status(mock.admin, [])).stdout, /serial=4/);
    assert.equal(st.metadata[0].authorization, undefined);
  } finally { mock.stop(); }
});

test("TLS with your own CA: --tls via --ca-file, verified against --authority", { skip: !opensslOk }, async () => {
  const c = certs();
  const st = state();
  const mock = await startMock(st, { tls: c });
  try {
    assert.match((await status(mock.admin, ["--ca-file", c.caFile, "--authority", "localhost"])).stdout, /serial=4/);
    // a client that does not trust the certificate gets nothing
    await assert.rejects(status(mock.admin, ["--tls", "--authority", "localhost"]), /./);
  } finally { mock.stop(); }
});

test("bearer token: --token-file sends `authorization: Bearer <contents>`, trimmed", { skip: !opensslOk }, async () => {
  const c = certs();
  const st = state();
  const mock = await startMock(st, { tls: c });
  const tokenFile = join(c.dir, "token.txt");
  writeFileSync(tokenFile, "tok-123.abc\n");
  try {
    await status(mock.admin, ["--ca-file", c.caFile, "--authority", "localhost", "--token-file", tokenFile]);
    assert.equal(st.metadata[0].authorization, "Bearer tok-123.abc");
  } finally { mock.stop(); }
});

test("a secret header: --header NAME --header-file F sends `NAME: <contents>` (generic, any provider)", { skip: !opensslOk }, async () => {
  const c = certs();
  const st = state();
  const mock = await startMock(st, { tls: c });
  const keyFile = join(c.dir, "key.txt");
  writeFileSync(keyFile, "s3cret-value\n");
  try {
    await status(mock.admin, ["--ca-file", c.caFile, "--authority", "localhost", "--header", "X-Provider-Admin-Key", "--header-file", keyFile]);
    assert.equal(st.metadata[0]["x-provider-admin-key"], "s3cret-value");
    assert.equal(st.metadata[0].authorization, undefined);
  } finally { mock.stop(); }
});

test("a secret goes in clear text only to a loopback address, never comes from an argument, and the two kinds do not mix", () => {
  assert.throws(() => createAdminClient("10.0.0.5:5002", { token: "t" }), /use TLS/);
  assert.throws(() => createAdminClient("node.example.com:5002", { header: { name: "x", value: "v" } }), /use TLS/);
  for (const local of ["127.0.0.1:5002", "localhost:5002", "[::1]:5002"]) {
    assert.doesNotThrow(() => createAdminClient(local, { token: "t" }).close?.(), local);
  }
  assert.throws(() => createAdminClient("127.0.0.1:1", { tls: true, token: "t", header: { name: "x", value: "v" } }), /exclusive/);
  assert.throws(() => authFromArgs({ header: "X-Key" }), /needs --header-file/);
  assert.throws(() => authFromArgs({ "header-file": "/tmp/x" }), /needs --header NAME/);
  assert.throws(() => authFromArgs({ "token-file": "/tmp/x", header: "X-Key", "header-file": "/tmp/x" }), /either --token-file or --header/);
  const dir = mkdtempSync(join(tmpdir(), "kit-auth-"));
  const f = join(dir, "t");
  writeFileSync(f, "abc\n");
  // a token or header to a non-loopback address implies TLS; to a loopback port-forward it does not
  assert.deepEqual(authFromArgs({ "token-file": f }), { tls: true, token: "abc" });
  assert.deepEqual(authFromArgs({ admin: "10.1.2.3:5002", "token-file": f }), { tls: true, token: "abc" });
  assert.deepEqual(authFromArgs({ admin: "127.0.0.1:5002", "token-file": f }), { tls: false, token: "abc" });
  assert.deepEqual(authFromArgs({ header: "X-Key", "header-file": f }), { tls: true, header: { name: "x-key", value: "abc" } });
  assert.deepEqual(authFromArgs({}), { tls: false });
  assert.deepEqual(authFromArgs({ tls: true, authority: "h" }), { tls: true, authority: "h" });
});

test("a secret or a header name gRPC cannot carry is refused at once, naming the file and never the secret", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-auth-"));
  const file = (name, body) => (writeFileSync(join(dir, name), body), join(dir, name));
  const refused = (args, re) => {
    let err;
    try { authFromArgs({ admin: "127.0.0.1:5002", ...args }); } catch (e) { err = e; }
    assert.ok(err, `accepted: ${JSON.stringify(args)}`);
    assert.match(err.message, re);
    assert.doesNotMatch(err.message, /SECRET/);
  };
  refused({ "token-file": file("nl.txt", "SECRET-a\nb\n") }, /nl\.txt holds characters a gRPC header cannot carry/);
  refused({ "token-file": file("utf.txt", "SECRET-ä\n") }, /utf\.txt holds characters/);
  refused({ "token-file": file("empty.txt", "\n") }, /empty\.txt is empty/);
  refused({ header: "X Key", "header-file": file("k1.txt", "SECRET-k\n") }, /--header X Key: a gRPC header name/);
  refused({ header: "x-key-bin", "header-file": file("k2.txt", "SECRET-k\n") }, /does not end in -bin/);
  assert.deepEqual(authFromArgs({ admin: "127.0.0.1:5002", header: "X-Provider_Key.v2", "header-file": file("k3.txt", "a b=c\n") }), { tls: false, header: { name: "x-provider_key.v2", value: "a b=c" } });
});

test("a bearer token over a loopback port-forward without TLS reaches the node", async () => {
  const st = state();
  const mock = await startMock(st);
  const dir = mkdtempSync(join(tmpdir(), "kit-auth-"));
  const tokenFile = join(dir, "token.txt");
  writeFileSync(tokenFile, "tok-lo.9\n");
  try {
    assert.match(mock.admin, /^127\.0\.0\.1:/);
    assert.match((await status(mock.admin, ["--token-file", tokenFile])).stdout, /serial=4/);
    assert.equal(st.metadata[0].authorization, "Bearer tok-lo.9");
  } finally { mock.stop(); }
});
