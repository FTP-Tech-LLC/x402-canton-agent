// gRPC client for a Canton 3.7 participant admin API: topology read/write, party management, synchronizer
// connectivity, packages, repair. Protos: ../proto (vendored).
//
// Auth is generic, no hosting provider is known here:
//   plain          createAdminClient("127.0.0.1:5002")
//   TLS            createAdminClient("host:443", { tls: true })          system CAs
//                  createAdminClient("host:443", { tls: { caFile } })    your own CA
//   bearer token   createAdminClient(addr, { tls: true, token })         `authorization: Bearer <token>`
//   other header   createAdminClient(addr, { tls: true, header: { name, value } })
//   port forward   add { authority: "real.host.name" } so TLS verifies the real name
// A token or header goes without TLS only to a loopback address (kubectl port-forward, ssh -L).
// The command line reads secrets from files, never from arguments.
//
// Canton 3.7 wraps topology read items in a oneof (v30 | v31): reads are normalized to the v30 message
// (client_version left unset), and a v31 item is refused.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const grpc = require("@grpc/grpc-js");
const protoLoader = require("@grpc/proto-loader");
const INCLUDE = [fileURLToPath(new URL("../proto", import.meta.url))];

const SERVICES = {
  read: ["com/digitalasset/canton/topology/admin/v30/topology_manager_read_service.proto", "com.digitalasset.canton.topology.admin.v30.TopologyManagerReadService"],
  write: ["com/digitalasset/canton/topology/admin/v30/topology_manager_write_service.proto", "com.digitalasset.canton.topology.admin.v30.TopologyManagerWriteService"],
  party: ["com/digitalasset/canton/admin/participant/v30/party_management_service.proto", "com.digitalasset.canton.admin.participant.v30.PartyManagementService"],
  sync: ["com/digitalasset/canton/admin/participant/v30/synchronizer_connectivity_service.proto", "com.digitalasset.canton.admin.participant.v30.SynchronizerConnectivityService"],
  pkg: ["com/digitalasset/canton/admin/participant/v30/package_service.proto", "com.digitalasset.canton.admin.participant.v30.PackageService"],
  repair: ["com/digitalasset/canton/admin/participant/v30/participant_repair_service.proto", "com.digitalasset.canton.admin.participant.v30.ParticipantRepairService"],
};

// The synchronizer connection with its config as raw bytes (see ../proto-raw): a write of it keeps every
// field the node has, including ones newer than the vendored protos.
const RAW_INCLUDE = [fileURLToPath(new URL("../proto-raw", import.meta.url))];
const RAW_SERVICES = {
  rawsync: ["synchronizer_connectivity_raw.proto", "com.digitalasset.canton.admin.participant.v30.SynchronizerConnectivityService"],
};

/** `item` of every topology read result: the v30 message. */
export function normalizeReadResults(res) {
  for (const r of res?.results ?? []) {
    if (typeof r.item !== "string") continue; // already a message, or no item
    if (r.item === "v30") r.item = r.v30;
    else throw new Error(`the node returned a ${r.item} topology item; this kit reads only v30 (leave client_version unset)`);
  }
  return res;
}

/** "127.0.0.1:5002", "localhost:5002" or "[::1]:5002": a port-forward or tunnel endpoint on this host. */
export function isLoopback(address) {
  const host = String(address).replace(/:\d+$/, "").replace(/^\[(.*)\]$/, "$1").toLowerCase();
  return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** The auth options of the command line, secrets read from files. A secret is never echoed in an error. */
export function authFromArgs(a) {
  const readSecret = (f) => {
    const value = readFileSync(f, "utf8").trim();
    if (!value) throw new Error(`${f} is empty`);
    // what a gRPC header value can carry
    if (!/^[ -~]+$/.test(value)) throw new Error(`${f} holds characters a gRPC header cannot carry (printable ASCII only)`);
    return value;
  };
  if (a["token-file"] && a.header) throw new Error("give either --token-file or --header, not both");
  if (a.header && !a["header-file"]) throw new Error("--header NAME needs --header-file FILE (the value is read from a file, never from an argument)");
  if (a["header-file"] && !a.header) throw new Error("--header-file needs --header NAME");
  if (a.header && (!/^[0-9a-z_.-]+$/.test(a.header.toLowerCase()) || a.header.toLowerCase().endsWith("-bin"))) {
    throw new Error(`--header ${a.header}: a gRPC header name has only letters, digits, "_", "-" and ".", and does not end in -bin`);
  }
  const secret = Boolean(a["token-file"] || a.header);
  const tlsWanted = Boolean(a.tls || a["ca-file"] || (secret && !isLoopback(a.admin ?? "")));
  return {
    tls: tlsWanted ? (a["ca-file"] ? { caFile: a["ca-file"] } : true) : false,
    ...(a["token-file"] ? { token: readSecret(a["token-file"]) } : {}),
    ...(a.header ? { header: { name: a.header.toLowerCase(), value: readSecret(a["header-file"]) } } : {}),
    ...(a.authority ? { authority: a.authority } : {}),
  };
}

export function createAdminClient(address, { tls = false, token, header, authority } = {}) {
  if (token && header) throw new Error("token and header are exclusive");
  if ((token || header) && !tls && !isLoopback(address)) {
    throw new Error("a token or secret header goes in clear text only to a loopback address (port-forward, ssh tunnel): use TLS");
  }
  let creds = tls ? grpc.credentials.createSsl(tls?.caFile ? readFileSync(tls.caFile) : undefined) : grpc.credentials.createInsecure();
  const secret = token ? ["authorization", `Bearer ${token}`] : header ? [header.name, header.value] : undefined;
  const interceptors = [];
  if (secret && tls) {
    creds = grpc.credentials.combineChannelCredentials(
      creds,
      grpc.credentials.createFromMetadataGenerator((_p, cb) => {
        const m = new grpc.Metadata();
        m.set(secret[0], secret[1]);
        cb(null, m);
      })
    );
  } else if (secret) {
    // grpc-js cannot compose call credentials with an insecure channel: add the header per call.
    interceptors.push((options, nextCall) =>
      new grpc.InterceptingCall(nextCall(options), {
        start(metadata, listener, next) {
          metadata.set(secret[0], secret[1]);
          next(metadata, listener);
        },
      }));
  }
  const clients = {};
  const all = [...Object.entries(SERVICES).map(([n, v]) => [n, v, INCLUDE]), ...Object.entries(RAW_SERVICES).map(([n, v]) => [n, v, RAW_INCLUDE])];
  for (const [name, [file, path], includeDirs] of all) {
    const pkg = protoLoader.loadSync(file, { includeDirs, keepCase: false, longs: String, enums: String, defaults: true, oneofs: true, bytes: Buffer });
    const Ctor = path.split(".").reduce((acc, k) => acc?.[k], grpc.loadPackageDefinition(pkg));
    clients[name] = new Ctor(address, creds, {
      "grpc.max_receive_message_length": 64 * 1024 * 1024,
      "grpc.max_send_message_length": 64 * 1024 * 1024,
      ...(authority ? { "grpc.ssl_target_name_override": authority, "grpc.default_authority": authority } : {}),
      ...(interceptors.length ? { interceptors } : {}),
    });
  }
  const deadline = (ms) => ({ deadline: Date.now() + ms });

  /** Unary call. */
  const call = (svc, method, req, ms = 60_000) =>
    new Promise((resolve, reject) =>
      clients[svc][method](req, deadline(ms), (err, res) => {
        if (err) return reject(err);
        try {
          resolve(svc === "read" ? normalizeReadResults(res) : res);
        } catch (e) {
          reject(e);
        }
      }));

  /** Server stream: resolves with every response message, in order. */
  const collect = (svc, method, req, ms = 15 * 60_000) =>
    new Promise((resolve, reject) => {
      const out = [];
      const s = clients[svc][method](req, deadline(ms));
      s.on("data", (m) => out.push(m));
      s.on("error", reject);
      s.on("end", () => resolve(out));
    });

  /** Client stream: writes every message, resolves with the single response. */
  const send = (svc, method, messages, ms = 60 * 60_000) =>
    new Promise((resolve, reject) => {
      const s = clients[svc][method](deadline(ms), (err, res) => (err ? reject(err) : resolve(res)));
      for (const m of messages) s.write(m);
      s.end();
    });

  return { call, collect, send, close: () => Object.values(clients).forEach((c) => c.close()) };
}
