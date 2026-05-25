import Whop from "@whop/sdk";
import { demoWhopClient, DEMO_COMPANY_ID } from "@/lib/demo/whop-client";

const DEMO_MODE = process.env.DEMO_MODE === "true";

if (DEMO_MODE) {
  process.env.WHOP_API_KEY = process.env.WHOP_API_KEY || "demo_key";
  process.env.WHOP_COMPANY_ID = process.env.WHOP_COMPANY_ID || "biz_demo";
}

if (!process.env.WHOP_API_KEY) {
  console.warn("Warning: WHOP_API_KEY is not set. Whop API calls will fail.");
}

if (!process.env.WHOP_COMPANY_ID) {
  console.warn("Warning: WHOP_COMPANY_ID is not set.");
}

export const whopClient = DEMO_MODE
  ? (demoWhopClient as unknown as Whop)
  : new Whop({ apiKey: process.env.WHOP_API_KEY || "" });

// Production spans two Whop accounts. A payment is only retrievable with its own
// account's key, so fee lookups try the primary key then fall back to the second.
const whopClient2 =
  !DEMO_MODE && process.env.WHOP_API_KEY_2
    ? new Whop({ apiKey: process.env.WHOP_API_KEY_2 })
    : null;

export const COMPANY_ID = DEMO_MODE
  ? DEMO_COMPANY_ID
  : (process.env.WHOP_COMPANY_ID || "");

function isForbidden(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  if (status === 403) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /forbidden|not authorized/i.test(msg);
}

/**
 * The net breakdown of a Whop payment.
 * - `gross` — total charged to the customer (what we already store as Payment.amount)
 * - `net`   — what the creator nets after Whop/processing fees (amount_after_fees)
 * - `fee`   — gross − net, clamped to ≥ 0
 */
export interface PaymentNet {
  gross: number;
  net: number;
  fee: number;
}

/**
 * Fetch the after-fee net for a Whop payment via payments.retrieve.
 *
 * Uses Whop's authoritative `amount_after_fees`. The fee is derived as
 * gross − net so it stays consistent with the gross figure we display.
 *
 * Returns null (never throws) when: in demo mode (mock client has no payments
 * resource), the payment can't be fetched, or Whop hasn't populated the field.
 * Callers fall back to gross on null.
 */
export async function fetchPaymentNet(
  paymentId: string,
): Promise<PaymentNet | null> {
  if (DEMO_MODE) return null;
  if (!paymentId) return null;

  try {
    let payment;
    try {
      payment = await whopClient.payments.retrieve(paymentId);
    } catch (err) {
      // Payment may belong to the second Whop account — retry with its key.
      if (whopClient2 && isForbidden(err)) {
        payment = await whopClient2.payments.retrieve(paymentId);
      } else {
        throw err;
      }
    }

    const net =
      typeof payment.amount_after_fees === "number"
        ? payment.amount_after_fees
        : null;
    if (net === null) {
      console.warn(`fetchPaymentNet: no amount_after_fees for ${paymentId}`);
      return null;
    }

    const gross = typeof payment.total === "number" ? payment.total : net;
    const fee = Math.max(0, gross - net);

    return { gross, net, fee };
  } catch (error) {
    console.error(`fetchPaymentNet: failed for ${paymentId}:`, error);
    return null;
  }
}
