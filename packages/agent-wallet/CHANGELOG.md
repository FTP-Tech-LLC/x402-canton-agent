# @ftptech/canton-agent-wallet

## 2.17.0

### Minor Changes

- `pay` pays sellers that take only USDC on Base or Solana. FTP's service signs the USDC payment and charges the wallet
  the price plus 4% in CC, or plus 3% in USDCx, for up to $1 a payment. On by default on MainNet: a 402 that used to be
  refused is now paid, within `--max` and the other limits. `CANTON_AGENT_CROSSCHAIN_URL=off` turns it off.
- `--pay-to` takes the seller's address on Base or Solana for such a payment.
- If the seller does not take the USDC, what was paid becomes credit and lowers the price of later payments of this
  kind.
- Library: `crossChain` and `onCrossChainPayment` in `makePayingFetch`, off unless `crossChain` is passed;
  `resolveCrossChain`, `readBaseOffer`, `readSolanaOffer`, `describeCrossChainPayment`, `isNothingPaid`.
- `pay` sends any request: `--method`, `--header` and `--data`.
- `pay` refuses options it does not know. Before, it ignored them. `--help` prints the help and does nothing else.
- A 402 with nothing on Canton says which networks the seller takes. Before, it said that the wallet supports
  transfer-factory only.
- Exit 1 of `pay` means nothing was paid. Before, it meant nothing was signed.
- `pay` exits 2 when the seller's answer to a payment breaks off. Before, it exited 1.
- A wallet that holds too little for a payment says so. Before, it showed the relay's raw answer.
- Uses `@ftptech/x402-canton-client` 1.7.0.

## 2.16.1

### Patch Changes

- A registry token can be paid from a holding with a label.
- A payment whose deadline is more than an hour ahead is not signed.
- Uses `@ftptech/x402-canton-ledger` 0.6.10 and `@ftptech/x402-canton-core` 1.12.0.

## 2.16.0

### Minor Changes

- Circle's USDC on Canton: `balance`, `preapproval`, `pay --asset USDC`, `withdraw`, `claim` and `merge`,
  through a relay that has it enabled. It is another token than USDCx.
- A transaction is signed under the hashing scheme its bytes ask for: V3 for USDC, V2 for every other token.
- A transaction whose bytes are not in the encoding a participant writes is refused before signing.
- `merge` waits out a relay that answers 503 `registry_busy`.
- `pay --asset` names the issuer when a 402 offers a token that only shares the name.
- `SWAP_TOKENS` lists the known tokens `swap` offers: every one of `KNOWN_INSTRUMENTS` but USDC, which no venue
  trades yet.
- Uses `@ftptech/x402-canton-ledger` 0.6.9, `@ftptech/x402-canton-core` 1.11.0 and `@ftptech/x402-canton-client`
  1.6.0.

## 2.15.0

### Minor Changes

- Uses `@ftptech/x402-canton-client` 1.5.0: a 402 from another origin is not paid, and the paid request follows
  a redirect only within its origin. `makePayingFetch` and `makePayingFetchForWallet` take `checkPaymentUrl`
  and pass it to the client.
- Uses `@ftptech/x402-canton-core` 1.10.1: before it signs a claim whose issuer it knows (every claim on MainNet)
  or the withdrawal of an expired offer it sent, the wallet also checks what the transaction creates and
  archives, and that a withdrawal returns exactly the offer's token and amount.
- A 408 from a relay route that submits is an unknown outcome, like a 5xx: the submission may still commit, so
  it is never read as a refusal.
- `tcSetup` takes `{ onFunding, onFunded }`: each funding is reported before it is submitted and again once it
  committed.
- `executeSwap` takes `onInputSend`, called right before the input is sent.

## 2.14.0

### Minor Changes

- Swaps: a CC leg no longer goes to a Tradecraft pool that has no CC preapproval unless you name the venue.
  With `--venue auto` or no venue the swap goes to Cantex when Cantex can serve it, otherwise it is refused
  before any ticket is bought or anything is sent. `--venue tradecraft` still goes, with a warning that the
  swap can take up to about 10 minutes or come back unswapped.
- Tradecraft queued mode trusts canton-swap-amm-vault 1.3.25, and choices on an older batcher or order run in
  the venue's trusted package, so a batcher created under an older release keeps working after the venue
  stops vetting that release.
- `acceptTransferInstruction` and `InstructionNotPendingError`, used by the hosted MCP's pay-by-handle flow.
- Library callers: `executeSwap` refuses to send CC to a Tradecraft pool without a CC preapproval unless the
  ticket carries `allowPoolOffer`, which `resolveSwapTicket` sets only for an explicitly named tradecraft venue.
- Uses `@ftptech/x402-canton-core` 1.10.0: `extractTransfer` returns a bigint `executeBeforeUs`, so
  `JSON.stringify` of its whole result throws.

## 2.13.0

### Minor Changes

- `canton-agent-wallet rehost sign`: checks one hosting proposal of the wallet's party and signs it with the
  party's key. Three shapes: `add` (one new host with the onboarding flag), `final` (an explicit final host set
  and removed list) and `abort` (removes the one host still onboarding). You type the party's current hosts and
  threshold; two readings of the current mapping and the proposal must match them. The summary, the diff and the
  hash are printed before the key is used. The key comes from `wallet.json` or `--key-file` (a PEM, the
  hosted-MCP account-page export or a JSON export). Topology v30 and v31 are read. It refuses non-canonical
  proposal bytes, a non-canonical uid, readings that differ, a host added or dropped unnamed, SUBMISSION, a
  threshold outside 1..the confirming hosts, changed party keys and a wrong serial.
- `import` restores a wallet whose party already exists on the relay's node, whoever hosts it: it signs nothing
  and does not check that party's hosting. Creating a new party keeps the strict MainNet check.

## 2.12.0

### Minor Changes

- Onboarding accepts a second hosting for a new wallet: the party hosted on exactly three participants
  (`FTP-validator-2`, `nodejumper-main-1`, `qasara-validator-1`, pinned in `COVALIDATED_HOSTING_MAINNET`),
  every one only confirming, confirmation threshold 2.
- On `canton:mainnet` the wallet signs an onboarding only for that trio or for the relay's own participant
  alone (threshold 1, permission confirmation, no onboarding flag). Any other host, an extra or repeated
  host, another permission, the onboarding flag, or another threshold is refused before anything is signed.
  Other networks keep the old check.
- `create` asks for the trio with `capabilities: ["covalidation-v1:<hash of the pinned set>"]`; a relay
  with another host set, or none, answers the normal single host. When the verified topology is the trio
  the wallet sends `covalidation: true` in finalize and requires the relay's `covalidation: true` in the
  answer; without it the wallet is not saved as ready.
- The key, party and signed bundle are written to `wallet.json` (`pendingOnboarding`) before finalize is
  sent, and cleared when the relay confirms. A wallet in that state is finished by the next `create` or any
  other command: it asks `GET /v1/wallet/onboard/status?party=`, and if the party is not active sends the
  stored bundle again, or prepares a fresh one on `409 covalidation_unknown_bundle`. `loadWallet` throws
  `PendingOnboardingError` for such a wallet. `ensureWallet` takes a `pendingStore` for a service that
  keeps keys elsewhere.
- A finalize answered `503 covalidation_pending` is sent again per `Retry-After` (at most 30 s a wait, 6
  sends), a `429` after a `503` too.
- The hosting check is MainNet-strict unless the caller itself names another network (`--network`,
  `CANTON_AGENT_NETWORK`, or an MCP's configured network); what the relay says about its network never
  loosens it, and a caller-named network the relay contradicts is refused before signing. The decision is
  kept in `pendingOnboarding` and used on resume and re-prepare.
- `FTP-validator-1` is a second MainNet single host (same permission and fields), so the relay can fail
  over between nodes without a wallet release.
- A `409 covalidation_disabled` (the relay's kill switch) is handled like `covalidation_unknown_bundle`:
  one fresh prepare, same key and party; the single-host bundle then finishes with no echo needed.
- Before each finalize repeat the wallet asks `GET /v1/wallet/onboard/status`; active means done.
- `create` that ends pending prints one plain line and exits 1.
- A `409 party_hosted_elsewhere` (the relay's participant has the party but it lives on another
  participant) is final, with a plain message; the key is kept.
- A caller-named non-MainNet network that the relay's `/supported` cannot confirm is refused.
- **TestNet CLI users:** the CLI no longer loosens the hosting check because a relay says it is on
  TestNet. Pass `--network canton:testnet` or set `CANTON_AGENT_NETWORK=canton:testnet`.
- The README no longer promises a starter grant: it has been off since 30 November.

## 2.11.0

### Minor Changes

- HANDL (HandlPay): a DA Registry Utility token, admin `handl-issuer::12207ac1…`. Preapproval, transfers,
  x402 payments and swaps: Cantex, Tradecraft pools (CC/HANDL and token pairs such as HANDL/USDXLR) and
  queued mode. Tradecraft's minimum input for HANDL is 100.

## 2.10.0

### Minor Changes

- Three more registry tokens: TRKXRWA (Trakx), BETH and cSOL. cSOL is the one onRails lists for MainNet,
  `rails-csol::1220422e…`; its transfers also name onRails' provider party, which is trusted for this
  registrar only.
- A token sold for CC on Cantex: Cantex pays CC only to a wallet with a CC TransferPreapproval, so
  `swap` creates one first (30 days), renews one that lapses within an hour, and waits until the
  relay shows it. When the status cannot be read, or the wallet has no CC to create one, it refuses
  before anything is sent, and before a ticket is bought. The result reports a created preapproval as
  `ccPreapproval`, with the CC it cost.
- Before a Tradecraft swap sends anything or buys a ticket, the wallet checks the pool's tokens in
  `/v1/disclosures` and refuses a pool that trades another issuer's token of the same name (Tradecraft's
  CC/cSOL pool today). A Cantex quote must return the requested token, and a ticket from the endpoint
  must be for the venue asked for.
- `auto` also quotes Cantex for a token input, and leaves Cantex out of a sale for CC when the
  preapproval check refuses. With no venue named, a token input still goes to Tradecraft.
- Uses `@ftptech/x402-canton-core` 1.9.3, which trusts Tradecraft 1.3.22 for queued withdrawals.

## 2.9.0

### Minor Changes

- `create --hint <name>` names a new party `<name>::<fingerprint>` instead of `agent::…`. A home that
  already holds a wallet under another name refuses it. `import --hint <name>` restores such a wallet,
  and `export` prints the party id and the restore command next to the key.
- Onboarding refuses a relay answer whose party name is not the one the wallet asked for.
- `withdraw --memo <text>` sets the transfer reason (`splice.lfdecentralizedtrust.org/reason`), where
  exchanges read a deposit tag. The memo is part of what the wallet verifies before signing. An empty
  memo, one that starts with `-`, spaces at either end and control or invisible characters are refused.

## 2.8.2

### Patch Changes

- Uses `@ftptech/x402-canton-core` 1.9.2: from 2026-12-01 (Splice 0.10) a payment to a merchant whose
  preapproval provider's featured app right names operational parties is no longer refused.
- `undici` 7.30.2, which fixes the advisories on 7.25.

## 2.8.1

### Patch Changes

- A plain token withdraw the relay prepared as a pending offer (the receiver
  holds no TransferPreapproval for the token) is refused with
  `RegistryOfferRefusedError`, which says so and that nothing was signed. It is
  used only when the same bytes pass the offer-shape check; every other refusal
  keeps its own error.
- Uses `@ftptech/x402-canton-core` 1.9.1: a swap's pending offer must carry the
  root transfer's terms.
- `engines.node` is `>=20.18.1`, what its `undici` 7 dependency needs.

## 2.8.0

### Minor Changes

- `pay` exits 2 when a payment was signed and the request did not end in a
  2xx: the payment may have settled, do not pay again. 1 stays for failures
  before anything was signed.
- A paid request answered 5xx is re-sent with the same payment up to twice
  (`paidResends`, 0 turns it off), then reported as `PAYMENT_UNCONFIRMED`. The
  wallet never signs a second payment for it. A `Request` passed to the paying
  fetch keeps its headers and body.
- Reads of the wallet's own party carry a signed `X-Canton-Read-Proof`
  (`readSigner`, `readSignerFromWallet`). The relay only counts them for now.
- Before signing, a transfer's root, its delivery, what it creates and what it
  archives are bound to what the wallet asked for, and a swap's memo and
  deadline are pinned. A relay can no longer hand back a transfer that pays a
  different amount or leaves a contract the payer signs for someone else.
- `merge` waits out a 429 or a 503 `scan_busy` from the relay instead of
  stopping. `preapproval` no longer buys a second preapproval when the relay
  cannot tell whether one exists; `--force` still does.
- Uses `@ftptech/x402-canton-core` 1.9.0, `@ftptech/x402-canton-client` 1.4.0
  and `@ftptech/x402-canton-ledger` 0.6.5.

## 2.7.2

### Patch Changes

- Uses `@ftptech/x402-canton-ledger` 0.6.4: a prepared transaction from the
  relay whose node graph is cyclic, shared or too large is refused before it is
  hashed, instead of hanging the wallet.
- The policy lock timeout names claim too: another pay, withdraw, swap or claim
  on this wallet is still running, and nothing was moved.

## 2.7.1

### Patch Changes

- `swap` refuses, before buying the 0.01 CC ticket, a swap the wallet cannot
  cover (CC input plus the fee, or unlocked token input) and a Tradecraft swap
  below the pool's advertised minimum, which the pool does not take. A direct
  swap, which pays no fee, may still try below the minimum. Found on MainNet:
  CLI 2.7.0 paid the fee for both.
- A relay answer that carries a rejected completion (for example
  `LOCAL_VERDICT_INACTIVE_CONTRACTS` when a settlement recreated the allocation
  a top-up was spending) says that transaction did not commit, and that steps
  the command finished before it stand, instead of "may still commit". A
  `LOCKED_CONTRACTS` rejection says another pending transaction holds an input:
  wait for it, then check `balance`.
- Messages: a direct or auto swap without a floor names
  `CANTON_AGENT_TRADECRAFT_MEMO_KEY`; an unfilled input is said to wait in an
  offer until it expires.

## 2.7.0

### Minor Changes

- `tc fills --pair A/B`, and a line in `tc status`: each queued order and what
  became of it (filled, cancelled with the venue's reason, withdrawn, expired),
  with what its settlement paid. A fill is matched to the settlement that sent
  exactly its input; the count of fills awaiting settlement is withheld when the
  history cannot tell. Reads the relay's `/v1/wallet/<party>/tradecraft-updates`
  (sunstrike228/canton-x402#251).
- `tc withdraw` creates the request in the venue's package when the wallet
  trusts it (Tradecraft 1.3.17 now), else in the newest trusted one.
- `pay` sends `User-Agent: canton-agent-wallet` when the caller sets none:
  Tradecraft's API answers 403 to Node's default.
- `defaultAsset`: a preferred asset used only when the API offers it and the
  caller chose none. `peekWalletPayment` picks the entry `pay` would pay
  (sunstrike228/canton-x402#249).
- `tc fills` and `tc status` show the relay's and the venue's text only in its
  expected shape: a cancellation reason in Tradecraft's slippage form or plain
  words, ids, times and amounts by format. Anything else is not shown, and a
  malformed record withholds the count.

## 2.6.1

### Patch Changes

- `claimAll` holds a Canton Coin claim to the network's DSO: the accepted
  instruction must be one the DSO signed that pays the agent, and the agent must
  get a DSO-signed Amulet. A registry claim is held to its registrar (offer and
  created holding signed by it, holding owned by the agent). This uses
  `@ftptech/x402-canton-core` 1.7.0. A network with no known DSO keeps the
  previous check (sunstrike228/canton-x402#241).

## 2.6.0

### Minor Changes

- `reclaimExpiredOffers(relay, wallet)`: withdraws this wallet's own registry
  offers that the receiver never took and can no longer take (a minute past
  `executeBefore`), so the input they lock comes back. Seen on MainNet: a swap
  venue left token sells untaken and the input stayed locked. Each withdraw is
  verified before signing against the signed offer (the registrar's
  `TransferOffer`, sent by the agent, expired) and the returned holding (signed
  by the registrar, owned by the agent). A relay without
  `/v1/wallet/:party/outgoing` answers 404 and nothing is done. The CLI `claim`
  runs it after accepting incoming transfers.
- `RelayClient.outgoing(party)` and `RelayClient.resolveWithdraw(...)`.
- A token sell defaults to Tradecraft: with the venue not named, a token input
  routes to Tradecraft (Cantex has left token sells unaccepted), and `auto` no
  longer quotes Cantex for a token input. A named `cantex` still goes to Cantex,
  with a warning that the input may stay locked in the offer.
- Requires `@ftptech/x402-canton-core` 1.6.0.

## 2.5.0

### Minor Changes

- `withHomeLock(home, name, fn)`: a cross-process lock inside the wallet home,
  generalised from the pay lock (`withPayLock` now calls it). The local MCP
  server uses it to queue money moves across processes that share one home.
- The home lock never spins the process: a lock it cannot take or reclaim (a
  non-empty lock directory, a file or symlink at the lock path) waits between
  tries and times out with the reason. A waiter whose time is up no longer
  reclaims a lock that only looks stale (after a laptop sleep), so a live
  holder is never pushed out.
- Includes everything in 2.4.1 (published from the release line).

## 2.4.1

### Patch Changes

- Onboarding refuses a relay-built PartyToParticipant whose
  `party_signing_keys` holds any key besides the agent's own, and refuses a
  repeated or malformed copy of the field. The decoder used to drop it, so a
  relay could onboard the party with its own signing key next to the agent's
  and later sign for it.
- `withdraw` takes only `--to`, `--amount`, `--admin`, `--id` and
  `--relay-url`, and refuses anything else. `withdraw --to P 5` or `--amt 5`
  used to drop the amount and send the FULL balance.
- A connection that drops during submit or execute is reported as an unknown
  outcome (check `canton-agent-wallet balance` before retrying) instead of
  "could not reach the relay, retry", which could send twice.
- `makePayingFetchForWallet` forwards `onSigned` and `payableInstruments` to
  the relay signer; `onSigned` is called for every transfer the signer signs.
- Requires `@ftptech/x402-canton-client` 1.3.0: a payment is signed at most
  once per request, and a paid request that fails in transit is
  PAYMENT_UNCONFIRMED.
- Published from the release line `release/agent-wallet-2.4.1` (2.4.0 plus
  these fixes). The lock and asset changes on `main` still ship later.

## 2.4.0

### Minor Changes

- Tradecraft queued mode: the new `tc` command (`setup`, `orders`, `status`,
  `cancel`, `withdraw`) trades on Tradecraft through a SwapOrderBatcher and one
  committed token-standard V2 allocation per pool instrument (topped up on later
  setups) instead of a transfer to the pool party. Orders are exact-input with
  per-order minimums taken from the cumulative quote, queued in one transaction;
  `withdraw` asks the venue to release funded allocations back to the wallet.
  Every shape is verified before signing (core 1.4.0): the venue is the sole
  executor, every allocation and holding created is the wallet's, amounts and
  minimums are pinned, and the withdrawal request is pinned to Tradecraft's
  package. Needs a relay with the queued surface enabled. `swap` (pool-address
  swaps) is unchanged. Requires core 1.4.0.
- Published from the release line `release/agent-wallet-2.4.0` (2.3.2 plus
  this feature only). The lock and asset changes already on `main` are not part
  of 2.4.0; they ship in a later release.

## 2.3.2

### Patch Changes

- CBTC transfers sign again. On 2026-10-14 BitSafe replaced CBTC's reward
  beneficiary (`cbtc-beneficiary` with `cbtc-beneficiary-2`) in its
  `InstrumentConfiguration`, and verify-before-sign refused every CBTC transfer
  (pay, withdraw, swap, merge) as naming an unexpected party. With
  `@ftptech/x402-canton-core` 1.3.1 the pinned registrar's own configuration is
  admitted inside that contract only, so the hard-coded `cbtc-beneficiary`
  entry is gone. Requires core 1.3.1.
- Published from the hotfix branch `release/agent-wallet-2.3.2` (2.3.1 plus
  this fix only). The lock and asset changes already on `main` are not part of
  2.3.2; they ship in 2.4.0.

## 2.3.1

### Patch Changes

- Canton Coin dust no longer makes a token look cut off. Against a facilitator
  that narrows its bounded reads, a wallet's token holdings are read by their
  registry's holding template, so `swap` into a token sees the delivery, and
  `balance` and `merge --all-tokens` ask for the tokens only (`class=registry`).
  Against an older relay the behaviour is as in 2.3.0.
- `swap`: a wait that ends on an incomplete read of the output token (the
  wallet crossed the participant's list cap mid-wait) is reported as
  `deliveryUnobservable` rather than as a timeout, and a sub-minimum rise seen
  before that is still reported as `partialRise`. Claims and the returned-input
  watch run for the whole window, as in 2.3.0, and the message says to run
  `claim` for an input handed back later.
- `merge --all-tokens` no longer asks for `--yes` when nothing in view can be
  merged (e.g. the view is Canton Coin dust); it says to run plain `merge`
  first.
- The input caps (70 Canton Coin / 90 registry inputs per transaction) come
  from `@ftptech/x402-canton-ledger`, shared with the relay. Requires ledger
  0.5.1.

## 2.3.0

### Minor Changes

- Wallets with more holdings than the participant lists in one read (the
  200-element cap) work again. Reads go through the relay's bounded
  `/holdings?slice=1`; `merge` works through the wallet slice by slice and
  `merge --all-tokens` consolidates every token of a mixed wallet; `withdraw`
  and `swap` sell pick a covering subset of holdings; `balance` shows "≥" for a
  token it cannot see in full instead of hiding it; `swap` says when delivery
  cannot be observed. Needs a facilitator that serves the slice; against an
  older relay these commands behave as before.
- `pay --max <amount> [--asset <symbol>]` and `pay --pay-to <party>` cap and pin
  a payment before anything is signed. A cap applies to the instrument actually
  paid (its admin and id, never the 402's label): a cap set only for some
  tokens refuses Canton Coin and any other payable token rather than signing
  them uncapped.
- `--asset` / `--max` with a known symbol (USDCx, CBTC, …) also match that
  instrument from a registrar trusted through
  `CANTON_AGENT_REGISTRY_TRUSTED_PARTIES`, so they work on testnet/devnet; the
  MainNet registrar's entry is preferred when both are offered.
- Merchant self-preapproval is verified in full before signing (root template,
  consequences, creates, receiver/provider/expiry and parties). On testnet set
  `CANTON_AGENT_DSO_PARTY`.
- `--relay-url` and `CANTON_AGENT_RELAY_URL` are honoured by every command;
  `set-relay` stores a relay for the wallet; `makePayingFetch` uses
  `opts.relayUrl`.
- Relay calls time out; a submission whose outcome is unknown says so instead of
  failing. `preapproval` no longer assumes `--id USDCx` for every registrar.
- Removed the `@internal` `reserveHolding` export.

## 2.2.0

### Minor Changes

- Venue attribution is on by default. Every outbound CIP-56 registry-token
  transfer the wallet authors (x402 pay, withdraw, swap-sell) now carries
  `ftp/venue = ftp/agentic-wallet` in `transfer.meta.values` with no env set.
  `CANTON_AGENT_VENUE_KEY` / `CANTON_AGENT_VENUE_TAG` still override the key /
  value, and `CANTON_AGENT_VENUE_KEY=off` disables stamping. Canton Coin is
  never stamped.

## 2.1.0

### Minor Changes

- The starter grant. A relay that pays every new wallet a grant says so in
  its onboard/finalize answer (`starterGrant`), and the grant lands shortly
  after as a pending transfer only the wallet's key can accept. `ensureWallet`
  now waits for it and accepts it before returning, so a new wallet comes
  back funded; `create` prints what arrived. Options: `starterGrant: "wait"`
  (default) | `"background"` (return at once, accept afterwards, for a
  long-lived process) | `"leave"` (the offer stays for `claim`), plus
  `starterGrantTimeoutMs` (90 s), `starterGrantPollMs` and `onStarterGrant`.
  A grant that does not come, or cannot be accepted, never fails the wallet.
  An existing or imported wallet gets no grant.
- `acceptStarterGrant(relay, wallet, grant, opts)` for a caller that wants to
  run that step itself. It never throws.

## 2.0.0

### Major Changes

- The hosted quest is gone, and with it everything that only served it:
  the `fund` CLI command, `questFund` / `fundViaQuest` / `QuestFundError` /
  `writeRescueKey`, and `RelayClient.faucetClaim` with its `faucetSecret`
  option. A new wallet is funded by its owner: `address` (or the MCP's
  `request_funding`), then `claim`.

### Minor Changes

- `peekWalletPayment(response, wallet)` says what a paying fetch for this
  wallet would pay for a 402 without paying: payee, atomic amount, and
  whether the chosen entry is a registry token (same selection as paying).
- `RelayClient.missingRoutes(paths)` and `PAY_AND_CLAIM_RELAY_ROUTES`: ask a
  facilitator whether it still serves the routes this wallet's pay and
  claim steps call (one empty POST each; only Fastify's route-not-found
  counts as missing). The client methods use the same route strings.
- Requires @ftptech/x402-canton-client ^1.2.0 (`peekChosenRequirement`).

## 1.6.1

### Patch Changes

- Republish of 1.6.0 with resolved dependency ranges. 1.6.0 went out through
  `npm publish` instead of `pnpm publish`, so its `@ftptech/x402-canton-*`
  dependencies were left as `workspace:^` and it does not install; it is
  deprecated. No code change.

## 1.6.0

### Minor Changes

- The swap's venue routing is now a module of its own (`swap-route.ts`) and is
  exported along with the swap primitive: `resolveSwapIntent`,
  `resolveSwapTicket`, `swapFloorNotes`, `parseSwapVenue`, `parseSlippagePct`,
  `executeSwap`, `SWAP_MAX_FEE_CC`, the Cantex constants. The CLI `swap`
  command runs on it unchanged (same venues, fallbacks, minimums, receiver
  pins), and the MCP server's new `swap` tool runs on the same code: one
  router, so a routing rule cannot drift between the two. Advisory lines
  (`auto:` comparison, fallback taken, minimum not met, what bounds the fill)
  come back as structured `notes` for callers that do not own the terminal.
- `executeSwap` notices a CC input coming BACK. A venue that will not fill
  the trade (Tradecraft, below its minimum) hands the CC back (directly,
  to a wallet holding a CC preapproval), which the output watch could not
  see, so the wait ran its full window and reported "not received yet".
  The CC balance standing back at its pre-send level (from the second tick
  on) now ends the wait early with `inputReturned: true`, and `swap` says
  the input was returned rather than hedging.

## 1.5.0

### Minor Changes

- `swap --venue cantex|tradecraft|auto` (default `cantex`). Cantex Connect is
  keyless and delivers CC <-> USDCx, CBTC, USDXLR and cETH both ways; eXAG and
  eXAU are wired but their pools are illiquid today (the input comes back).
  Tradecraft stays available, with a hardcoded pool-order fallback so a swap
  can still be built when its API is down, and retries on flaky quotes. The
  receiver is pinned per venue to a client-side constant (Cantex: the Connect
  party; Tradecraft: the pool derived from your trusted `amm_cid`), and a
  ticket naming any other party is refused before anything moves.
- Honest slippage per venue: on Cantex there is no on-ledger floor (the memo
  names the buy symbol, not a minimum), so `--slippage` only sets the delivery
  threshold the wait loop reports against, and the CLI says so. On Tradecraft
  the memo floor is enforced on-ledger when the ticket carries a memo key.

## 1.4.3

### Patch Changes

- Registry-token sends sign again. Since the registry-utility 0.14.4 bundle
  every USDCx/CBTC/USDXLR/cETH transfer carries an `EventLog_HoldingsChange`
  accounting node on the registrar's Holding, and verify-before-sign refused
  it ("unexpected exercise(s)"): withdrawals, token-to-CC swaps and token x402
  payments all stopped. The node is admitted (it is a leaf: no creates,
  archives or nested exercises; everything money-relevant stays pinned).
  Ships @ftptech/x402-canton-core 1.2.1.

## 1.4.2

### Patch Changes

- A payment refused because the payee's TransferPreapproval expired is now
  named as such instead of surfacing as a bare relay 400: the message carries
  the ledger's own cause, so an agent can tell a lapsed merchant from a broken
  relay.
- `withdraw` reports whether the funds landed in the receiver's wallet
  (direct settle) or await their `claim` (pending offer). A bare "withdrew N
  to <party>" read as delivery in the case where nothing had been delivered
  yet. The relay's answer is tri-state; "unknown" is reported as unknown.

## 1.4.1

### Patch Changes

- `create` now prints the Terms of Service acceptance line with a link to
  https://ftp-tech.mintlify.site/terms. The wallet is self-custody and the
  facilitator is a relay; the Terms say so, and set the acceptable-use and
  fair-use rules the facilitator's abuse controls enforce.

## 1.4.0

### Minor Changes

- Venue attribution (`CANTON_AGENT_VENUE_KEY` + `CANTON_AGENT_VENUE_TAG`, off by
  default): the wallet stamps the configured `<name>/venue` key into the metadata
  of every outbound CIP-56 registry-token transfer it authors: swap-sell,
  withdraw, and x402 pay (the facilitator merges the client-sent tag into the
  prepared transfer, bounded and validated, with `x402.memo` always last). A
  key/tag the relay would reject is refused at the source with a stderr warning
  instead of stamping on one path and 400-failing another.
- `swap` now waits until the output actually lands (no manual `claim`): pending
  offers are claimed into the baseline pre-send, arrival requires the balance
  rise to reach the ticket minimum (a sub-minimum rise is reported separately,
  never as the fill), locked holdings are excluded from the read, and a relay
  error during the wait degrades to a missed poll; the sent `updateId` is never
  lost. `--no-wait` returns as soon as the input is sent.

## 1.3.1

### Patch Changes

- Docs: `swap` is now listed in the CLI usage string and the README, along with
  the guards that shipped with it: `--max-fee` (the ceiling on what the
  untrusted swap endpoint may charge), `--swap-merchant` (pin the fee payee) and
  `--no-preapprove`. Corrects the description of `--direct`, which queries
  Tradecraft live rather than replaying a snapshot shipped in the release, and
  drops a stale docblock that claimed output preapproval was opt-in.

## 1.3.0

### Minor Changes

- `swap --in <SYMBOL> --out <SYMBOL> --amount <n> [--slippage <pct>]`: swap Canton
  Coin against a CIP-56 registry token (USDCx, CBTC, USDXLR, cETH, eXAG, eXAU) on
  the Tradecraft AMM. The ticket comes from an x402-gated endpoint by default and
  is validated client-side before anything is sent: the pool party must be the
  `tc-swp` party of the requested pair under the client's own AMM contract id, and
  the instruments must equal the ones resolved locally, so a compromised endpoint
  can quote a bad price but cannot redirect funds. `--direct` resolves the ticket
  locally instead, without the fee.
- The ticket fee is bounded: the endpoint is untrusted for money safety, so the
  402 it answers with is capped (default 0.5 CC, `--max-fee`) and, when the
  operator names the merchant (`--swap-merchant` / `CANTON_AGENT_SWAP_MERCHANT`),
  pinned to that payee.
- The slippage floor rides in the transfer memo, so a ticket without a memo key
  carries no protection at all. Both the endpoint and the `--direct` path now say
  so instead of only reporting a floor when one exists.

## 1.2.0

### Minor Changes

- `pay --asset <symbol>` (CLI) / `makePayingFetch({ preferAsset })` (SDK): when a
  402 offers several `accepts[]` entries (e.g. CC and USDCx), pay in the one whose
  asset symbol (or structured `instrumentId.id`) matches, case-insensitively.
  An explicitly requested asset the 402 does not offer fails closed with the
  offered list (never a silent fallback to the merchant's first entry); when omitted,
  the first compatible entry, exactly today's default. Selection only: spending a
  registry token still requires `CANTON_AGENT_PAYABLE_INSTRUMENTS`, and a
  preferred-but-unconsented asset fails closed with the usual consent error. The
  pre-pay peek (lock decision) runs the same selector as the paying fetch.

## 1.1.0

### Minor Changes

- Registry-token (CIP-56) parity for the housekeeping commands: `balance` lists every
  instrument the wallet holds; `withdraw --admin <registrar> --id <instrument>`;
  `claim` accepts registry offers (expired ones skipped, one failed offer never blocks
  the rest, offers of an untrusted registrar are skipped and named); `merge --admin --id`
  consolidates a registry token with full-sum self-transfers. Canton Coin is recognised
  by the local DSO anchor, never by a row's own label. `claim` exits 1 when every
  attempted accept failed. Exact BigInt ledger-Decimal arithmetic everywhere an amount
  is summed.
