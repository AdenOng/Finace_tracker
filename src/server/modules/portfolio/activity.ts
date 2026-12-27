import Decimal from "decimal.js";
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import {
  accountSnapshot,
  financialAccount,
  investmentTransaction,
  position,
  security,
  stagedRow,
} from "~/server/db/schema";
import { type AccessScope, writableBy } from "~/server/lib/access";
import { requireWritableAccount } from "~/server/modules/accounts/ownership";
import {
  hasSnapshotEntries,
  type Holdings,
  ratesInto,
} from "~/server/modules/portfolio/holdings";
import {
  investmentAccounts,
  personalPortfolio,
} from "~/server/modules/portfolio/personal";
import {
  followListing,
  type HeldNow,
  type HoldingCheck,
  type ListingEvent,
  type SaleResult,
} from "~/server/modules/portfolio/realised-gains";
import {
  type Amount,
  convertAmounts,
  scaleValue,
} from "~/server/modules/portfolio/valuation";
import { displayCurrency } from "~/server/modules/spending/summary";

type ActivityType = ListingEvent["type"];

/** How the activity list groups the transaction types. */
export const activityKinds = {
  trades: ["buy", "sell", "split"],
  income: ["dividend", "interest"],
  transfers: ["deposit", "withdrawal", "transfer_in", "transfer_out", "fx"],
  costs: ["fee", "tax", "other"],
} as const satisfies Record<string, readonly ActivityType[]>;
export type ActivityKind = keyof typeof activityKinds;

export type ActivityCursor = {
  tradeDate: string;
  createdAt: string;
  id: string;
};

/**
 * A trade whose listing could not be told apart at import keeps its printed symbol only in the
 * reviewed row it came from.
 */
const printedSymbol = sql<
  string | null
>`(select ${stagedRow.data}->>'symbol' from ${stagedRow} where ${stagedRow.committedRecordId} = ${investmentTransaction.id} and ${stagedRow.kind} = 'investment_transaction' limit 1)`;

const unlinked = (listing: string) => listing.startsWith("printed:");

/** A listing traded after its account's latest entry, so that entry no longer describes it. */
type MovedListing = {
  accountId: string;
  /** The security, or `printed:…` when the trades only name a symbol it cannot be told from. */
  listing: string;
  symbol: string | null;
  held: HeldNow;
};

/**
 * Follows every listing in the given accounts: the realised gain of each sale, by transaction id,
 * and what later trades have changed since each account's latest entry.
 */
async function listingHistory(
  db: Database,
  scope: AccessScope,
  accountIds: string[],
) {
  const sales = new Map<string, SaleResult>();
  const moved: MovedListing[] = [];
  if (accountIds.length === 0) return { sales, moved };
  const [events, snapshots, positions] = await Promise.all([
    db
      .select({
        id: investmentTransaction.id,
        accountId: investmentTransaction.accountId,
        securityId: investmentTransaction.securityId,
        symbol: sql<
          string | null
        >`upper(coalesce(${security.symbol}, ${printedSymbol}))`,
        type: investmentTransaction.type,
        date: investmentTransaction.tradeDate,
        quantity: investmentTransaction.quantity,
        price: investmentTransaction.price,
        amount: investmentTransaction.amount,
        fees: investmentTransaction.fees,
        currency: investmentTransaction.currency,
      })
      .from(investmentTransaction)
      .leftJoin(security, eq(security.id, investmentTransaction.securityId))
      .where(
        and(
          writableBy(scope, investmentTransaction.ownerId),
          inArray(investmentTransaction.accountId, accountIds),
          inArray(investmentTransaction.type, [
            "buy",
            "sell",
            "split",
            "transfer_in",
            "transfer_out",
            "other",
          ]),
        ),
      )
      .orderBy(
        asc(investmentTransaction.tradeDate),
        asc(investmentTransaction.createdAt),
        asc(investmentTransaction.id),
      ),
    // Cash-only entries count too: they say that no securities were held.
    db
      .select({
        id: accountSnapshot.id,
        accountId: accountSnapshot.accountId,
        asOf: accountSnapshot.asOf,
      })
      .from(accountSnapshot)
      .where(
        and(
          writableBy(scope, accountSnapshot.ownerId),
          inArray(accountSnapshot.accountId, accountIds),
          hasSnapshotEntries(db),
        ),
      )
      .orderBy(
        asc(accountSnapshot.asOf),
        asc(accountSnapshot.createdAt),
        asc(accountSnapshot.id),
      ),
    db
      .select({
        accountId: accountSnapshot.accountId,
        snapshotId: accountSnapshot.id,
        securityId: position.securityId,
        symbol: security.symbol,
        currency: security.currency,
        quantity: position.quantity,
        averageCost: position.averageCost,
      })
      .from(accountSnapshot)
      .innerJoin(position, eq(position.snapshotId, accountSnapshot.id))
      .innerJoin(security, eq(security.id, position.securityId))
      .where(
        and(
          writableBy(scope, accountSnapshot.ownerId),
          inArray(accountSnapshot.accountId, accountIds),
        ),
      ),
  ]);

  for (const accountId of accountIds) {
    const trades = events.filter((e) => e.accountId === accountId);
    const recordedDays = snapshots.filter((s) => s.accountId === accountId);
    const latestEntry = recordedDays.at(-1)?.asOf;
    const entries = positions.filter((p) => p.accountId === accountId);
    // A symbol alone names a listing when this account has only ever held one with it.
    const listings = new Map<string, Set<string>>();
    for (const row of [...trades, ...entries]) {
      if (!row.securityId || !row.symbol) continue;
      const symbol = row.symbol.toUpperCase();
      listings.set(
        symbol,
        (listings.get(symbol) ?? new Set()).add(row.securityId),
      );
    }
    const groups = new Map<string, typeof trades>();
    for (const trade of trades) {
      const known = trade.symbol ? listings.get(trade.symbol) : undefined;
      const listing =
        trade.securityId ??
        (known?.size === 1
          ? [...known][0]!
          : `printed:${trade.symbol ?? trade.id}`);
      groups.set(listing, [...(groups.get(listing) ?? []), trade]);
    }
    for (const [listing, list] of groups) {
      const recorded = new Map(
        entries
          .filter((p) => p.securityId === listing)
          .map((p) => [p.snapshotId, p]),
      );
      const checks: HoldingCheck[] = unlinked(listing)
        ? []
        : recordedDays.map(({ id, asOf }) => {
            const row = recorded.get(id);
            return {
              asOf,
              quantity: row?.quantity ?? "0",
              averageCost: row?.averageCost ?? null,
              currency: row?.currency ?? "",
            };
          });
      const result = followListing(list, checks);
      for (const [id, sale] of result.sales) sales.set(id, sale);
      if (latestEntry && list.at(-1)!.date > latestEntry)
        moved.push({
          accountId,
          listing,
          symbol: list.at(-1)!.symbol,
          held: result.held,
        });
    }
  }
  return { sales, moved };
}

/**
 * The latest entries brought up to date with the trades made after them, so that a sale is not
 * counted both as realised and as still held. Values follow the quantity at the entry's price or
 * the current quote. What the records cannot settle keeps its place without a cost, so it is
 * reported as not counted rather than guessed.
 */
function afterLaterTrades(
  holdings: ReadonlyMap<string, Holdings>,
  moved: MovedListing[],
) {
  type Position = Holdings["positions"][number];
  /** An unlinked trade may be of any holding with its symbol. */
  const concerns = (m: MovedListing, p: Position) =>
    unlinked(m.listing)
      ? m.symbol === p.symbol.toUpperCase()
      : m.listing === p.securityId;
  const update = (p: Position, changes: MovedListing[]): Position | null => {
    const about = changes.filter((m) => concerns(m, p));
    if (about.length === 0) return p;
    const { quantity, cost, currency } = about[0]!.held;
    if (about.some((m) => unlinked(m.listing)) || quantity === null)
      return { ...p, averageCost: null };
    if (new Decimal(quantity).isZero()) return null;
    const value = p.value && scaleValue(p.value.amount, p.quantity, quantity);
    return {
      ...p,
      quantity,
      averageCost:
        cost !== null && currency === p.currency
          ? scaleValue(cost, quantity, "1")
          : null,
      value: value ? { ...p.value!, amount: value } : null,
    };
  };
  /** Bought since the entry, which therefore has no price for it. */
  const bought = ({ listing, symbol, held }: MovedListing): Position[] =>
    held.currency && held.quantity && new Decimal(held.quantity).gt(0)
      ? [
          {
            id: listing,
            securityId: listing,
            symbol: symbol ?? "",
            exchange: "",
            name: null,
            assetClass: "other",
            currency: held.currency,
            quantity: held.quantity,
            averageCost: null,
            statementPrice: null,
            statementValue: null,
            quotedAt: null,
            implausibleQuote: false,
            value: null,
            dayChange: null,
          },
        ]
      : [];
  return new Map(
    [...holdings].map(([accountId, entry]) => {
      const changes = moved.filter((m) => m.accountId === accountId);
      const added = changes.filter(
        (m) => !entry.positions.some((p) => concerns(m, p)),
      );
      return [
        accountId,
        {
          ...entry,
          positions: [
            ...entry.positions.flatMap((p) => update(p, changes) ?? []),
            ...added.flatMap(bought),
          ],
        },
      ];
    }),
  );
}

/** One page of your investment activity, newest first, with the realised gain of each sale. */
export async function investmentActivity(
  db: Database,
  scope: AccessScope,
  input: {
    accountId?: string;
    kind?: ActivityKind;
    search: string;
    cursor?: ActivityCursor | null;
    limit: number;
  },
) {
  const { cursor } = input;
  // strpos rather than LIKE, so % and _ in the search are ordinary characters.
  const contains = (value: unknown) =>
    sql`strpos(lower(coalesce(${value}, '')), lower(${input.search})) > 0`;
  const rows = await db
    .select({
      id: investmentTransaction.id,
      createdAt: sql<string>`${investmentTransaction.createdAt}::text`,
      accountId: investmentTransaction.accountId,
      accountName: financialAccount.name,
      type: investmentTransaction.type,
      tradeDate: investmentTransaction.tradeDate,
      settleDate: investmentTransaction.settleDate,
      symbol: sql<
        string | null
      >`coalesce(${security.symbol}, ${printedSymbol})`,
      name: security.name,
      quantity: investmentTransaction.quantity,
      price: investmentTransaction.price,
      amount: investmentTransaction.amount,
      fees: investmentTransaction.fees,
      currency: investmentTransaction.currency,
      description: investmentTransaction.description,
    })
    .from(investmentTransaction)
    .innerJoin(
      financialAccount,
      eq(financialAccount.id, investmentTransaction.accountId),
    )
    .leftJoin(security, eq(security.id, investmentTransaction.securityId))
    .where(
      and(
        writableBy(scope, investmentTransaction.ownerId),
        input.accountId
          ? eq(investmentTransaction.accountId, input.accountId)
          : undefined,
        input.kind
          ? inArray(investmentTransaction.type, [...activityKinds[input.kind]])
          : undefined,
        input.search
          ? or(
              contains(security.symbol),
              contains(printedSymbol),
              contains(security.name),
              contains(investmentTransaction.description),
            )
          : undefined,
        cursor
          ? sql`(${investmentTransaction.tradeDate}, ${investmentTransaction.createdAt}, ${investmentTransaction.id}) < (${cursor.tradeDate}::date, ${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(
      desc(investmentTransaction.tradeDate),
      desc(investmentTransaction.createdAt),
      desc(investmentTransaction.id),
    )
    .limit(input.limit + 1);
  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  const { sales } = await listingHistory(db, scope, [
    ...new Set(page.filter((r) => r.type === "sell").map((r) => r.accountId)),
  ]);
  return {
    rows: page.map((row) => ({
      ...row,
      /** Only for sales; null when the cost of what was sold is not on record. */
      realised: sales.get(row.id)?.gain ?? null,
    })),
    nextCursor:
      rows.length > input.limit && last
        ? { tradeDate: last.tradeDate, createdAt: last.createdAt, id: last.id }
        : null,
  };
}

/**
 * What investing has returned: realised gains, dividends, interest and separate charges by year,
 * plus the unrealised gain on what is still held. Everything is converted at the latest rates;
 * whatever cannot be worked out is counted, never filled in.
 */
export async function investmentReturns(
  db: Database,
  scope: AccessScope,
  accountId?: string,
) {
  if (accountId)
    await requireWritableAccount(db, scope, accountId, { allowArchived: true });
  const accounts = await investmentAccounts(db, scope);
  const selected = accounts.filter((a) => !accountId || a.id === accountId);
  const ids = selected.map((a) => a.id);
  const open = selected.filter((a) => !a.archivedAt);
  const year = sql<string>`to_char(${investmentTransaction.tradeDate}, 'YYYY')`;
  const history = listingHistory(db, scope, ids);
  const [flows, { sales }, saleDates, portfolio, currency] = await Promise.all([
    ids.length
      ? db
          .select({
            year,
            type: investmentTransaction.type,
            currency: investmentTransaction.currency,
            amount: sql<string>`sum(${investmentTransaction.amount})::text`,
            count: sql<number>`count(*)::int`,
            since: sql<string>`min(${investmentTransaction.tradeDate})::text`,
          })
          .from(investmentTransaction)
          .where(
            and(
              writableBy(scope, investmentTransaction.ownerId),
              inArray(investmentTransaction.accountId, ids),
            ),
          )
          .groupBy(
            year,
            investmentTransaction.type,
            investmentTransaction.currency,
          )
      : [],
    history,
    ids.length
      ? db
          .select({ id: investmentTransaction.id, year })
          .from(investmentTransaction)
          .where(
            and(
              writableBy(scope, investmentTransaction.ownerId),
              inArray(investmentTransaction.accountId, ids),
              eq(investmentTransaction.type, "sell"),
            ),
          )
      : [],
    open.length
      ? personalPortfolio(db, scope, accountId, async (holdings) =>
          afterLaterTrades(holdings, (await history).moved),
        )
      : null,
    displayCurrency(db, { userId: scope.userId }),
  ]);
  const { rates, asOf: fxAsOf } = await ratesInto(
    db,
    currency,
    flows.map((f) => f.currency),
  );
  const missing = new Set(portfolio?.unconverted.map((a) => a.currency));
  const convert = (amounts: Amount[]) => {
    const result = convertAmounts(amounts, currency, rates);
    for (const { currency: code } of result.unconverted) missing.add(code);
    return result.total ?? "0";
  };
  const summarise = (inPeriod: (year: string) => boolean) => {
    const of = (...types: ActivityType[]) =>
      flows.filter((f) => inPeriod(f.year) && types.includes(f.type));
    const sold = saleDates.filter((s) => inPeriod(s.year));
    const gains = sold.flatMap((s) => {
      const result = sales.get(s.id);
      return result?.gain
        ? [{ amount: result.gain.amount, currency: result.currency }]
        : [];
    });
    const parts = {
      dividends: of("dividend"),
      interest: of("interest"),
      costs: of("fee", "tax"),
    };
    return {
      dividends: convert(parts.dividends),
      interest: convert(parts.interest),
      costs: convert(parts.costs),
      realised: convert(gains),
      total: convert([
        ...parts.dividends,
        ...parts.interest,
        ...parts.costs,
        ...gains,
      ]),
      sales: sold.length,
      /** Sales left out of `realised` because their cost is not on record. */
      unknownSales: sold.length - gains.length,
    };
  };
  const recorded = flows.map((f) => Number(f.year));
  const first = Math.min(...recorded);
  const years = recorded.length
    ? Array.from({ length: Math.max(...recorded) - first + 1 }, (_, i) =>
        String(first + i),
      )
    : [];
  const all = summarise(() => true);
  const unrealised = portfolio?.gain ?? null;
  return {
    currency,
    fxAsOf,
    accounts: accounts.map((a) => ({
      id: a.id,
      name: a.name,
      archived: !!a.archivedAt,
    })),
    activityCount: flows.reduce((sum, f) => sum + f.count, 0),
    since:
      flows
        .map((f) => f.since)
        .sort()
        .at(0) ?? null,
    ...all,
    unrealised: unrealised?.amount ?? null,
    holdings: portfolio?.positions.length ?? 0,
    /** Current holdings without an average cost or a value, so without an unrealised gain. */
    holdingsWithoutGain:
      (portfolio?.positions.length ?? 0) - (unrealised?.holdings ?? 0),
    total: convertAmounts(
      [
        { amount: all.total, currency },
        { amount: unrealised?.amount ?? "0", currency },
      ],
      currency,
      rates,
    ).total!,
    unconverted: [...missing].sort(),
    years: years.map((y) => ({ year: y, ...summarise((v) => v === y) })),
  };
}
