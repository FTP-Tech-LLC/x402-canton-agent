// An in-process gRPC server speaking the Canton 3.7.1 admin services the kit calls (from the kit's own
// vendored protos), so the commands can be driven end to end without a node. Optional TLS, and every
// call's request metadata is recorded so the auth options can be checked.
import { createRequire } from "node:module";
import { encStringField, encVarintField } from "../lib/pb.mjs";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const grpc = require("@grpc/grpc-js");
const protoLoader = require("@grpc/proto-loader");
const INCLUDE = [fileURLToPath(new URL("../proto", import.meta.url)), fileURLToPath(new URL("../proto-raw", import.meta.url))];
const load = (file, path) => {
  const def = protoLoader.loadSync(file, { includeDirs: INCLUDE, keepCase: false, longs: String, enums: String, defaults: true, oneofs: true, bytes: Buffer });
  return path.split(".").reduce((acc, k) => acc?.[k], grpc.loadPackageDefinition(def));
};

export const PSID = "global-domain::1220" + "1".repeat(64) + "::36-0";
export const PSID_OTHER = "global-domain::1220" + "2".repeat(64) + "::36-0";
export const A = "FTP-validator-2::1220" + "a".repeat(64);
export const B = "FTP-validator-1::1220" + "b".repeat(64);
export const C = "nodejumper-main-1::1220" + "c".repeat(64);
export const D = "qasara-validator-1::1220" + "d".repeat(64);
/** A registered synchronizer as the node sends it: the config bytes carry a field this kit's protos do not know (99). */
export const UNKNOWN_FIELD = 99;
export const registered = (psid, manualConnect = false) => ({
  config: Buffer.concat([
    encStringField(1, "global"),
    ...(manualConnect ? [encVarintField(3, 1)] : []),
    encVarintField(5, 7), // priority, a field the vendored protos do know
    encStringField(UNKNOWN_FIELD, "a field newer than the kit"),
  ]),
  physicalSynchronizerId: psid,
  connected: true,
});

const PERM = { PARTICIPANT_PERMISSION_CONFIRMATION: 2, PARTICIPANT_PERMISSION_OBSERVATION: 3 };

/** state: { serial, item, registered, connected, stuckConnected, acs, ... }; the arrays below are filled by the calls. */
export async function startMock(state, { tls } = {}) {
  Object.assign(state, { reads: [], authorize: [], clear: [], offsets: [], modify: [], added: [], imports: [], exports: [], metadata: [], connected: state.connected ?? [], registered: state.registered ?? [] });
  const note = (call) => state.metadata.push(call.metadata.getMap());
  const server = new grpc.Server();
  const Read = load("com/digitalasset/canton/topology/admin/v30/topology_manager_read_service.proto", "com.digitalasset.canton.topology.admin.v30.TopologyManagerReadService");
  const Write = load("com/digitalasset/canton/topology/admin/v30/topology_manager_write_service.proto", "com.digitalasset.canton.topology.admin.v30.TopologyManagerWriteService");
  const Party = load("com/digitalasset/canton/admin/participant/v30/party_management_service.proto", "com.digitalasset.canton.admin.participant.v30.PartyManagementService");
  // served from the raw definition: the config is bytes, exactly as a newer node would send it
  const Repair = load("com/digitalasset/canton/admin/participant/v30/participant_repair_service.proto", "com.digitalasset.canton.admin.participant.v30.ParticipantRepairService");
  const Sync = load("synchronizer_connectivity_raw.proto", "com.digitalasset.canton.admin.participant.v30.SynchronizerConnectivityService");
  server.addService(Read.service, {
    ListPartyToParticipant: (call, cb) => {
      note(call);
      state.reads.push(call.request);
      // proposals: what this node stored as proposals (state.proposals = { serial, item }); otherwise the active mapping
      if (call.request.baseQuery.proposals) {
        return cb(null, { results: state.proposals ? [{ context: { serial: state.proposals.serial }, v30: state.proposals.item }] : [] });
      }
      cb(null, { results: [{ context: { serial: state.serial }, v30: state.item }] });
    },
  });
  server.addService(Sync.service, {
    ListRegisteredSynchronizers: (_c, cb) => cb(null, { results: state.registered }),
    ListConnectedSynchronizers: (_c, cb) => cb(null, { connectedSynchronizers: state.connected }),
    ModifySynchronizer: (call, cb) => { state.modify.push(call.request); cb(null, {}); },
    DisconnectAllSynchronizers: (_c, cb) => { if (!state.stuckConnected) state.connected = []; cb(null, {}); },
    ReconnectSynchronizers: (_c, cb) => cb(null, {}),
  });
  server.addService(Repair.service, {
    ImportAcs: (call, cb) => {
      const msgs = [];
      call.on("data", (m) => msgs.push(m));
      call.on("end", () => { state.snapshots = [...(state.snapshots ?? []), msgs]; cb(null, {}); });
    },
  });
  server.addService(Write.service, {
    AddTransactions: (call, cb) => { state.added.push(call.request); cb(null, {}); },
    GenerateTransactions: (call, cb) => {
      state.generate = [...(state.generate ?? []), call.request];
      const pr = call.request.proposals[0];
      const m = (pr.v31 ?? pr.v30).partyToParticipant;
      const tx = state.generateTx({ serial: pr.serial, party: m.party, threshold: m.threshold,
        participants: m.participants.map((h) => ({ uid: h.participantUid, permission: PERM[h.permission], onboarding: !!h.onboarding || h.state === "HOSTING_STATE_ONBOARDING" })) });
      cb(null, { generatedTransactions: [{ serializedTransaction: tx, transactionHash: Buffer.alloc(34, 1) }] });
    },
    Authorize: (call, cb) => {
      state.authorize.push(call.request);
      const m = (call.request.proposal.v31 ?? call.request.proposal.v30).partyToParticipant;
      state.authorizeAnswer(m, call.request, cb);
    },
  });
  let onboardedAfter = 2;
  server.addService(Party.service, {
    ImportPartyAcs: (call, cb) => {
      const msgs = [];
      call.on("data", (m) => msgs.push(m));
      call.on("end", () => { state.imports.push(msgs); cb(null, {}); });
    },
    ExportPartyAcs: (call) => {
      state.exports.push(call.request);
      const acs = state.acs ?? Buffer.from("acs");
      call.write({ chunk: acs.subarray(0, 2) });
      call.write({ chunk: acs.subarray(2) });
      call.end();
    },
    ClearPartyOnboardingFlag: (call, cb) => {
      state.clear.push(call.request);
      cb(null, --onboardedAfter > 0 ? { onboarded: false, earliestRetryTimestamp: { seconds: 0 } } : { onboarded: true });
    },
    GetHighestOffsetByTimestamp: (call, cb) => { state.offsets.push(call.request); cb(null, { ledgerOffset: "42" }); },
  });
  const creds = tls ? grpc.ServerCredentials.createSsl(null, [{ private_key: tls.key, cert_chain: tls.cert }], false) : grpc.ServerCredentials.createInsecure();
  const port = await new Promise((res, rej) => server.bindAsync("127.0.0.1:0", creds, (e, p) => (e ? rej(e) : res(p))));
  return { port, admin: `127.0.0.1:${port}`, stop: () => server.forceShutdown() };
}

/** What a target's Authorize would answer: the transaction bytes of the proposal, signed by the node. */
export const proposalAnswer = (encodeTx) => (m, req, cb) => {
  const tx = encodeTx({
    serial: req.proposal.serial, party: m.party, threshold: m.threshold,
    participants: m.participants.map((h) => ({ uid: h.participantUid, permission: PERM[h.permission], onboarding: !!h.onboarding || h.state === "HOSTING_STATE_ONBOARDING" })),
  });
  cb(null, { transaction: { transaction: tx, signatures: [{ format: "SIGNATURE_FORMAT_CONCAT", signature: Buffer.alloc(64, 1), signedBy: "1220" + "b".repeat(64), signingAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519" }], proposal: true } });
};
