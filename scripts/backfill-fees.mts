/**
 * Retroactive fee backfill.
 *
 * For every succeeded/refunded payment, fetches Whop's after-fee net via
 * payments.retrieve and writes feeAmount + netAmount, then recalculates the
 * closer's commission on the net amount (matching the live webhook handler).
 *
 * Multi-account: production spans two Whop accounts (WHOP_API_KEY + _2). A
 * payment is only retrievable with its own account's key, so we try key 1 and
 * fall back to key 2 on a 403/forbidden.
 *
 * Null closer: some legacy payments have no closer_id. Those still get fee/net
 * written; commission is left untouched (there's no closer to attribute it to).
 *
 * Self-contained on purpose: it spins up its own Prisma + Whop clients instead
 * of importing lib/* (those use the "@/" path alias, which a directly-run
 * script can't resolve). Commission math is shared via lib/commission.
 *
 * Run (loads .env.local):
 *   npm run db:backfill-fees
 *   # or: node --env-file=.env.local scripts/backfill-fees.mts
 *
 * Safe to re-run — it's idempotent (recomputes from Whop each time).
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import Whop from "@whop/sdk";
import { calculateCommission } from "../lib/commission.ts";

const DATABASE_URL = process.env.DATABASE_URL;
const WHOP_API_KEY = process.env.WHOP_API_KEY;
const WHOP_API_KEY_2 = process.env.WHOP_API_KEY_2;

if (!DATABASE_URL) throw new Error("DATABASE_URL is not set");
if (!WHOP_API_KEY) throw new Error("WHOP_API_KEY is not set");

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: DATABASE_URL }),
});
const whop1 = new Whop({ apiKey: WHOP_API_KEY });
const whop2 = WHOP_API_KEY_2 ? new Whop({ apiKey: WHOP_API_KEY_2 }) : null;

const THROTTLE_MS = 200; // be gentle with the Whop API
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isForbidden(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  if (status === 403) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /forbidden|not authorized/i.test(msg);
}

/** Retrieve a payment, trying account 1 then falling back to account 2 on 403. */
async function retrieveAnyAccount(paymentId: string) {
  try {
    return { whopPayment: await whop1.payments.retrieve(paymentId), account: 1 };
  } catch (err) {
    if (whop2 && isForbidden(err)) {
      return { whopPayment: await whop2.payments.retrieve(paymentId), account: 2 };
    }
    throw err;
  }
}

async function main() {
  const payments = await prisma.payment.findMany({
    where: { status: { in: ["succeeded", "refunded"] } },
    include: { closer: true },
    orderBy: { createdAt: "asc" },
  });

  console.log(`Found ${payments.length} succeeded/refunded payments to backfill.\n`);

  let updated = 0;
  let noFeeData = 0;
  let noCloser = 0;
  let failed = 0;

  for (const [i, payment] of payments.entries()) {
    const prefix = `[${i + 1}/${payments.length}] ${payment.whopPaymentId}`;
    try {
      const { whopPayment, account } = await retrieveAnyAccount(payment.whopPaymentId);

      const fetchedNet =
        typeof whopPayment.amount_after_fees === "number"
          ? whopPayment.amount_after_fees
          : null;
      const gross =
        typeof whopPayment.total === "number" ? whopPayment.total : payment.amount;

      // When Whop has no after-fee figure yet, fall back to net = gross (fee 0)
      // so the payment is never dropped from revenue. A later re-run picks up
      // real fees once Whop populates them.
      const net = fetchedNet ?? gross;
      const fee = Math.max(0, gross - net);

      // closer can be null at runtime (legacy nullable closer_id) even though the
      // local schema types it non-null. Only recompute commission when present.
      const closer = payment.closer as typeof payment.closer | null;
      const commissionAmount = closer
        ? calculateCommission(closer.commissionType, closer.commissionValue, net)
        : null;

      await prisma.payment.update({
        where: { id: payment.id },
        data: closer
          ? { feeAmount: fee, netAmount: net, commissionAmount: commissionAmount! }
          : { feeAmount: fee, netAmount: net },
      });

      const acct = `acct${account}`;
      if (fetchedNet === null) {
        console.warn(`${prefix} [${acct}] — no amount_after_fees; net=gross fallback ($${gross.toFixed(2)})`);
        noFeeData++;
      } else if (!closer) {
        console.log(`${prefix} [${acct}] — gross $${gross.toFixed(2)} / net $${net.toFixed(2)} / fee $${fee.toFixed(2)} / NO CLOSER (commission unchanged)`);
        noCloser++;
      } else {
        console.log(
          `${prefix} [${acct}] — gross $${gross.toFixed(2)} / net $${net.toFixed(2)} / fee $${fee.toFixed(2)} / commission $${commissionAmount!.toFixed(2)}`,
        );
        updated++;
      }
    } catch (err) {
      console.error(`${prefix} — FAILED:`, err instanceof Error ? err.message : err);
      failed++;
    }
    await sleep(THROTTLE_MS);
  }

  console.log(
    `\nDone. Updated: ${updated}, No closer (net only): ${noCloser}, No fee data (net=gross): ${noFeeData}, Failed: ${failed}`,
  );
}

main()
  .catch((err) => {
    console.error("Backfill crashed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
