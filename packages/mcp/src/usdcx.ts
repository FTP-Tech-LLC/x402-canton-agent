/**
 * Paying in a dollar token: which instrument it is, and how its balance is read
 * for the spend counter. USDCx and Circle's USDC are two tokens; both count
 * against the owner's USDCx caps, in one daily counter.
 */
import { KNOWN_INSTRUMENTS, instrumentKey, type RelayClient } from "@ftptech/canton-agent-wallet";

export const PAY_TOKENS = ["USDCx", "USDC"] as const;
export type PayToken = (typeof PAY_TOKENS)[number];

/** The token on MainNet, as the signer's consent list and instrument caps key it. */
export function payTokenKey(token: PayToken): string {
  const i = KNOWN_INSTRUMENTS[token]!;
  return instrumentKey(i.admin, i.id);
}
export const USDCX_INSTRUMENT_KEY = payTokenKey("USDCx");

/**
 * The wallet's total in `token`, or undefined when it cannot be known: the read
 * failed, or the relay answered a bounded read that may not list every holding
 * of it. The caller then counts the full ceiling instead of a delta.
 */
export async function readPayTokenHolding(relay: RelayClient, party: string, token: PayToken): Promise<number | undefined> {
  const { admin, id } = KNOWN_INSTRUMENTS[token]!;
  try {
    const h = await relay.holdings(party, { admin, id }, { slice: true });
    if (!h.complete) return undefined;
    let total = 0;
    for (const i of h.instruments) {
      if (i.admin === admin && i.id === id) total += Number(i.total);
    }
    return Number.isFinite(total) ? total : undefined;
  } catch {
    return undefined;
  }
}
