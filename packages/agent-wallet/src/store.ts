/**
 * Persistent, self-custody wallet store at ~/.canton-agent/wallet.json (0600).
 *
 * This file IS the wallet — the agent reuses the same one forever and never
 * silently creates a second. It must be backed up; losing it loses the funds.
 * Override the directory with CANTON_AGENT_HOME (used by tests + power users).
 */
import { homedir } from "node:os";
import { join } from "node:path";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  chmodSync,
} from "node:fs";

/** An onboarding that was signed but not yet confirmed by the relay. The key
 *  and party are already the wallet's: losing them here would strand a party
 *  the relay may have allocated. */
export interface PendingOnboarding {
  /** The verified bundle the signatures belong to. */
  onboardingTransactions: string[];
  multiHashSignatures: Array<{
    format: string;
    signature: string;
    signingAlgorithmSpec: string;
    signedBy: string;
  }>;
  /** The verified hosting is the pinned co-validated trio (finalize says so). */
  covalidated: boolean;
  /** The party name the wallet asked for (the part before `::`). */
  partyHint: string;
  /** The network the hosting was checked for ("canton:mainnet" unless the caller
   *  explicitly named another). Kept so a resume and a fresh prepare check the
   *  same way; absent in older records, which count as MainNet. */
  hostingNetwork?: string;
  /** The caller named the network itself (not the default). */
  networkExplicit?: boolean;
  createdAt: string;
}

export interface AgentWallet {
  network: string;
  relayUrl: string;
  party: string;
  publicKeySpkiB64: string;
  privateKeyPkcs8Pem: string;
  /** Participant-supplied multihash fingerprint (signedBy for signatures). */
  publicKeyFingerprint: string;
  createdAt: string;
  /** How the party is hosted, from its onboarding: "covalidated" (the pinned trio at threshold 2) or
   *  "single". Absent in wallets made before this was recorded, and in restored ones. */
  hostingKind?: "covalidated" | "single";
  /** Set between signing and the relay confirming the onboarding. A wallet
   *  with this field is NOT ready: `loadWallet` refuses it, `create` resumes it. */
  pendingOnboarding?: PendingOnboarding;
}

/** A wallet whose onboarding has not finished. */
export class PendingOnboardingError extends Error {
  constructor(readonly wallet: AgentWallet) {
    super(
      `the wallet ${wallet.party} is not ready: its onboarding was signed but the relay has not ` +
        "confirmed it. Run `canton-agent-wallet create` again to finish it (the key is kept)."
    );
    this.name = "PendingOnboardingError";
  }
}

function dir(): string {
  return process.env.CANTON_AGENT_HOME || join(homedir(), ".canton-agent");
}

/** The wallet home directory (CANTON_AGENT_HOME or ~/.canton-agent). Exported
 *  for the per-wallet pay lock, which keys on the same directory. */
export function walletDir(): string {
  return dir();
}

export function walletPath(): string {
  return join(dir(), "wallet.json");
}

export function walletExists(): boolean {
  return existsSync(walletPath());
}

/** The wallet file as it is, a pending onboarding included. */
export function loadWalletRaw(): AgentWallet | null {
  const p = walletPath();
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, "utf8")) as AgentWallet;
}

/** A READY wallet. Throws PendingOnboardingError for one whose onboarding is
 *  unfinished, so no command treats it as usable. */
export function loadWallet(): AgentWallet | null {
  const w = loadWalletRaw();
  if (w?.pendingOnboarding) throw new PendingOnboardingError(w);
  return w;
}

export function saveWallet(w: AgentWallet): void {
  const d = dir();
  mkdirSync(d, { recursive: true, mode: 0o700 });
  const p = walletPath();
  writeFileSync(p, JSON.stringify(w, null, 2) + "\n", { mode: 0o600 });
  chmodSync(p, 0o600); // enforce even if the file pre-existed with looser perms
}
