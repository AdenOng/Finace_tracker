import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";

import { holdsSecurities } from "~/lib/accounts";
import type { Database } from "~/server/db";
import { financialAccount, institution } from "~/server/db/schema";
import { type AccessScope, writableBy } from "~/server/lib/access";
import { consolidateHoldings } from "~/server/modules/portfolio/consolidated";
import { latestHoldings, ratesInto } from "~/server/modules/portfolio/holdings";
import { displayCurrency } from "~/server/modules/spending/summary";

/** Your investment accounts, archived ones included, by name. */
export async function investmentAccounts(
  db: Pick<Database, "select">,
  scope: AccessScope,
) {
  const rows = await db
    .select({
      id: financialAccount.id,
      name: financialAccount.name,
      type: financialAccount.type,
      archivedAt: financialAccount.archivedAt,
      institutionName: institution.name,
      institutionKey: institution.key,
    })
    .from(financialAccount)
    .leftJoin(institution, eq(institution.id, financialAccount.institutionId))
    .where(writableBy(scope, financialAccount.ownerId))
    .orderBy(financialAccount.name);
  return rows.filter((a) => holdsSecurities(a.type));
}

/** Current holdings across your open investment accounts, or in one of them. */
export async function personalPortfolio(
  db: Database,
  scope: AccessScope,
  accountId?: string,
) {
  const [all, currency] = await Promise.all([
    investmentAccounts(db, scope),
    displayCurrency(db, { userId: scope.userId }),
  ]);
  const accounts = all.filter((a) => !a.archivedAt);
  if (accountId && !accounts.some((a) => a.id === accountId))
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Investment account not found",
    });
  const holdings = await latestHoldings(
    db,
    scope,
    accounts.map((a) => a.id),
  );
  const { rates, asOf: fxAsOf } = await ratesInto(
    db,
    currency,
    // Costs stay in the listing's currency even when a quote values it in another.
    [...holdings.values()].flatMap((h) => [
      ...h.totals.map((t) => t.currency),
      ...h.positions.map((p) => p.currency),
    ]),
  );
  return {
    ...consolidateHoldings(accounts, holdings, currency, rates, accountId),
    fxAsOf,
    archivedCount: all.length - accounts.length,
  };
}
