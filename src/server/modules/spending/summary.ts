import { and, asc, eq, gte, lt, sql } from "drizzle-orm";

import { shiftMonth } from "~/lib/dates";
import type { Database } from "~/server/db";
import { category, transaction, userSettings } from "~/server/db/schema";
import { type AccessScope, readableAccount } from "~/server/lib/access";
import { ratesInto } from "~/server/modules/portfolio/holdings";
import { convertAmounts } from "~/server/modules/portfolio/valuation";

/** First day of `month` and of the month after, as ISO dates. */
export function monthRange(month: string) {
  return { start: `${month}-01`, end: `${shiftMonth(month, 1)}-01` };
}

/** Money out and in per category and currency for a month, transfers excluded. */
export function monthSummary(
  db: Pick<Database, "select">,
  scope: AccessScope,
  month: string,
  accountId?: string,
) {
  const { start, end } = monthRange(month);
  return db
    .select({
      categoryId: transaction.categoryId,
      categoryName: category.name,
      categoryColor: category.color,
      currency: transaction.currency,
      spent: sql<string>`coalesce(sum(-${transaction.amount}) filter (where ${transaction.amount} < 0), 0)::text`,
      received: sql<string>`coalesce(sum(${transaction.amount}) filter (where ${transaction.amount} > 0), 0)::text`,
      count: sql<number>`count(*)::int`,
    })
    .from(transaction)
    .leftJoin(category, eq(category.id, transaction.categoryId))
    .where(
      and(
        readableAccount(scope, transaction.ownerId, transaction.accountId),
        eq(transaction.isTransfer, false),
        accountId ? eq(transaction.accountId, accountId) : undefined,
        gte(transaction.postedDate, start),
        lt(transaction.postedDate, end),
      ),
    )
    .groupBy(
      transaction.categoryId,
      category.name,
      category.color,
      transaction.currency,
    )
    .orderBy(asc(transaction.currency), asc(category.name));
}

/** The currency totals are shown in: the workspace's own, or the reader's setting. */
export async function displayCurrency(
  db: Pick<Database, "select">,
  scope: AccessScope,
) {
  if (scope.workspace) return scope.workspace.displayCurrency;
  const [settings] = await db
    .select({ currency: userSettings.displayCurrency })
    .from(userSettings)
    .where(eq(userSettings.userId, scope.userId))
    .limit(1);
  return settings?.currency ?? "SGD";
}

/**
 * Money out and in for each of the `months` months ending with `month`, in the display currency.
 * Spending is also split by top-level category, with subcategories counted in their parent.
 */
export async function spendingTrend(
  db: Database,
  scope: AccessScope,
  input: { month: string; months: number },
) {
  const first = shiftMonth(input.month, 1 - input.months);
  const month = sql<string>`to_char(${transaction.postedDate}, 'YYYY-MM')`;
  const root = sql<
    string | null
  >`coalesce(${category.parentId}, ${category.id})`;
  const [rows, target] = await Promise.all([
    db
      .select({
        month,
        categoryId: root,
        currency: transaction.currency,
        spent: sql<string>`coalesce(sum(-${transaction.amount}) filter (where ${transaction.amount} < 0), 0)::text`,
        received: sql<string>`coalesce(sum(${transaction.amount}) filter (where ${transaction.amount} > 0), 0)::text`,
      })
      .from(transaction)
      .leftJoin(category, eq(category.id, transaction.categoryId))
      .where(
        and(
          readableAccount(scope, transaction.ownerId, transaction.accountId),
          eq(transaction.isTransfer, false),
          gte(transaction.postedDate, monthRange(first).start),
          lt(transaction.postedDate, monthRange(input.month).end),
        ),
      )
      .groupBy(month, root, transaction.currency),
    displayCurrency(db, scope),
  ]);
  const { rates, asOf } = await ratesInto(
    db,
    target,
    rows.map((r) => r.currency),
  );
  const missing = new Set<string>();
  const total = (list: typeof rows, field: "spent" | "received") => {
    const result = convertAmounts(
      list.map((r) => ({ amount: r[field], currency: r.currency })),
      target,
      rates,
    );
    for (const { currency } of result.unconverted) missing.add(currency);
    return result.total ?? "0";
  };
  const months = Array.from({ length: input.months }, (_, i) => {
    const key = shiftMonth(first, i);
    const list = rows.filter((r) => r.month === key);
    return {
      month: key,
      spent: total(list, "spent"),
      received: total(list, "received"),
      categories: [...new Set(list.map((r) => r.categoryId))].map(
        (categoryId) => ({
          categoryId,
          spent: total(
            list.filter((r) => r.categoryId === categoryId),
            "spent",
          ),
        }),
      ),
    };
  });
  return {
    currency: target,
    fxAsOf: asOf,
    unconverted: [...missing].sort(),
    months,
  };
}
