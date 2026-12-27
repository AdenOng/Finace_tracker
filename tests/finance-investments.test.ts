import { describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import * as schema from "../src/server/db/schema";
import {
  followListing,
  type HoldingCheck,
  type ListingEvent,
} from "../src/server/modules/portfolio/realised-gains";
import {
  alice,
  bank,
  bob,
  broker,
  db,
  ratesRequest,
  setupFinance,
} from "./fixtures/finance";

let next = 0;
const event = (
  type: ListingEvent["type"],
  date: string,
  quantity: string | null,
  amount: string,
  overrides: Partial<ListingEvent> = {},
): ListingEvent => ({
  id: `${type}-${++next}`,
  type,
  date,
  quantity,
  price: null,
  amount,
  fees: null,
  currency: "USD",
  ...overrides,
});
const check = (
  asOf: string,
  quantity: string,
  averageCost: string | null,
): HoldingCheck => ({ asOf, quantity, averageCost, currency: "USD" });
const gains = (events: ListingEvent[], checks: HoldingCheck[] = []) => {
  const results = followListing(events, checks).sales;
  return events
    .filter((e) => e.type === "sell")
    .map((e) => results.get(e.id)!.gain?.amount ?? null);
};

describe("realised gains", () => {
  test("average cost builds up from purchases, fees included", () => {
    // 10 for 1,001 and 10 for 2,001: an average of 150.10 each.
    expect(
      gains([
        event("buy", "2026-01-05", "10", "-1001"),
        event("buy", "2026-02-05", "10", "-2001"),
        event("sell", "2026-03-05", "5", "999"),
        event("sell", "2026-03-06", "-15", "2997"),
      ]),
    ).toEqual(["248.5", "745.5"]);
  });

  test("a purchase without a cash amount uses its price and fee", () => {
    expect(
      gains([
        event("buy", "2026-01-05", "10", "0", { price: "10", fees: "2" }),
        event("sell", "2026-01-06", "10", "150"),
      ]),
    ).toEqual(["48"]);
  });

  test("the broker's own average cost is preferred to earlier purchases", () => {
    expect(
      gains(
        [
          event("buy", "2026-01-05", "10", "-1000"),
          event("sell", "2026-03-05", "10", "1500"),
        ],
        [check("2026-02-28", "10", "120")],
      ),
    ).toEqual(["300"]);
  });

  test("a sale without a recorded cost is left out instead of guessed", () => {
    // Nothing known to be held.
    expect(gains([event("sell", "2026-03-05", "10", "1500")])).toEqual([null]);
    // More sold than was bought.
    expect(
      gains([
        event("buy", "2026-01-05", "5", "-500"),
        event("sell", "2026-03-05", "10", "1500"),
      ]),
    ).toEqual([null]);
    // Holdings listed without an average cost.
    expect(
      gains(
        [event("sell", "2026-03-05", "10", "1500")],
        [check("2026-02-28", "10", null)],
      ),
    ).toEqual([null]);
    // Bought in one currency, sold in another.
    expect(
      gains([
        event("buy", "2026-01-05", "10", "-1000"),
        event("sell", "2026-03-05", "10", "1500", { currency: "SGD" }),
      ]),
    ).toEqual([null]);
  });

  test("the first entry exposes purchases that were never imported", () => {
    const events = [
      event("buy", "2026-03-05", "10", "-2000"),
      event("sell", "2026-03-20", "5", "1200"),
    ];
    expect(gains(events)).toEqual(["200"]);
    expect(gains(events, [check("2026-03-31", "5", "200")])).toEqual(["200"]);
    // 95 left after selling 5 means about 90 were held before the first recorded purchase.
    expect(gains(events, [check("2026-03-31", "95", "110")])).toEqual([null]);
  });

  test("splits and transfers in stop the cost until the next entry records one", () => {
    for (const type of ["split", "transfer_in"] as const) {
      const events = [
        event("buy", "2026-01-05", "10", "-1000"),
        event(type, "2026-02-05", "10", "0"),
        event("sell", "2026-02-20", "10", "700"),
        event("sell", "2026-03-20", "5", "400"),
      ];
      expect(gains(events, [check("2026-02-28", "10", "50")])).toEqual([
        null,
        "150",
      ]);
    }
  });

  test("a transfer out takes its share of the cost with it", () => {
    expect(
      gains([
        event("buy", "2026-01-05", "10", "-1000"),
        event("transfer_out", "2026-02-05", "4", "0"),
        event("sell", "2026-03-05", "6", "900"),
      ]),
    ).toEqual(["300"]);
  });

  test("an entry without the listing says it was no longer held", () => {
    expect(
      gains(
        [event("sell", "2026-03-05", "4", "600")],
        [check("2026-01-31", "10", "100"), check("2026-02-28", "0", null)],
      ),
    ).toEqual([null]);
  });

  test("selling out starts a fresh cost for the next purchase", () => {
    expect(
      gains([
        event("buy", "2026-01-05", "10", "-1000"),
        event("sell", "2026-01-06", "10", "1100"),
        event("buy", "2026-02-05", "10", "-2000"),
        event("sell", "2026-02-06", "10", "1900"),
      ]),
    ).toEqual(["100", "-100"]);
  });
});

describe("activity and returns", () => {
  setupFinance();
  const activity = (
    ownerId: string,
    accountId: string,
    values: Partial<typeof schema.investmentTransaction.$inferInsert>,
  ) =>
    db.insert(schema.investmentTransaction).values({
      ownerId,
      accountId,
      type: "buy",
      tradeDate: "2025-01-05",
      amount: "0",
      currency: "USD",
      fingerprint: `activity-${++next}`,
      ...values,
    });
  const position = {
    symbol: "ACME",
    exchange: "XNAS",
    name: "Acme",
    assetClass: "stock" as const,
    currency: "USD",
    quantity: "6",
    averageCost: "100",
    price: "150",
    value: null,
  };

  test("adds up realised gains, income, charges and what is held now", async () => {
    const usd = {
      date: "2026-10-02",
      base: "USD",
      quote: "SGD",
      rate: "1.5",
      source: "test",
    };
    ratesRequest.mockResolvedValue([usd]);
    await db.insert(schema.fxRate).values(usd);
    const account = await alice.accounts.create(broker);
    await alice.portfolio.recordSnapshot({
      accountId: account.id,
      asOf: "2026-06-30",
      positions: [position],
      cash: [],
    });
    const [listing] = await db.select().from(schema.security);
    const securityId = listing!.id;
    await activity("alice", account.id, {
      securityId,
      quantity: "10",
      amount: "-1000",
    });
    await activity("alice", account.id, {
      securityId,
      type: "sell",
      tradeDate: "2026-06-05",
      quantity: "4",
      amount: "500",
    });
    // Nothing on record says what this one cost.
    await activity("alice", account.id, {
      type: "sell",
      tradeDate: "2026-07-05",
      quantity: "1",
      amount: "50",
      description: "MYSTERY FUND",
    });
    await activity("alice", account.id, {
      securityId,
      type: "dividend",
      tradeDate: "2024-12-20",
      amount: "20",
    });
    await activity("alice", account.id, {
      securityId,
      type: "tax",
      tradeDate: "2024-12-20",
      amount: "-6",
    });
    await activity("alice", account.id, {
      type: "interest",
      tradeDate: "2026-02-01",
      amount: "-2",
    });
    await activity("alice", account.id, {
      type: "dividend",
      tradeDate: "2026-02-01",
      amount: "3",
      currency: "HKD",
    });

    const returns = await alice.investments.returns();
    expect(returns).toMatchObject({
      currency: "SGD",
      since: "2024-12-20",
      activityCount: 7,
      realised: "150",
      dividends: "30",
      interest: "-3",
      costs: "-9",
      unrealised: "450",
      total: "618",
      sales: 2,
      unknownSales: 1,
      holdings: 1,
      holdingsWithoutGain: 0,
      unconverted: ["HKD"],
    });
    expect(
      returns.years.map((y) => [y.year, y.dividends, y.realised, y.total]),
    ).toEqual([
      ["2024", "30", "0", "21"],
      ["2025", "0", "0", "0"],
      ["2026", "0", "150", "147"],
    ]);

    const page = await alice.investments.activity({ limit: 2 });
    expect(page.rows.map((r) => [r.type, r.realised])).toEqual([
      ["sell", null],
      ["sell", { amount: "100", cost: "400" }],
    ]);
    const rest = await alice.investments.activity({
      cursor: page.nextCursor,
      limit: 100,
    });
    expect(rest.rows).toHaveLength(5);
    expect(rest.nextCursor).toBeNull();
    const income = await alice.investments.activity({ kind: "income" });
    expect(income.rows.map((r) => r.type).sort()).toEqual([
      "dividend",
      "dividend",
      "interest",
    ]);
    expect(
      (await alice.investments.activity({ search: "acme" })).rows,
    ).toHaveLength(4);
    expect(
      (await alice.investments.activity({ search: "mystery" })).rows,
    ).toHaveLength(1);

    // An archived account keeps its history; only what it holds now drops out.
    await alice.accounts.remove({ id: account.id });
    expect(
      await alice.investments.returns({ accountId: account.id }),
    ).toMatchObject({ unrealised: null, realised: "150", total: "168" });
  });

  test("what is held now follows the trades made after the latest entry", async () => {
    await db
      .update(schema.financialAccount)
      .set({ currency: "SGD" })
      .where(eq(schema.financialAccount.ownerId, "alice"));
    const account = await alice.accounts.create(broker);
    const sgd = { ...position, currency: "SGD" };
    await alice.portfolio.recordSnapshot({
      accountId: account.id,
      asOf: "2026-06-30",
      positions: [
        { ...sgd, quantity: "3" },
        { ...sgd, symbol: "SPLT", quantity: "10" },
      ],
      cash: [],
    });
    const listings = await db.select().from(schema.security);
    const idOf = (symbol: string) =>
      listings.find((l) => l.symbol === symbol)!.id;
    const trade = (
      values: Partial<typeof schema.investmentTransaction.$inferInsert>,
    ) =>
      activity("alice", account.id, {
        tradeDate: "2026-07-05",
        currency: "SGD",
        securityId: idOf("ACME"),
        ...values,
      });
    const held = async () => {
      const r = await alice.investments.returns();
      return [r.unrealised, r.realised, r.holdings, r.holdingsWithoutGain];
    };
    // 3 at 50 each and 10 at 50 each.
    expect(await held()).toEqual(["650", "0", 2, 0]);
    // On the entry's own day a trade is already part of the entry.
    await trade({
      type: "sell",
      quantity: "1",
      amount: "140",
      tradeDate: "2026-06-30",
    });
    expect((await held())[0]).toBe("650");
    // 1 of the 3 is sold later: 2 are left.
    await trade({ type: "sell", quantity: "1", amount: "150" });
    expect((await held())[0]).toBe("600");
    // One more bought at 130: 3 held for 330, worth 450.
    await trade({ quantity: "1", amount: "-130", tradeDate: "2026-07-06" });
    expect((await held())[0]).toBe("620");
    // A split leaves the number held unknown, so that gain is no longer counted.
    await trade({ type: "split", quantity: "10", securityId: idOf("SPLT") });
    expect(await held()).toEqual(["120", "50", 2, 1]);
    // Bought since the entry, so there is no price for it yet.
    const [added] = await db
      .insert(schema.security)
      .values({ symbol: "NEWCO", assetClass: "stock", currency: "SGD" })
      .returning();
    await trade({ quantity: "5", amount: "-500", securityId: added!.id });
    expect(await held()).toEqual(["120", "50", 3, 2]);
    // Sold out again: neither held nor waiting for a price.
    await trade({
      type: "sell",
      quantity: "5",
      amount: "600",
      securityId: added!.id,
      tradeDate: "2026-07-07",
    });
    expect(await held()).toEqual(["120", "150", 2, 1]);
  });

  test("activity stays with its owner, even when the account is shared", async () => {
    const account = await alice.accounts.create(broker);
    await activity("alice", account.id, { type: "dividend", amount: "5" });
    const { id: workspaceId } = await alice.workspaces.create({
      name: "Family",
      kind: "family",
      displayCurrency: "SGD",
    });
    await alice.workspaces.shareAccount({ workspaceId, accountId: account.id });
    expect((await bob.investments.activity({})).rows).toEqual([]);
    expect(
      (await bob.investments.activity({ accountId: account.id })).rows,
    ).toEqual([]);
    expect(await bob.investments.returns()).toMatchObject({
      accounts: [],
      activityCount: 0,
      since: null,
      total: "0",
      years: [],
    });
    await expect(
      bob.investments.returns({ accountId: account.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    // A bank account has no investment activity to add up.
    const everyday = await alice.accounts.create(bank);
    expect(
      await alice.investments.returns({ accountId: everyday.id }),
    ).toMatchObject({ activityCount: 0, total: "0" });
  });

  test("an unlinked trade counts towards the only listing with its symbol", async () => {
    const account = await alice.accounts.create({ ...broker, currency: "USD" });
    const [document] = await db
      .insert(schema.document)
      .values({
        ownerId: "alice",
        accountId: account.id,
        fileName: "s.csv",
        mimeType: "text/csv",
        sizeBytes: 1,
        sha256: "0".repeat(64),
        storageKey: "s",
      })
      .returning();
    const [job] = await db
      .insert(schema.extractionJob)
      .values({
        ownerId: "alice",
        documentId: document!.id,
        status: "completed",
      })
      .returning();
    const [trade] = await db
      .insert(schema.investmentTransaction)
      .values({
        ownerId: "alice",
        accountId: account.id,
        type: "sell",
        tradeDate: "2026-07-05",
        quantity: "2",
        amount: "300",
        currency: "USD",
        fingerprint: "unlinked",
      })
      .returning();
    await db.insert(schema.stagedRow).values({
      jobId: job!.id,
      ownerId: "alice",
      kind: "investment_transaction",
      data: { symbol: "acme" },
      committedRecordId: trade!.id,
    });
    await alice.portfolio.recordSnapshot({
      accountId: account.id,
      asOf: "2026-06-30",
      positions: [position],
      cash: [],
    });
    const { rows } = await alice.investments.activity({ search: "ACME" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      symbol: "acme",
      realised: { amount: "100", cost: "200" },
    });
  });
});
