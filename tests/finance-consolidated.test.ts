import { describe, expect, test } from "bun:test";
import * as schema from "../src/server/db/schema";
import {
  setupFinance,
  ratesRequest,
  db,
  alice,
  bob,
  charlie,
  bank,
  broker,
} from "./fixtures/finance";

setupFinance();

const consolidatedStock = {
  symbol: "SHARED",
  exchange: "XNAS",
  name: "Example company",
  assetClass: "stock" as const,
  currency: "USD",
  quantity: "0.1",
  averageCost: null,
  price: "100",
  value: null,
};

describe("consolidated portfolio", () => {
  test("preserves all ten fractional quantity digits when summing large holdings", async () => {
    const a = await alice.accounts.create({ ...broker, name: "Large holding" });
    const b = await alice.accounts.create({
      ...broker,
      name: "Fractional holding",
    });
    for (const [accountId, quantity] of [
      [a.id, "123456789012345678.1234567890"],
      [b.id, "0.0000000001"],
    ] as const) {
      await alice.portfolio.recordSnapshot({
        accountId,
        asOf: "2026-10-19",
        positions: [
          {
            ...consolidatedStock,
            quantity,
            price: null,
            averageCost: null,
          },
        ],
        cash: [],
      });
    }
    const result = await alice.portfolio.consolidated();
    expect(result.positions).toHaveLength(1);
    expect(result.positions[0]!.quantity).toBe("123456789012345678.1234567891");
    expect(result.positions[0]!.brokers).toHaveLength(2);
  });

  test("combines exact fractional quantities across active owned brokers, retains exchange identity and uses only current entries", async () => {
    const a = await alice.accounts.create({ ...broker, name: "Broker A" });
    const b = await alice.accounts.create({ ...broker, name: "Broker B" });
    const c = await alice.accounts.create({ ...broker, name: "Local broker" });
    const archived = await alice.accounts.create({
      ...broker,
      name: "Archived broker",
    });
    const hidden = await bob.accounts.create({
      ...broker,
      name: "Private broker",
    });
    const banking = await alice.accounts.create(bank);
    await alice.portfolio.recordSnapshot({
      accountId: a.id,
      asOf: "2026-08-31",
      positions: [{ ...consolidatedStock, quantity: "999" }],
      cash: [],
    });
    await alice.portfolio.recordSnapshot({
      accountId: a.id,
      asOf: "2026-10-19",
      positions: [consolidatedStock],
      cash: [{ currency: "USD", amount: "10" }],
    });
    await alice.portfolio.recordSnapshot({
      accountId: b.id,
      asOf: "2026-09-30",
      positions: [{ ...consolidatedStock, quantity: "0.2" }],
      cash: [{ currency: "SGD", amount: "5" }],
    });
    await alice.portfolio.recordSnapshot({
      accountId: c.id,
      asOf: "2026-10-01",
      positions: [
        {
          ...consolidatedStock,
          exchange: "XSES",
          currency: "SGD",
          quantity: "5",
          price: "2",
        },
      ],
      cash: [],
    });
    await alice.portfolio.recordSnapshot({
      accountId: archived.id,
      asOf: "2026-10-19",
      positions: [],
      cash: [{ currency: "SGD", amount: "99" }],
    });
    await alice.accounts.remove(archived);
    await bob.portfolio.recordSnapshot({
      accountId: hidden.id,
      asOf: "2026-10-19",
      positions: [consolidatedStock],
      cash: [],
    });
    await alice.portfolio.recordSnapshot({
      accountId: banking.id,
      asOf: "2026-10-19",
      positions: [],
      cash: [{ currency: "SGD", amount: "999" }],
    });
    ratesRequest.mockResolvedValue([
      {
        date: "2026-10-19",
        base: "SGD",
        quote: "USD",
        rate: "0.8",
        source: "frankfurter",
      },
    ]);
    const all = await alice.portfolio.consolidated();
    expect(all).toMatchObject({
      total: "65",
      currency: "SGD",
      selectedBrokerCount: 3,
      archivedCount: 1,
      unpriced: 0,
      unrecorded: 0,
      incomplete: false,
      oldestEntry: "2026-09-30",
      newestEntry: "2026-10-19",
      securities: { total: "47.5" },
      cash: { total: "17.5" },
    });
    expect(all.positions).toHaveLength(2);
    expect(all.positions.find((p) => p.exchange === "XNAS")).toMatchObject({
      symbol: "SHARED",
      quantity: "0.3",
      total: "37.5",
      weight: "57.7",
    });
    expect(all.positions.find((p) => p.exchange === "XSES")).toMatchObject({
      symbol: "SHARED",
      quantity: "5",
      total: "10",
    });
    expect(
      all.positions
        .find((p) => p.exchange === "XNAS")!
        .brokers.map((lot) => [lot.accountId, lot.quantity, lot.asOf]),
    ).toEqual([
      [a.id, "0.1000000000", "2026-10-19"],
      [b.id, "0.2000000000", "2026-09-30"],
    ]);
    expect(all.brokers.map((x) => x.id)).not.toContain(hidden.id);
    expect(all.brokers.map((x) => x.id)).not.toContain(banking.id);
    expect(all.brokers.map((x) => x.id)).not.toContain(archived.id);
    expect(
      all.cashBalances.map((x) => [x.currency, x.amount, x.total]),
    ).toEqual([
      ["SGD", "5", "5"],
      ["USD", "10", "12.5"],
    ]);
    const single = await alice.portfolio.consolidated({ accountId: a.id });
    expect(single).toMatchObject({
      total: "25",
      selectedBrokerCount: 1,
      positions: [{ quantity: "0.1" }],
    });
    expect(single.brokers).toHaveLength(3);
    for (const other of [hidden.id, archived.id, banking.id])
      await expect(
        alice.portfolio.consolidated({ accountId: other }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await db
      .insert(schema.userSettings)
      .values({ userId: "alice", displayCurrency: "USD" });
    const usd = await alice.portfolio.consolidated();
    expect(usd).toMatchObject({
      currency: "USD",
      total: "52",
      securities: { total: "38" },
      cash: { total: "14" },
    });
  });

  test("shows missing prices, exchange rates and entries without inventing allocation or zero values", async () => {
    const a = await alice.accounts.create(broker);
    const b = await alice.accounts.create({
      ...broker,
      name: "Foreign broker",
    });
    await alice.accounts.create({ ...broker, name: "Not recorded yet" });
    await alice.portfolio.recordSnapshot({
      accountId: a.id,
      asOf: "2026-10-19",
      positions: [
        {
          ...consolidatedStock,
          symbol: "UNPRICED",
          currency: "SGD",
          price: null,
        },
      ],
      cash: [{ currency: "SGD", amount: "0" }],
    });
    await alice.portfolio.recordSnapshot({
      accountId: b.id,
      asOf: "2026-10-19",
      positions: [consolidatedStock],
      cash: [],
    });
    const all = await alice.portfolio.consolidated();
    expect(all).toMatchObject({
      total: "0",
      incomplete: true,
      unpriced: 1,
      unrecorded: 1,
      unconverted: [{ currency: "USD", amount: "10" }],
    });
    expect(all.positions.every((p) => p.weight === null)).toBe(true);
    expect(all.positions.find((p) => p.symbol === "UNPRICED")).toMatchObject({
      total: null,
      unpriced: 1,
    });
    expect(all.positions.find((p) => p.symbol === "SHARED")).toMatchObject({
      total: null,
      unconverted: [{ currency: "USD", amount: "10" }],
    });
    const cashOnly = await alice.accounts.create({
      ...broker,
      name: "Cash only",
    });
    await alice.portfolio.recordSnapshot({
      accountId: cashOnly.id,
      asOf: "2026-10-19",
      positions: [],
      cash: [{ currency: "SGD", amount: "25" }],
    });
    expect(
      await alice.portfolio.consolidated({ accountId: cashOnly.id }),
    ).toMatchObject({
      total: "25",
      securities: { total: "0" },
      cash: { total: "25" },
      positions: [],
    });
    expect(await charlie.portfolio.consolidated()).toMatchObject({
      total: null,
      brokers: [],
      positions: [],
      cashBalances: [],
    });
  });
});
