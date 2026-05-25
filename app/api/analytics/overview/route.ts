import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getUserFromRequest } from "@/lib/auth";

/**
 * Revenue + sale count for a given filter, counting net of Whop fees.
 *
 * Uses `netAmount` but falls back to gross `amount` for any row where
 * `netAmount` is still null (un-backfilled / fee fetch failed), matching the
 * `netAmount ?? amount` semantics used by the other analytics endpoints so the
 * dashboard total always reconciles with the per-closer/product breakdowns.
 */
async function revenueAndCount(where: Prisma.PaymentWhereInput) {
  const [net, nullNetGross] = await Promise.all([
    prisma.payment.aggregate({ where, _sum: { netAmount: true }, _count: true }),
    prisma.payment.aggregate({
      where: { ...where, netAmount: null },
      _sum: { amount: true },
    }),
  ]);
  return {
    revenue: (net._sum.netAmount || 0) + (nullNetGross._sum.amount || 0),
    count: net._count,
  };
}

export async function GET(request: NextRequest) {
  try {
    const user = getUserFromRequest(request);
    const searchParams = request.nextUrl.searchParams;
    const from = searchParams.get("from");
    const to = searchParams.get("to");

    // Build date filter
    const dateFilter: Prisma.DateTimeFilter = {};
    if (from) {
      const d = new Date(from);
      if (!isNaN(d.getTime())) dateFilter.gte = d;
    }
    if (to) {
      const d = new Date(to);
      if (!isNaN(d.getTime())) dateFilter.lte = d;
    }

    const hasDateFilter = Object.keys(dateFilter).length > 0;

    // Closer filter: closers only see their own data; admins can filter by closerId param
    const closerIdParam = searchParams.get("closerId");
    const closerFilter: Prisma.PaymentWhereInput =
      user?.role === "closer"
        ? { closerId: user.userId }
        : closerIdParam
        ? { closerId: closerIdParam }
        : {};

    // All-time revenue (always unfiltered by date, but filtered by closer)
    const allTime = await revenueAndCount({ status: "succeeded", ...closerFilter });

    // Revenue for selected period
    const period = hasDateFilter
      ? await revenueAndCount({
          status: "succeeded",
          ...closerFilter,
          paidAt: dateFilter,
        })
      : allTime;

    // Comparison period (same duration, immediately prior)
    let prev = { revenue: 0, count: 0 };
    if (hasDateFilter && dateFilter.gte) {
      const start = new Date(dateFilter.gte as Date);
      const end = dateFilter.lte ? new Date(dateFilter.lte as Date) : new Date();
      const duration = end.getTime() - start.getTime();
      const prevStart = new Date(start.getTime() - duration);
      const prevEnd = new Date(start.getTime() - 1);

      prev = await revenueAndCount({
        status: "succeeded",
        ...closerFilter,
        paidAt: { gte: prevStart, lte: prevEnd },
      });
    }

    // Total commission (all-time, filtered by closer)
    const commissionResult = await prisma.payment.aggregate({
      where: { status: "succeeded", ...closerFilter },
      _sum: { commissionAmount: true },
    });

    const allTimeRevenue = allTime.revenue;
    const allTimeSales = allTime.count;
    const periodRevenue = period.revenue;
    const periodSales = period.count;
    const prevRevenue = prev.revenue;
    const prevSales = prev.count;
    const totalCommission = commissionResult._sum.commissionAmount || 0;

    const averageDealSize = periodSales > 0 ? periodRevenue / periodSales : 0;

    const revenueChange =
      prevRevenue > 0
        ? ((periodRevenue - prevRevenue) / prevRevenue) * 100
        : periodRevenue > 0
        ? 100
        : 0;

    const salesChange =
      prevSales > 0
        ? ((periodSales - prevSales) / prevSales) * 100
        : periodSales > 0
        ? 100
        : 0;

    return NextResponse.json({
      success: true,
      data: {
        totalRevenue: allTimeRevenue,
        totalCommission,
        totalSales: hasDateFilter ? periodSales : allTimeSales,
        averageDealSize,
        revenueChange: Math.round(revenueChange * 10) / 10,
        salesChange: Math.round(salesChange * 10) / 10,
      },
    });
  } catch (error) {
    console.error("Failed to fetch analytics overview:", error);
    return NextResponse.json(
      { success: false, error: "Failed to fetch analytics" },
      { status: 500 }
    );
  }
}
