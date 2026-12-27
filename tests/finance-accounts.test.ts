import { describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as schema from "../src/server/db/schema";
import {
  setupFinance,
  ratesRequest,
  db,
  settingsRouter,
  preset,
  contextFor,
  alice,
  bob,
  bank,
  broker,
  spendingEntry,
} from "./fixtures/finance";

setupFinance();

describe("account access", () => {
  test("allows type changes only before any financial history exists", async () => {
    const empty = await alice.accounts.create(bank);
    await alice.accounts.update({ ...broker, id: empty.id });
    expect((await alice.accounts.get(empty)).type).toBe("brokerage");

    const withSnapshot = await alice.accounts.create(broker);
    await alice.portfolio.recordSnapshot({
      accountId: withSnapshot.id,
      asOf: "2026-10-01",
      positions: [],
      cash: [{ currency: "SGD", amount: "0" }],
    });
    const withSpending = await alice.accounts.create(bank);
    await spendingEntry(withSpending.id);
    const withInvestment = await alice.accounts.create(broker);
    await db.insert(schema.investmentTransaction).values({
      ownerId: "alice",
      accountId: withInvestment.id,
      type: "other",
      tradeDate: "2026-10-01",
      amount: "1",
      currency: "SGD",
      fingerprint: "test-investment",
    });
    for (const [account, original, changed] of [
      [withSnapshot, broker, bank],
      [withSpending, bank, broker],
      [withInvestment, broker, bank],
    ] as const) {
      await expect(
        alice.accounts.update({ ...changed, id: account.id }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await alice.accounts.update({
        ...original,
        id: account.id,
        notes: "Keep history",
      });
      expect(await alice.accounts.remove(account)).toEqual({
        outcome: "archived",
      });
    }
  });
  test("other users can neither see nor change an account", async () => {
    const { id } = await alice.accounts.create(bank);
    expect(await bob.accounts.list()).toHaveLength(0);
    await expect(bob.accounts.get({ id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      bob.accounts.update({ ...bank, id, name: "Taken" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(bob.accounts.remove({ id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      bob.spending.create({
        accountId: id,
        postedDate: "2026-10-01",
        description: "Not mine",
        merchant: null,
        amount: "-1",
        currency: null,
        categoryId: null,
        isTransfer: false,
        notes: null,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      bob.portfolio.recordSnapshot({
        accountId: id,
        asOf: "2026-10-01",
        positions: [],
        cash: [{ currency: "SGD", amount: "1" }],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await alice.accounts.get({ id })).name).toBe("Everyday");
  });

  test("an account with history is archived, an empty one deleted", async () => {
    const empty = await alice.accounts.create(bank);
    expect(await alice.accounts.remove(empty)).toEqual({ outcome: "deleted" });
    const used = await alice.accounts.create(bank);
    await alice.portfolio.recordSnapshot({
      accountId: used.id,
      asOf: "2026-10-01",
      positions: [],
      cash: [{ currency: "SGD", amount: "10" }],
    });
    expect(await alice.accounts.remove(used)).toEqual({ outcome: "archived" });
    const [row] = await alice.accounts.list();
    expect(row?.archivedAt).toBeInstanceOf(Date);
  });

  test("rejects unknown currencies", async () => {
    await expect(
      alice.accounts.create({ ...bank, currency: "XYZ" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("portfolio", () => {
  test("entry history supports editing and deleting current entries with conflict and owner protection", async () => {
    const account = await alice.accounts.create(broker);
    const entry = {
      accountId: account.id,
      asOf: "2026-09-30",
      positions: [],
      cash: [{ currency: "SGD", amount: "100" }],
    };
    const older = await alice.portfolio.addSnapshot(entry);
    const newer = await alice.portfolio.addSnapshot({
      ...entry,
      asOf: "2026-10-19",
      cash: [{ currency: "SGD", amount: "200" }],
    });
    await expect(
      alice.portfolio.addSnapshot({
        ...entry,
        cash: [{ currency: "SGD", amount: "999" }],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const history = await alice.portfolio.history({ accountId: account.id });
    expect(history.currentId).toBe(newer.id);
    expect(history.entries.map((r) => [r.id, r.cashCount, r.source])).toEqual([
      [newer.id, 1, "manual"],
      [older.id, 1, "manual"],
    ]);
    const detail = await alice.portfolio.snapshot({
      accountId: account.id,
      snapshotId: newer.id,
    });
    const bobAccount = await bob.accounts.create(broker);
    await expect(
      bob.portfolio.snapshot({
        accountId: bobAccount.id,
        snapshotId: newer.id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      bob.portfolio.removeSnapshot({
        accountId: bobAccount.id,
        snapshotId: newer.id,
        version: detail.version,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const update = {
      snapshotId: newer.id,
      version: detail.version,
      entry: {
        ...entry,
        asOf: "2026-10-19",
        cash: [{ currency: "SGD", amount: "250" }],
      },
    };
    for (const op of [
      () => bob.portfolio.history({ accountId: account.id }),
      () =>
        bob.portfolio.snapshot({ accountId: account.id, snapshotId: newer.id }),
      () => bob.portfolio.updateSnapshot(update),
      () =>
        bob.portfolio.removeSnapshot({
          accountId: account.id,
          snapshotId: newer.id,
          version: detail.version,
        }),
    ])
      await expect(op()).rejects.toMatchObject({ code: "NOT_FOUND" });
    await alice.portfolio.updateSnapshot(update);
    expect((await alice.accounts.get(account)).holdings?.totals).toEqual([
      { currency: "SGD", amount: "250" },
    ]);
    await expect(alice.portfolio.updateSnapshot(update)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(
      alice.portfolio.removeSnapshot({
        accountId: account.id,
        snapshotId: newer.id,
        version: detail.version,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const changed = await alice.portfolio.snapshot({
      accountId: account.id,
      snapshotId: newer.id,
    });
    expect(changed.id).toBe(detail.id);
    expect(changed.version).not.toBe(detail.version);
    expect(
      (await alice.portfolio.history({ accountId: account.id })).entries[0]
        ?.adjusted,
    ).toBe(true);
    await expect(
      alice.portfolio.updateSnapshot({
        ...update,
        version: changed.version,
        entry: { ...update.entry, asOf: "2026-09-30" },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      (await alice.portfolio.history({ accountId: account.id })).entries,
    ).toHaveLength(2);
    await alice.portfolio.removeSnapshot({
      accountId: account.id,
      snapshotId: newer.id,
      version: changed.version,
    });
    expect((await alice.accounts.get(account)).holdings?.asOf).toBe(
      "2026-09-30",
    );
    expect((await alice.portfolio.netWorth()).total).toBe("100");
    const remaining = await alice.portfolio.snapshot({
      accountId: account.id,
      snapshotId: older.id,
    });
    await alice.portfolio.removeSnapshot({
      accountId: account.id,
      snapshotId: older.id,
      version: remaining.version,
    });
    expect((await alice.accounts.get(account)).holdings).toBeNull();
    expect(await db.select().from(schema.cashBalance)).toHaveLength(0);
  });

  test("history pagination is complete and archived entries can be viewed but not edited", async () => {
    const account = await alice.accounts.create(broker);
    for (let day = 1; day <= 25; day++)
      await alice.portfolio.addSnapshot({
        accountId: account.id,
        asOf: `2026-09-${String(day).padStart(2, "0")}`,
        positions: [],
        cash: [{ currency: "SGD", amount: String(day) }],
      });
    const page = await alice.portfolio.history({ accountId: account.id });
    expect(page.entries).toHaveLength(20);
    const next = await alice.portfolio.history({
      accountId: account.id,
      cursor: page.nextCursor!,
    });
    expect(next.entries).toHaveLength(5);
    expect(next.nextCursor).toBeNull();
    expect(
      new Set([...page.entries, ...next.entries].map((r) => r.id)).size,
    ).toBe(25);
    const selected = page.entries[0]!;
    await alice.accounts.remove(account);
    expect(
      (await alice.portfolio.history({ accountId: account.id })).entries,
    ).toHaveLength(20);
    expect(
      (
        await alice.portfolio.snapshot({
          accountId: account.id,
          snapshotId: selected.id,
        })
      ).id,
    ).toBe(selected.id);
    await expect(
      alice.portfolio.removeSnapshot({
        accountId: account.id,
        snapshotId: selected.id,
        version: selected.version,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("concurrent edits of the same reviewed entry succeed only once", async () => {
    const account = await alice.accounts.create(broker);
    const input = {
      accountId: account.id,
      asOf: "2026-09-30",
      positions: [],
      cash: [{ currency: "SGD", amount: "100" }],
    };
    const added = await alice.portfolio.addSnapshot(input);
    const detail = await alice.portfolio.snapshot({
      accountId: account.id,
      snapshotId: added.id,
    });
    const outcomes = await Promise.allSettled(
      ["200", "300"].map((amount) =>
        alice.portfolio.updateSnapshot({
          snapshotId: added.id,
          version: detail.version,
          entry: { ...input, cash: [{ currency: "SGD", amount }] },
        }),
      ),
    );
    expect(outcomes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = outcomes.find((r) => r.status === "rejected");
    expect(failed?.status === "rejected" ? failed.reason : null).toMatchObject({
      code: "CONFLICT",
    });
  });

  test("editing holdings preserves explicit recorded values, quantities, cost basis and dates", async () => {
    const account = await alice.accounts.create(broker);
    const pos = {
      symbol: "EDIT",
      exchange: "",
      name: "Editable",
      assetClass: "stock" as const,
      currency: "SGD",
      quantity: "10",
      averageCost: "4",
      price: null,
      value: "100.12",
    };
    const created = await alice.portfolio.addSnapshot({
      accountId: account.id,
      asOf: "2026-09-30",
      positions: [pos],
      cash: [],
    });
    let detail = await alice.portfolio.snapshot({
      accountId: account.id,
      snapshotId: created.id,
    });
    expect(detail.positions[0]?.statementValue).toBe("100.1200");
    await alice.portfolio.updateSnapshot({
      snapshotId: detail.id,
      version: detail.version,
      entry: {
        accountId: account.id,
        asOf: "2026-10-01",
        positions: [
          { ...pos, quantity: "20", averageCost: "5", price: "7", value: null },
        ],
        cash: [{ currency: "SGD", amount: "25" }],
      },
    });
    detail = await alice.portfolio.snapshot({
      accountId: account.id,
      snapshotId: created.id,
    });
    expect(detail).toMatchObject({
      asOf: "2026-10-01",
      positions: [
        {
          quantity: "20.0000000000",
          averageCost: "5.00000000",
          statementValue: "140.0000",
        },
      ],
    });
    expect((await alice.portfolio.netWorth()).total).toBe("165");
  });
  test("legacy blank entries cannot hide older holdings; explicit zero balances remain current", async () => {
    const account = await alice.accounts.create(broker);
    await alice.portfolio.recordSnapshot({
      accountId: account.id,
      asOf: "2026-09-30",
      positions: [],
      cash: [{ currency: "SGD", amount: "100" }],
    });
    await db.insert(schema.accountSnapshot).values({
      ownerId: "alice",
      accountId: account.id,
      asOf: "2026-10-19",
      source: "manual",
    });
    expect((await alice.accounts.get(account)).holdings?.asOf).toBe(
      "2026-09-30",
    );
    expect((await alice.portfolio.netWorth()).total).toBe("100");
    await alice.portfolio.recordSnapshot({
      accountId: account.id,
      asOf: "2026-10-19",
      positions: [],
      cash: [{ currency: "SGD", amount: "0" }],
    });
    expect((await alice.accounts.get(account)).holdings?.asOf).toBe(
      "2026-10-19",
    );
    expect((await alice.portfolio.netWorth()).total).toBe("0");
  });
  test("rejects blank entries without replacing holdings and permits an explicit zero balance", async () => {
    const account = await alice.accounts.create(broker);
    await alice.portfolio.recordSnapshot({
      accountId: account.id,
      asOf: "2026-09-30",
      positions: [],
      cash: [{ currency: "SGD", amount: "100" }],
    });
    for (const asOf of ["2026-09-30", "2026-10-19"]) {
      await expect(
        alice.portfolio.recordSnapshot({
          accountId: account.id,
          asOf,
          positions: [],
          cash: [],
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect((await alice.accounts.get(account)).holdings).toMatchObject({
      asOf: "2026-09-30",
      cash: [{ currency: "SGD", amount: "100.0000" }],
    });
    expect(await db.select().from(schema.accountSnapshot)).toHaveLength(1);
    await alice.portfolio.recordSnapshot({
      accountId: account.id,
      asOf: "2026-10-19",
      positions: [],
      cash: [{ currency: "SGD", amount: "0" }],
    });
    expect((await alice.accounts.get(account)).holdings).toMatchObject({
      asOf: "2026-10-19",
      totals: [{ currency: "SGD", amount: "0" }],
    });
  });
  test("reports unpriced holdings on each account and rejects archived snapshot writes", async () => {
    const account = await alice.accounts.create(broker);
    const entry = {
      accountId: account.id,
      asOf: "2026-10-01",
      positions: [
        {
          symbol: "UNPRICED",
          exchange: "",
          name: "",
          assetClass: "stock" as const,
          currency: "SGD",
          quantity: "2",
          averageCost: null,
          price: null,
        },
      ],
      cash: [],
    };
    await alice.portfolio.recordSnapshot(entry);
    expect((await alice.portfolio.netWorth()).accounts[0]).toMatchObject({
      unpriced: 1,
      total: null,
      totals: [],
    });
    await alice.accounts.remove(account);
    await expect(alice.portfolio.recordSnapshot(entry)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
  test("values the latest snapshot and converts with known FX rates", async () => {
    const savings = await alice.accounts.create(bank);
    const brokerage = await alice.accounts.create(broker);
    await alice.portfolio.recordSnapshot({
      accountId: savings.id,
      asOf: "2026-09-01",
      positions: [],
      cash: [{ currency: "SGD", amount: "100" }],
    });
    await alice.portfolio.recordSnapshot({
      accountId: savings.id,
      asOf: "2026-10-01",
      positions: [],
      cash: [{ currency: "SGD", amount: "1500.25" }],
    });
    await alice.portfolio.recordSnapshot({
      accountId: brokerage.id,
      asOf: "2026-10-02",
      positions: [
        {
          symbol: "aapl",
          exchange: "xnas",
          name: "Apple",
          assetClass: "stock",
          currency: "USD",
          quantity: "10",
          averageCost: "150",
          price: "200.5",
        },
        {
          symbol: "NOPRICE",
          exchange: "",
          name: "",
          assetClass: "fund",
          currency: "USD",
          quantity: "3",
          averageCost: null,
          price: null,
        },
      ],
      cash: [{ currency: "USD", amount: "50" }],
    });

    const before = await alice.portfolio.netWorth();
    expect(before.currency).toBe("SGD");
    expect(before.total).toBe("1500.25");
    expect(before.unconverted).toEqual([{ currency: "USD", amount: "2055" }]);
    expect(before.unpriced).toBe(1);
    expect(before.asOf).toBe("2026-10-02");

    await db.insert(schema.fxRate).values([
      {
        date: "2026-09-01",
        base: "USD",
        quote: "SGD",
        rate: "1.2",
        source: "test",
      },
      {
        date: "2026-10-01",
        base: "SGD",
        quote: "USD",
        rate: "0.8",
        source: "test",
      },
    ]);
    const after = await alice.portfolio.netWorth();
    // 1500.25 + 2055 / 0.8
    expect(after.total).toBe("4069");
    expect(after.unconverted).toEqual([]);
    // Bank balances are reported apart from the investment allocation.
    expect(after.allocation.map((a) => [a.assetClass, a.total])).toEqual([
      ["stock", "2506.25"],
      ["cash", "62.5"],
    ]);
    expect(after.banking.total).toBe("1500.25");
    expect(after.accounts.find((a) => a.id === brokerage.id)?.total).toBe(
      "2568.75",
    );
    expect(after.fxAsOf).toBe("2026-10-01");

    const detail = await alice.accounts.get(brokerage);
    expect(detail.holdings?.positions.map((p) => p.symbol)).toEqual([
      "AAPL",
      "NOPRICE",
    ]);
    expect(await bob.portfolio.netWorth()).toMatchObject({
      total: null,
      accounts: [],
    });
  });

  test("fetches and persists FX for the full broker value and changes every total with display currency", async () => {
    const brokerage = await alice.accounts.create(broker);
    await alice.portfolio.recordSnapshot({
      accountId: brokerage.id,
      asOf: "2026-10-19",
      positions: [
        {
          symbol: "TOTAL",
          exchange: "",
          name: "",
          assetClass: "stock",
          currency: "USD",
          quantity: "10",
          averageCost: null,
          price: "100",
        },
      ],
      cash: [
        { currency: "USD", amount: "100" },
        { currency: "SGD", amount: "12.63" },
      ],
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
    const sgd = await alice.portfolio.netWorth();
    expect(sgd.total).toBe("1387.63");
    expect(sgd.accounts[0]?.total).toBe(sgd.total);
    expect(sgd.unconverted).toEqual([]);
    expect(sgd.allocation.map((a) => [a.assetClass, a.total])).toEqual([
      ["stock", "1250"],
      ["cash", "137.63"],
    ]);
    expect(await db.select().from(schema.fxRate)).toHaveLength(1);

    // An outage still uses the rate persisted by the prior request.
    ratesRequest.mockResolvedValue([]);
    expect((await alice.portfolio.netWorth()).total).toBe(sgd.total);
    await db
      .insert(schema.userSettings)
      .values({ userId: "alice", displayCurrency: "USD" });
    const usd = await alice.portfolio.netWorth();
    expect(usd.total).toBe("1110.104");
    expect(usd.accounts[0]?.total).toBe(usd.total);
    expect(usd.unconverted).toEqual([]);
  });

  test("re-entering a date replaces the manual snapshot", async () => {
    const savings = await alice.accounts.create(bank);
    const entry = {
      accountId: savings.id,
      asOf: "2026-10-01",
      positions: [],
      cash: [{ currency: "SGD", amount: "10" }],
    };
    expect((await alice.portfolio.recordSnapshot(entry)).replaced).toBe(false);
    const again = await alice.portfolio.recordSnapshot({
      ...entry,
      cash: [{ currency: "SGD", amount: "20" }],
    });
    expect(again.replaced).toBe(true);
    expect((await alice.accounts.get(savings)).holdings?.totals).toEqual([
      { currency: "SGD", amount: "20" },
    ]);
  });

  test("simultaneous saves leave one manual snapshot for the date", async () => {
    const account = await alice.accounts.create(bank);
    const saved = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        alice.portfolio.recordSnapshot({
          accountId: account.id,
          asOf: "2026-10-01",
          positions: [],
          cash: [{ currency: "SGD", amount: String(i + 1) }],
        }),
      ),
    );
    expect(saved.filter((s) => !s.replaced)).toHaveLength(1);
    const snapshots = await db
      .select()
      .from(schema.accountSnapshot)
      .where(eq(schema.accountSnapshot.accountId, account.id));
    expect(snapshots).toHaveLength(1);
    expect((await alice.accounts.get(account)).holdings?.cash).toHaveLength(1);
  });

  test("cash accounts cannot hold securities and listings keep their currency", async () => {
    const savings = await alice.accounts.create(bank);
    const position = {
      symbol: "D05",
      exchange: "XSES",
      name: "",
      assetClass: "stock" as const,
      currency: "SGD",
      quantity: "100",
      averageCost: null,
      price: "40",
    };
    await expect(
      alice.portfolio.recordSnapshot({
        accountId: savings.id,
        asOf: "2026-10-01",
        positions: [position],
        cash: [],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const brokerage = await alice.accounts.create(broker);
    await alice.portfolio.recordSnapshot({
      accountId: brokerage.id,
      asOf: "2026-10-01",
      positions: [position],
      cash: [],
    });
    await expect(
      alice.portfolio.recordSnapshot({
        accountId: brokerage.id,
        asOf: "2026-10-02",
        positions: [{ ...position, currency: "USD" }],
        cash: [],
      }),
    ).rejects.toThrow("is in SGD in this account's 2026-10-01 entry");
  });

  test("CPF and SRS are reported apart and can be left out of net worth", async () => {
    const savings = await alice.accounts.create(bank);
    const cpf = await alice.accounts.create({
      ...bank,
      name: "CPF",
      type: "cpf",
    });
    const srs = await alice.accounts.create({
      ...bank,
      name: "SRS",
      type: "srs",
    });
    await alice.portfolio.recordSnapshot({
      accountId: savings.id,
      asOf: "2026-10-01",
      positions: [],
      cash: [{ currency: "SGD", amount: "1000" }],
    });
    await alice.portfolio.recordSnapshot({
      accountId: cpf.id,
      asOf: "2026-10-01",
      positions: [],
      cash: [
        { currency: "SGD", amount: "300", bucket: "oa" },
        { currency: "SGD", amount: "200", bucket: "sa" },
        { currency: "SGD", amount: "100", bucket: "ma" },
      ],
    });
    await alice.portfolio.recordSnapshot({
      accountId: srs.id,
      asOf: "2026-10-01",
      positions: [],
      cash: [{ currency: "SGD", amount: "50" }],
    });
    // Sub-accounts belong to CPF only.
    await expect(
      alice.portfolio.recordSnapshot({
        accountId: savings.id,
        asOf: "2026-10-02",
        positions: [],
        cash: [{ currency: "SGD", amount: "1", bucket: "oa" }],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await db.insert(schema.investmentTransaction).values({
      ownerId: "alice",
      accountId: srs.id,
      type: "deposit",
      tradeDate: `${new Date().getFullYear()}-01-15`,
      amount: "50",
      currency: "SGD",
      fingerprint: "srs-top-up",
    });
    // Money moved in from another SRS account is not a new contribution.
    await db.insert(schema.investmentTransaction).values({
      ownerId: "alice",
      accountId: srs.id,
      type: "transfer_in",
      tradeDate: `${new Date().getFullYear()}-02-15`,
      amount: "1000",
      currency: "SGD",
      fingerprint: "srs-transfer",
    });

    const counted = await alice.portfolio.netWorth();
    expect(counted).toMatchObject({
      total: "1650",
      countCpfSrs: true,
      cpfSrs: { total: "650" },
      banking: { total: "1000" },
      srs: { toppedUp: "50.0000" },
    });
    expect(counted.allocation).toEqual([]);
    expect(counted.cpf.map((b) => [b.bucket, b.total])).toEqual([
      ["oa", "300"],
      ["sa", "200"],
      ["ma", "100"],
    ]);

    await settingsRouter
      .createCaller(contextFor("alice"))
      .setCountCpfSrs({ count: false });
    expect(await alice.portfolio.netWorth()).toMatchObject({
      total: "1000",
      countCpfSrs: false,
      cpfSrs: { total: "650" },
    });

    // A preset without CPF and SRS stops new ones but keeps counting the existing ones.
    const features = spyOn(preset, "features").mockResolvedValue({
      cpfSrs: false,
    });
    try {
      expect(
        await settingsRouter.createCaller(contextFor("alice")).get(),
      ).toMatchObject({ cpfSrsEnabled: false });
      expect(await alice.portfolio.netWorth()).toMatchObject({
        total: "1650",
        countCpfSrs: true,
        cpfSrsEnabled: false,
      });
      await expect(
        alice.accounts.create({ ...bank, name: "New SRS", type: "srs" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const empty = await alice.accounts.create(bank);
      await expect(
        alice.accounts.update({ ...bank, id: empty.id, type: "cpf" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await alice.accounts.update({
        ...bank,
        id: cpf.id,
        name: "My CPF",
        type: "cpf",
      });
    } finally {
      features.mockRestore();
    }
  });
});

describe("correcting holdings", () => {
  const d05: Parameters<
    typeof alice.portfolio.addSnapshot
  >[0]["positions"][number] = {
    symbol: "D05",
    exchange: "XSES",
    name: "",
    assetClass: "stock",
    currency: "SGD",
    quantity: "100",
    averageCost: null,
    price: "74",
    value: null,
  };
  const listings = async (symbol: string) =>
    (
      await db
        .select()
        .from(schema.security)
        .where(eq(schema.security.symbol, symbol))
    )
      .map((s) => `${s.currency} ${s.assetClass} ${s.name ?? ""}`.trim())
      .sort();

  test("a holding entered in the wrong currency can be corrected and does not block anyone", async () => {
    const account = await alice.accounts.create(broker);
    const typo = await alice.portfolio.addSnapshot({
      accountId: account.id,
      asOf: "2026-10-01",
      positions: [{ ...d05, currency: "USD" }],
      cash: [],
    });
    const { version } = await alice.portfolio.snapshot({
      accountId: account.id,
      snapshotId: typo.id,
    });
    await alice.portfolio.updateSnapshot({
      snapshotId: typo.id,
      version,
      entry: {
        accountId: account.id,
        asOf: "2026-10-01",
        positions: [d05],
        cash: [],
      },
    });
    expect((await alice.accounts.get(account)).holdings?.totals).toEqual([
      { currency: "SGD", amount: "7400" },
    ]);
    const bobAccount = await bob.accounts.create(broker);
    await bob.portfolio.addSnapshot({
      accountId: bobAccount.id,
      asOf: "2026-10-01",
      positions: [d05],
      cash: [],
    });
    expect(await listings("D05")).toEqual(["SGD stock", "USD stock"]);
  });

  test("a corrected type or name sticks, unless someone else holds the instrument", async () => {
    const account = await alice.accounts.create(broker);
    const entry = {
      accountId: account.id,
      asOf: "2026-10-01",
      positions: [{ ...d05, assetClass: "fund" } as typeof d05],
      cash: [],
    };
    const created = await alice.portfolio.addSnapshot(entry);
    const edit = async (positions: (typeof entry)["positions"]) =>
      alice.portfolio.updateSnapshot({
        snapshotId: created.id,
        version: (
          await alice.portfolio.snapshot({
            accountId: account.id,
            snapshotId: created.id,
          })
        ).version,
        entry: { ...entry, positions },
      });
    await edit([{ ...d05, name: "DBS Group" }]);
    expect(await listings("D05")).toEqual(["SGD stock DBS Group"]);

    const bobAccount = await bob.accounts.create(broker);
    await bob.portfolio.addSnapshot({
      ...entry,
      accountId: bobAccount.id,
      positions: [d05],
    });
    await edit([{ ...d05, assetClass: "etf", name: "Something else" }]);
    expect(await listings("D05")).toEqual(["SGD stock DBS Group"]);
  });

  test("entries cannot be dated in the future", async () => {
    const account = await alice.accounts.create(broker);
    const future = new Date(Date.now() + 3 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    await expect(
      alice.portfolio.addSnapshot({
        accountId: account.id,
        asOf: future,
        positions: [],
        cash: [{ currency: "SGD", amount: "1" }],
      }),
    ).rejects.toThrow("The entry date can't be in the future");
    await alice.portfolio.addSnapshot({
      accountId: account.id,
      asOf: new Date().toISOString().slice(0, 10),
      positions: [],
      cash: [{ currency: "SGD", amount: "1" }],
    });
  });
});
