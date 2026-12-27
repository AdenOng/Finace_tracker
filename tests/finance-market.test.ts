import { describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { todayIso } from "../src/lib/dates";
import { quotes, type Quote } from "../src/server/modules/portfolio/quotes";
import {
  convertAmounts,
  ratesFromRows,
  sumByCurrency,
  valuePosition,
} from "../src/server/modules/portfolio/valuation";
import { type Database } from "../src/server/db";
import * as schema from "../src/server/db/schema";
import {
  setupFinance,
  ratesRequest,
  db,
  backfillPriceHistory,
  coversRange,
  refreshQuotes,
  cachedInstanceSettings,
  setCachedInstanceSettings,
  recordNetWorth,
  alice,
  bob,
  broker,
} from "./fixtures/finance";

setupFinance();

describe("valuation", () => {
  test("preserves four decimal places when large balances cancel", () => {
    const amounts = [
      { amount: "9999999999999999.9999", currency: "SGD" },
      { amount: "9999999999999999.9999", currency: "SGD" },
      { amount: "-9999999999999999.9999", currency: "SGD" },
    ];
    expect(sumByCurrency(amounts)).toEqual([
      { amount: "9999999999999999.9999", currency: "SGD" },
    ]);
    expect(convertAmounts(amounts, "SGD", new Map())).toEqual({
      total: "9999999999999999.9999",
      unconverted: [],
    });
  });

  test("prefers a live quote, then the statement value, then quantity × price", () => {
    const base = {
      quantity: "2",
      currency: "USD",
      statementPrice: "10",
      statementValue: "21",
    };
    expect(
      valuePosition({ ...base, quote: { price: "11.5", currency: "USD" } }),
    ).toEqual({ amount: "23", currency: "USD" });
    expect(valuePosition({ ...base, quote: null })).toEqual({
      amount: "21",
      currency: "USD",
    });
    expect(
      valuePosition({ ...base, statementValue: null, quote: null }),
    ).toEqual({ amount: "20", currency: "USD" });
    expect(
      valuePosition({
        ...base,
        statementPrice: null,
        statementValue: null,
        quote: null,
      }),
    ).toBeNull();
  });

  test("adds decimals exactly and reports amounts without a rate", () => {
    expect(
      sumByCurrency([
        { amount: "0.1", currency: "USD" },
        { amount: "0.2", currency: "USD" },
        { amount: "1", currency: "HKD" },
      ]),
    ).toEqual([
      { amount: "1", currency: "HKD" },
      { amount: "0.3", currency: "USD" },
    ]);
    const rates = ratesFromRows(
      [
        { date: "2026-01-01", base: "USD", quote: "SGD", rate: "1.3" },
        { date: "2026-02-01", base: "USD", quote: "SGD", rate: "1.35" },
      ],
      "SGD",
    );
    expect(
      convertAmounts(
        [
          { amount: "10", currency: "USD" },
          { amount: "5", currency: "SGD" },
          { amount: "7", currency: "HKD" },
        ],
        "SGD",
        rates,
      ),
    ).toEqual({
      total: "18.5",
      unconverted: [{ amount: "7", currency: "HKD" }],
    });
  });
});

describe("market prices", () => {
  const quotedAt = new Date("2026-10-19T08:00:00Z");
  const quote = (price: string, currency = "SGD"): Quote => ({
    price,
    previousClose: "74",
    currency,
    quotedAt,
    date: "2026-10-19",
    source: "yahoo",
  });
  const holding = {
    exchange: "XSES",
    name: "",
    assetClass: "stock" as const,
    currency: "SGD",
    averageCost: null,
    value: null,
  };

  test("refreshes held prices into net worth, skipping funds and other-currency listings", async () => {
    const request = spyOn(quotes, "quote").mockImplementation(async (symbol) =>
      symbol === "D05.SI" ? quote("75") : quote("9", "USD"),
    );
    try {
      const account = await alice.accounts.create(broker);
      const entry = {
        accountId: account.id,
        asOf: "2026-10-19",
        positions: [
          { ...holding, symbol: "D05", quantity: "10", price: "70" },
          { ...holding, symbol: "MIS", quantity: "1", price: "8" },
          {
            ...holding,
            symbol: "FUND",
            exchange: "",
            assetClass: "fund" as const,
            quantity: "1",
            price: "5",
          },
        ],
        cash: [],
      };
      await alice.portfolio.addSnapshot(entry);
      expect((await alice.portfolio.netWorth()).prices).toMatchObject({
        feed: true,
        holdings: 3,
        quoted: 0,
        oldest: null,
      });

      // Someone else's refresh never looks up what Alice holds.
      expect(await bob.portfolio.refreshPrices()).toMatchObject({ checked: 0 });
      expect(request).not.toHaveBeenCalled();

      expect(await alice.portfolio.refreshPrices()).toEqual({
        enabled: true,
        checked: 2,
        updated: 1,
        unsupported: ["FUND"],
        failed: [],
        mismatched: ["MIS XSES"],
      });
      const worth = await alice.portfolio.netWorth();
      expect(worth.total).toBe("763");
      expect(worth.prices).toMatchObject({
        holdings: 3,
        quoted: 1,
        oldest: quotedAt,
        change: { total: "10", unconverted: [] },
      });
      const [close] = await db.select().from(schema.priceHistory);
      expect(close).toMatchObject({ date: "2026-10-19", close: "75.00000000" });

      // A statement newer than the quote wins until the next refresh.
      await alice.portfolio.addSnapshot({
        ...entry,
        asOf: "2026-10-20",
        positions: [entry.positions[0]!],
      });
      expect((await alice.portfolio.netWorth()).total).toBe("700");

      // The scheduled refresh covers every open account's latest entry, but not archived ones.
      request.mockClear();
      expect(await refreshQuotes(db as unknown as Database)).toMatchObject({
        checked: 1,
        updated: 1,
      });
      await alice.accounts.remove(account);
      request.mockClear();
      expect(await refreshQuotes(db as unknown as Database)).toMatchObject({
        checked: 0,
      });
      expect(request).not.toHaveBeenCalled();
    } finally {
      request.mockRestore();
    }
  });

  test("coins recorded in SGD are priced in USD and converted", async () => {
    const request = spyOn(quotes, "quote").mockResolvedValue(
      quote("100000", "USD"),
    );
    ratesRequest.mockResolvedValue([
      {
        date: "2026-10-19",
        base: "SGD",
        quote: "USD",
        rate: "0.8",
        source: "frankfurter",
      },
    ]);
    try {
      const account = await alice.accounts.create(broker);
      await alice.portfolio.addSnapshot({
        accountId: account.id,
        asOf: "2026-10-19",
        positions: [
          {
            ...holding,
            symbol: "BTC",
            exchange: "",
            assetClass: "crypto",
            quantity: "0.01",
            averageCost: "100000",
            price: "120000",
          },
        ],
        cash: [],
      });
      expect(await alice.portfolio.refreshPrices()).toMatchObject({
        updated: 1,
        mismatched: [],
      });
      expect(request).toHaveBeenCalledWith("BTC-USD", { force: undefined });
      // 0.01 × US$100,000 = US$1,000 = S$1,250 at 0.8 USD per SGD.
      expect((await alice.portfolio.netWorth()).total).toBe("1250");

      // Viewed in USD the value needs no rate, but the S$1,000 cost still does.
      await db
        .insert(schema.userSettings)
        .values({ userId: "alice", displayCurrency: "USD" });
      const [coin] = (await alice.portfolio.consolidated()).positions;
      expect(coin).toMatchObject({
        total: "1000",
        gain: { cost: "800", amount: "200" },
      });
    } finally {
      request.mockRestore();
    }
  });

  test("past closes backfill the chart before the first entry, once per security", async () => {
    const request = spyOn(quotes, "closes").mockImplementation(
      async (symbol) =>
        symbol === "D05.SI"
          ? {
              currency: "SGD",
              source: "yahoo",
              closes: [
                { date: "2025-10-01", close: "60" },
                { date: "2026-09-30", close: "69" },
                { date: "2026-10-02", close: "72" },
              ],
            }
          : {
              currency: "USD",
              source: "yahoo",
              closes: [{ date: "2025-10-01", close: "80000" }],
            },
    );
    await db.insert(schema.fxRate).values({
      base: "SGD",
      quote: "USD",
      date: "2026-10-01",
      rate: "0.8",
      source: "test",
    });
    try {
      const account = await alice.accounts.create(broker);
      await alice.portfolio.addSnapshot({
        accountId: account.id,
        asOf: "2026-10-01",
        positions: [
          { ...holding, symbol: "D05", quantity: "10", price: "70" },
          {
            ...holding,
            symbol: "BTC",
            exchange: "",
            assetClass: "crypto",
            quantity: "0.01",
            price: "120000",
          },
          {
            ...holding,
            symbol: "FUND",
            exchange: "",
            assetClass: "fund",
            quantity: "1",
            price: "5",
          },
        ],
        cash: [],
      });
      const backfill = (ownerId: string) =>
        backfillPriceHistory(db as unknown as Database, { ownerId });
      expect(await backfill("bob")).toEqual({
        checked: 0,
        stored: 0,
        failed: [],
      });
      expect(await backfill("alice")).toEqual({
        checked: 2,
        stored: 4,
        failed: [],
      });
      expect(request).toHaveBeenCalledWith("D05.SI", "2025-10-01");
      expect(request).toHaveBeenCalledWith("BTC-USD", "2025-10-01");
      // These closes leave months uncovered, so they are asked for again; nothing is duplicated.
      expect(await backfill("alice")).toMatchObject({ checked: 2, stored: 0 });

      expect(
        (await alice.portfolio.netWorthHistory()).points.map((p) => [
          p.date,
          p.total,
          p.backfilled,
        ]),
      ).toEqual([
        // S$600 of shares, US$800 of coin (S$1,000) and the unpriced fund at its S$5.
        ["2025-10-01", "1605", true],
        // The coin's only close is too old by now, so it keeps its statement value.
        ["2026-09-30", "1895", true],
        // On the entry date its own prices win over the previous day's close.
        ["2026-10-01", "1905", false],
        ["2026-10-02", "1925", false],
      ]);

      // Recording the entry's own day keeps the backfilled year before it.
      await recordNetWorth(db as unknown as Database, "alice", "2026-10-01");
      expect(
        (await alice.portfolio.netWorthHistory()).points.map((p) => [
          p.date,
          p.estimated,
          p.backfilled,
        ]),
      ).toEqual([
        ["2025-10-01", true, true],
        ["2026-09-30", true, true],
        ["2026-10-01", false, false],
      ]);
    } finally {
      request.mockRestore();
    }
  });

  test("coin closes saved without a currency do not count as history, and a fetch repairs them", async () => {
    const account = await alice.accounts.create(broker);
    await alice.portfolio.addSnapshot({
      accountId: account.id,
      asOf: "2026-10-01",
      positions: [
        {
          ...holding,
          symbol: "BTC",
          exchange: "",
          assetClass: "crypto",
          quantity: "0.01",
          price: "120000",
        },
      ],
      cash: [],
    });
    await db.insert(schema.fxRate).values({
      base: "SGD",
      quote: "USD",
      date: "2026-10-01",
      rate: "0.8",
      source: "test",
    });
    const [coin] = await db
      .select({ id: schema.security.id })
      .from(schema.security)
      .where(eq(schema.security.symbol, "BTC"));
    // A week apart from a year before the entry until today: complete, but in unknown currency.
    const dates: string[] = [];
    for (
      let d = new Date("2025-10-01T00:00:00Z");
      d.toISOString().slice(0, 10) <= todayIso();
      d.setUTCDate(d.getUTCDate() + 7)
    )
      dates.push(d.toISOString().slice(0, 10));
    dates.push(todayIso());
    await db.insert(schema.priceHistory).values(
      [...new Set(dates)].map((date) => ({
        securityId: coin!.id,
        date,
        close: "80000",
        source: "yahoo",
      })),
    );
    const before = await alice.portfolio.netWorthHistory();
    expect(before.points.some((p) => p.backfilled)).toBe(false);

    const request = spyOn(quotes, "closes").mockResolvedValue({
      currency: "USD",
      source: "yahoo",
      closes: [{ date: "2025-10-01", close: "80000" }],
    });
    try {
      expect(
        await backfillPriceHistory(db as unknown as Database, {
          ownerId: "alice",
        }),
      ).toEqual({ checked: 1, stored: 1, failed: [] });
      const [repaired] = await db
        .select()
        .from(schema.priceHistory)
        .where(eq(schema.priceHistory.date, "2025-10-01"));
      expect(repaired).toMatchObject({
        close: "80000.00000000",
        currency: "USD",
      });
      // US$800 of coin is S$1,000, now drawn from a year before the entry.
      expect((await alice.portfolio.netWorthHistory()).points[0]).toMatchObject(
        {
          date: "2025-10-01",
          total: "1000",
          backfilled: true,
        },
      );
    } finally {
      request.mockRestore();
    }
  });

  test("stored closes only count as history when they cover the range without long gaps", () => {
    const from = "2025-10-01";
    const until = "2026-01-31";
    const weekly = (start: string, weeks: number) =>
      Array.from({ length: weeks }, (_, i) =>
        new Date(Date.parse(`${start}T00:00:00Z`) + i * 7 * 86_400_000)
          .toISOString()
          .slice(0, 10),
      );
    expect(coversRange(weekly("2025-10-01", 18), from, until)).toBe(true);
    // A week-long market holiday is not missing data.
    expect(
      coversRange(
        ["2025-10-01", "2025-10-08", "2025-10-19", ...weekly("2025-10-26", 15)],
        from,
        until,
      ),
    ).toBe(true);
    // A close from long before, with nothing since, does not cover the range.
    expect(coversRange(["2024-03-01", "2024-03-04"], from, until)).toBe(false);
    expect(
      coversRange(["2024-03-01", ...weekly("2025-12-01", 9)], from, until),
    ).toBe(false);
    // Months missing in the middle, or at the end.
    expect(
      coversRange(
        [...weekly("2025-10-01", 4), ...weekly("2026-01-01", 5)],
        from,
        until,
      ),
    ).toBe(false);
    expect(coversRange(weekly("2025-10-01", 10), from, until)).toBe(false);
    expect(coversRange([], from, until)).toBe(false);
  });

  test("the move since the previous close is hidden when any quoted holding lacks one", async () => {
    const request = spyOn(quotes, "quote").mockImplementation(async (symbol) =>
      symbol === "D05.SI"
        ? quote("75")
        : { ...quote("8"), previousClose: null },
    );
    try {
      const account = await alice.accounts.create(broker);
      await alice.portfolio.addSnapshot({
        accountId: account.id,
        asOf: "2026-10-19",
        positions: [
          { ...holding, symbol: "D05", quantity: "10", price: "70" },
          { ...holding, symbol: "U11", quantity: "10", price: "8" },
        ],
        cash: [],
      });
      await alice.portfolio.refreshPrices();
      expect((await alice.portfolio.netWorth()).prices).toMatchObject({
        quoted: 2,
        change: null,
      });
    } finally {
      request.mockRestore();
    }
  });

  test("an older response never replaces a newer stored quote, and the feed can be turned off", async () => {
    const request = spyOn(quotes, "quote").mockResolvedValue(quote("75"));
    const settings = cachedInstanceSettings();
    try {
      const account = await alice.accounts.create(broker);
      await alice.portfolio.addSnapshot({
        accountId: account.id,
        asOf: "2026-10-01",
        positions: [{ ...holding, symbol: "D05", quantity: "1", price: "70" }],
        cash: [],
      });
      await alice.portfolio.refreshPrices();
      request.mockResolvedValue({
        ...quote("60"),
        quotedAt: new Date("2026-10-18T08:00:00Z"),
      });
      await alice.portfolio.refreshPrices();
      expect((await alice.portfolio.netWorth()).total).toBe("75");

      setCachedInstanceSettings({ ...settings, priceQuotes: false });
      request.mockClear();
      expect(await alice.portfolio.refreshPrices()).toMatchObject({
        enabled: false,
        checked: 0,
      });
      expect(request).not.toHaveBeenCalled();
      expect((await alice.portfolio.netWorth()).prices?.feed).toBe(false);
    } finally {
      setCachedInstanceSettings(settings);
      request.mockRestore();
    }
  });

  test("a market price far from the statement price is not used", async () => {
    // Bitcoin entered as a stock maps to Yahoo's "BTC", which is an ETF.
    const request = spyOn(quotes, "quote").mockImplementation(async (symbol) =>
      symbol === "BTC" ? quote("36.14", "USD") : quote("81700", "USD"),
    );
    try {
      const account = await alice.accounts.create(broker);
      const coin = {
        ...holding,
        symbol: "BTC",
        exchange: "",
        currency: "USD",
        quantity: "0.5",
        price: "80000",
      };
      const entry = await alice.portfolio.addSnapshot({
        accountId: account.id,
        asOf: "2026-10-01",
        positions: [coin],
        cash: [],
      });
      await alice.portfolio.refreshPrices();
      let holdings = (await alice.accounts.get(account)).holdings!;
      expect(holdings.totals).toEqual([{ currency: "USD", amount: "40000" }]);
      expect((await alice.portfolio.netWorth()).prices).toMatchObject({
        quoted: 0,
        implausible: ["BTC in Broker"],
      });

      // Correcting the type drops the wrong quote; the next refresh asks for the coin.
      const { version } = await alice.portfolio.snapshot({
        accountId: account.id,
        snapshotId: entry.id,
      });
      await alice.portfolio.updateSnapshot({
        snapshotId: entry.id,
        version,
        entry: {
          accountId: account.id,
          asOf: "2026-10-01",
          positions: [{ ...coin, assetClass: "crypto" }],
          cash: [],
        },
      });
      expect(await db.select().from(schema.securityQuote)).toEqual([]);
      await alice.portfolio.refreshPrices();
      expect(request).toHaveBeenLastCalledWith("BTC-USD", {
        force: undefined,
      });
      holdings = (await alice.accounts.get(account)).holdings!;
      expect(holdings.totals).toEqual([{ currency: "USD", amount: "40850" }]);
    } finally {
      request.mockRestore();
    }
  });
});
