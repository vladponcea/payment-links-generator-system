/**
 * Additive, idempotent migration: add fee_amount + net_amount to "payments".
 *
 * Used instead of `prisma db push` because this repo's schema.prisma has drifted
 * from production (prod has extra columns like whop_account_id that db push would
 * try to DROP). This script ONLY runs `ADD COLUMN IF NOT EXISTS` — no drops, no
 * deletes, no other tables touched — plus read-only information_schema checks.
 *
 * Run: node --env-file=.env.local scripts/add-fee-columns.mts
 */
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error("DATABASE_URL is not set");

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: DATABASE_URL }),
});

// The ONLY mutating statement this script runs. Purely additive.
const ALTER_SQL =
  `ALTER TABLE "payments" ` +
  `ADD COLUMN IF NOT EXISTS "fee_amount" DOUBLE PRECISION, ` +
  `ADD COLUMN IF NOT EXISTS "net_amount" DOUBLE PRECISION;`;

async function presentColumns(): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<{ column_name: string }[]>(
    `SELECT column_name FROM information_schema.columns ` +
      `WHERE table_name = 'payments' AND column_name IN ('fee_amount','net_amount') ` +
      `ORDER BY column_name;`,
  );
  return rows.map((r) => r.column_name);
}

async function main() {
  console.log("Before — fee/net columns present:", await presentColumns());
  console.log("Running (additive only, no drops):\n  " + ALTER_SQL);
  await prisma.$executeRawUnsafe(ALTER_SQL);

  const after = await presentColumns();
  console.log("After  — fee/net columns present:", after);

  if (after.includes("fee_amount") && after.includes("net_amount")) {
    console.log("✓ Both columns present.");
  } else {
    throw new Error("Columns missing after ALTER — aborting before backfill.");
  }
}

main()
  .catch((err) => {
    console.error("Failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
