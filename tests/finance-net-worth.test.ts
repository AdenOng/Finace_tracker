import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { type Database } from "../src/server/db";
import * as schema from "../src/server/db/schema";
import {
  setupFinance,
  workspaceFixture,
  db,
  settingsRouter,
  backfillFrom,
  estimatedTimeline,
  recordNetWorth,
  contextFor,
  alice,
  bob,
  bank,
  broker,
  spendingEntry,
} from "./fixtures/finance";

setupFinance();

describe("net worth history", () => {
  test("each entry date adds up every account's latest entry per group, backfilling accounts not yet entered", () => {
    const amount = (value: string, currency = "SGD") => ({
      amount: value,
      currency,
    });
    const cashEntry = (
      accountId: string,
      group: "banking" | "investments",
      asOf: string,
      ...cash: ReturnType<typeof amount>[]
    ) => ({ accountId, group, asOf, positions: [], cash });
    const tally = (
      backfilled: boolean,
      ...amounts: ReturnType<typeof amount>[]
    ) => ({
      amounts,
      unpriced: 0,
      backfilled,
    });
    expect(
      estimatedTimeline([
        cashEntry("a", "banking", "2026-01-31", amount("100")),
        cashEntry("b", "investments", "2026-02-28", amount("5", "USD")),
        cashEntry(
          "c",
          "banking",
          "2026-02-28",
          amount("20"),
          amount("1", "USD"),
        ),
        cashEntry("a", "banking", "2026-03-31", amount("150")),
        // A second entry on the same day replaces the first.
        cashEntry("a", "banking", "2026-03-31", amount("160")),
      ]),
    ).toEqual([
      // Accounts b and c are assumed to have held their first balances before they were entered.
      {
        date: "2026-01-31",
        groups: {
          banking: tally(true, amount("120"), amount("1", "USD")),
          investments: tally(true, amount("5", "USD")),
        },
      },
      {
        date: "2026-02-28",
        groups: {
          banking: tally(false, amount("120"), amount("1", "USD")),
          investments: tally(false, amount("5", "USD")),
        },
      },
      {
        date: "2026-03-31",
        groups: {
          banking: tally(false, amount("180"), amount("1", "USD")),
          investments: tally(false, amount("5", "USD")),
        },
      },
    ]);
  });

  test("market closes fill the days between and up to a year before the first entry", () => {
    const holding = (securityId: string, quantity: string, price: string) => ({
      securityId,
      currency: "USD",
      quantity,
      statementPrice: price,
      statementValue: null,
    });
    const close = (date: string, value: string, currency = "USD") => ({
      date,
      close: value,
      currency,
    });
    const timeline = estimatedTimeline(
      [
        {
          accountId: "broker",
          group: "investments",
          asOf: "2026-03-02",
          positions: [holding("vt", "10", "100"), holding("fund", "1", "50")],
          cash: [{ amount: "7", currency: "USD" }],
        },
        {
          accountId: "broker",
          group: "investments",
          asOf: "2026-03-09",
          positions: [holding("vt", "20", "110")],
          cash: [],
        },
      ],
      new Map([
        [
          "vt",
          [
            // More than a year before the first entry: not drawn.
            close("2025-02-27", "60"),
            close("2025-03-03", "80"),
            close("2026-03-04", "105"),
            // Older than the second entry, so its statement price wins on that day.
            close("2026-03-06", "108"),
            close("2026-03-10", "112"),
          ],
        ],
        // Implausibly far from the statement price: probably a different instrument.
        ["fund", [close("2026-03-04", "5000")]],
      ]),
    );
    expect(
      timeline.map(({ date, groups: { investments: p } }) => [
        date,
        p!.amounts,
        p!.unpriced,
        p!.backfilled,
      ]),
    ).toEqual([
      ["2025-03-03", [{ amount: "857", currency: "USD" }], 0, true],
      ["2026-03-02", [{ amount: "1057", currency: "USD" }], 0, false],
      ["2026-03-04", [{ amount: "1107", currency: "USD" }], 0, false],
      ["2026-03-06", [{ amount: "1137", currency: "USD" }], 0, false],
      ["2026-03-09", [{ amount: "2200", currency: "USD" }], 0, false],
      ["2026-03-10", [{ amount: "2240", currency: "USD" }], 0, false],
    ]);
    expect(backfillFrom("2026-03-02")).toBe("2025-03-02");
  });

  test("a close in another currency is used without comparing it to the statement price", () => {
    // A coin recorded in yen is priced in US dollars: ¥15,000,000 against US$100,000 is no mismatch.
    const [point] = estimatedTimeline(
      [
        {
          accountId: "wallet",
          group: "investments",
          asOf: "2026-03-02",
          positions: [
            {
              securityId: "btc",
              currency: "JPY",
              quantity: "0.1",
              statementPrice: "15000000",
              statementValue: null,
            },
          ],
          cash: [],
        },
      ],
      new Map([
        ["btc", [{ date: "2026-03-02", close: "100000", currency: "USD" }]],
      ]),
    );
    expect(point!.groups.investments!.amounts).toEqual([
      { amount: "10000", currency: "USD" },
    ]);
  });

  test("estimates days before recording began from entries, then uses recorded days", async () => {
    const savings = await alice.accounts.create(bank);
    const brokerage = await alice.accounts.create(broker);
    await alice.portfolio.recordSnapshot({
      accountId: savings.id,
      asOf: "2026-08-01",
      positions: [],
      cash: [{ currency: "SGD", amount: "100" }],
    });
    await alice.portfolio.recordSnapshot({
      accountId: brokerage.id,
      asOf: "2026-09-01",
      cash: [],
      positions: [
        {
          symbol: "VT",
          exchange: "ARCX",
          name: "",
          assetClass: "etf",
          currency: "USD",
          quantity: "10",
          averageCost: null,
          price: null,
          value: "1000",
        },
      ],
    });
    await db.insert(schema.fxRate).values({
      base: "SGD",
      quote: "USD",
      date: "2026-09-01",
      rate: "0.8",
      source: "test",
    });

    // The brokerage was entered later; before that it is backfilled from its first entry.
    expect((await alice.portfolio.netWorthHistory()).points).toEqual([
      {
        date: "2026-08-01",
        total: "1350",
        partial: false,
        estimated: true,
        backfilled: true,
      },
      {
        date: "2026-09-01",
        total: "1350",
        partial: false,
        estimated: true,
        backfilled: false,
      },
    ]);

    expect(
      await recordNetWorth(db as unknown as Database, "alice", "2026-10-10"),
    ).toBe(true);
    // A later run the same day replaces that day's figure.
    expect(
      await recordNetWorth(db as unknown as Database, "alice", "2026-10-10"),
    ).toBe(true);
    await alice.portfolio.recordSnapshot({
      accountId: savings.id,
      asOf: "2026-10-01",
      positions: [],
      cash: [{ currency: "SGD", amount: "999" }],
    });
    // Recorded days already include what was known then; a later entry adds no estimate.
    await alice.portfolio.recordSnapshot({
      accountId: savings.id,
      asOf: "2026-10-15",
      positions: [],
      cash: [{ currency: "SGD", amount: "5" }],
    });
    const history = await alice.portfolio.netWorthHistory();
    expect(history.currency).toBe("SGD");
    // A backdated entry from before recording began still shapes the estimate.
    expect(history.points.map((p) => [p.date, p.total, p.backfilled])).toEqual([
      ["2026-08-01", "1350", true],
      ["2026-09-01", "1350", false],
      ["2026-10-01", "2249", false],
      ["2026-10-10", "1350", false],
    ]);
    expect(history.points.map((p) => p.estimated)).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(await db.$count(schema.networthSnapshot)).toBe(1);

    // Nothing to record for someone without entries, and nobody sees anyone else's history.
    expect(
      await recordNetWorth(db as unknown as Database, "bob", "2026-10-10"),
    ).toBe(false);
    expect((await bob.portfolio.netWorthHistory()).points).toEqual([]);
  });

  test("ranged history equals full-history slices with prior holdings, closes and future first entries", async () => {
    const savings = await alice.accounts.create(bank);
    const brokerage = await alice.accounts.create(broker);
    for (const [asOf, amount] of [
      ["2026-01-01", "100"],
      ["2026-02-01", "200"],
      ["2026-02-16", "210"],
      ["2026-03-01", "300"],
    ] as const) {
      await alice.portfolio.recordSnapshot({
        accountId: savings.id,
        asOf,
        positions: [],
        cash: [{ currency: "SGD", amount }],
      });
    }
    await alice.portfolio.recordSnapshot({
      accountId: brokerage.id,
      asOf: "2026-04-01",
      cash: [],
      positions: [
        {
          symbol: "VT",
          exchange: "ARCX",
          name: "",
          assetClass: "etf",
          currency: "SGD",
          quantity: "10",
          averageCost: null,
          price: "100",
          value: null,
        },
      ],
    });
    const [instrument] = await db.select().from(schema.security);
    await db.insert(schema.priceHistory).values(
      [
        "2026-01-15",
        "2026-02-15",
        "2026-02-17",
        "2026-03-15",
        "2026-04-02",
      ].map((date) => ({
        securityId: instrument!.id,
        date,
        close: "110",
        currency: "SGD",
        source: "test",
      })),
    );
    const ranges = [
      { from: "2026-02-16", to: "2026-03-15" },
      { from: "2026-02-01", to: "2026-02-17" },
      { to: "2026-02-17" },
      { from: "2026-04-01" },
      { from: "2027-01-01" },
    ];
    const checkSlices = async () => {
      const full = await alice.portfolio.netWorthHistory();
      for (const range of ranges) {
        const inside = (point: { date: string }) =>
          (!range.from || point.date >= range.from) &&
          (!range.to || point.date <= range.to);
        expect(await alice.portfolio.netWorthHistory(range)).toEqual({
          currency: full.currency,
          points: full.points.filter(inside),
          groups: {
            investments: full.groups.investments.filter(inside),
            banking: full.groups.banking.filter(inside),
            cpf_srs: full.groups.cpf_srs.filter(inside),
          },
        });
      }
    };
    await checkSlices();
    await recordNetWorth(db as unknown as Database, "alice", "2026-03-15");
    await recordNetWorth(db as unknown as Database, "alice", "2026-04-01");
    await checkSlices();
    await expect(
      alice.portfolio.netWorthHistory({ from: "2026-04-01", to: "2026-01-01" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  test("history reflects in-place corrections and deletions", async () => {
    const account = await alice.accounts.create(bank);
    await alice.portfolio.recordSnapshot({
      accountId: account.id,
      asOf: "2026-01-01",
      positions: [],
      cash: [{ currency: "SGD", amount: "100" }],
    });
    const original = await alice.portfolio.netWorthHistory();
    const [cash] = await db.select().from(schema.cashBalance);
    await db
      .update(schema.cashBalance)
      .set({ amount: "200" })
      .where(eq(schema.cashBalance.id, cash!.id));
    expect((await alice.portfolio.netWorthHistory()).points[0]!.total).toBe(
      "200",
    );
    expect(original.points[0]!.total).toBe("100");
    await db
      .delete(schema.cashBalance)
      .where(eq(schema.cashBalance.id, cash!.id));
    expect((await alice.portfolio.netWorthHistory()).points).toEqual([]);
  });

  test("each account group has its own history, CPF and SRS included even when not counted", async () => {
    const settings = settingsRouter.createCaller(contextFor("alice"));
    const savings = await alice.accounts.create(bank);
    const brokerage = await alice.accounts.create(broker);
    const cpf = await alice.accounts.create({
      ...bank,
      name: "CPF",
      type: "cpf",
    });
    await alice.portfolio.recordSnapshot({
      accountId: savings.id,
      asOf: "2026-08-01",
      positions: [],
      cash: [{ currency: "SGD", amount: "100" }],
    });
    await alice.portfolio.recordSnapshot({
      accountId: cpf.id,
      asOf: "2026-09-01",
      positions: [],
      cash: [{ currency: "SGD", amount: "600", bucket: "oa" }],
    });
    await alice.portfolio.recordSnapshot({
      accountId: brokerage.id,
      asOf: "2026-09-01",
      cash: [{ currency: "USD", amount: "80" }],
      positions: [],
    });
    await db.insert(schema.fxRate).values({
      base: "SGD",
      quote: "USD",
      date: "2026-09-01",
      rate: "0.8",
      source: "test",
    });
    await settings.setCountCpfSrs({ count: false });
    await recordNetWorth(db as unknown as Database, "alice", "2026-10-10");

    const history = await alice.portfolio.netWorthHistory();
    const view = (points: typeof history.points) =>
      points.map((p) => [p.date, p.total, p.estimated, p.backfilled]);
    // The total leaves CPF out: S$100 of savings and US$80 (S$100) at the broker.
    expect(view(history.points)).toEqual([
      ["2026-08-01", "200", true, true],
      ["2026-09-01", "200", true, false],
      ["2026-10-10", "200", false, false],
    ]);
    expect(view(history.groups.banking)).toEqual([
      ["2026-08-01", "100", true, false],
      ["2026-09-01", "100", true, false],
      ["2026-10-10", "100", false, false],
    ]);
    expect(view(history.groups.investments)).toEqual([
      ["2026-08-01", "100", true, true],
      ["2026-09-01", "100", true, false],
      ["2026-10-10", "100", false, false],
    ]);
    expect(view(history.groups.cpf_srs)).toEqual([
      ["2026-08-01", "600", true, true],
      ["2026-09-01", "600", true, false],
      ["2026-10-10", "600", false, false],
    ]);
    // Bob sees none of it.
    expect((await bob.portfolio.netWorthHistory()).groups).toEqual({
      investments: [],
      banking: [],
      cpf_srs: [],
    });
  });

  test("CPF/SRS toggles normalize estimated and recorded history without changing saved figures", async () => {
    const settings = settingsRouter.createCaller(contextFor("alice"));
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
    for (const [account, amount, bucket] of [
      [savings, "100", null],
      [cpf, "600", "oa"],
      [srs, "300", null],
    ] as const) {
      await alice.portfolio.recordSnapshot({
        accountId: account.id,
        asOf: "2026-09-01",
        positions: [],
        cash: [{ currency: "SGD", amount, bucket }],
      });
    }
    await recordNetWorth(db as unknown as Database, "alice", "2026-10-17");
    await settings.setCountCpfSrs({ count: false });
    await recordNetWorth(db as unknown as Database, "alice", "2026-10-18");
    const saved = await db.select().from(schema.networthSnapshot);

    for (const count of [false, true, false]) {
      await settings.setCountCpfSrs({ count });
      const worth = await alice.portfolio.netWorth();
      const history = await alice.portfolio.netWorthHistory();
      const expected = count ? "1000" : "100";
      expect(worth.total).toBe(expected);
      expect(history.points).toHaveLength(3);
      expect(history.points.map((p) => p.total)).toEqual([
        expected,
        expected,
        expected,
      ]);
      expect(history.points.every((p) => !p.partial)).toBe(true);
    }
    expect(await db.select().from(schema.networthSnapshot)).toEqual(saved);

    await settings.setDisplayCurrency({ code: "USD" });
    await db.insert(schema.fxRate).values({
      base: "SGD",
      quote: "USD",
      date: "2026-10-19",
      rate: "0.8",
      source: "test",
    });
    expect(
      (await alice.portfolio.netWorthHistory()).points.map((p) => p.total),
    ).toEqual(["80", "80", "80"]);
  });

  test("including previously excluded SRS keeps recorded totals partial when rates are missing", async () => {
    const settings = settingsRouter.createCaller(contextFor("alice"));
    const savings = await alice.accounts.create(bank);
    const srs = await alice.accounts.create({
      ...bank,
      name: "SRS",
      type: "srs",
    });
    for (const [account, currency, amount] of [
      [savings, "SGD", "100"],
      [srs, "USD", "900"],
    ] as const) {
      await alice.portfolio.recordSnapshot({
        accountId: account.id,
        asOf: "2026-09-01",
        positions: [],
        cash: [
          { currency, amount },
          ...(account.id === srs.id ? [{ currency: "SGD", amount: "50" }] : []),
        ],
      });
    }
    await settings.setCountCpfSrs({ count: false });
    await recordNetWorth(db as unknown as Database, "alice", "2026-10-18");
    expect(
      (await alice.portfolio.netWorthHistory()).points.every((p) => !p.partial),
    ).toBe(true);
    await settings.setCountCpfSrs({ count: true });
    const expected = [
      {
        date: "2026-09-01",
        total: "150",
        partial: true,
        estimated: true,
        backfilled: false,
      },
      {
        date: "2026-10-18",
        total: "150",
        partial: true,
        estimated: false,
        backfilled: false,
      },
    ];
    expect((await alice.portfolio.netWorthHistory()).points).toEqual(expected);
    // Existing records lack the new completeness flag; don't claim their added amounts are complete.
    const [saved] = await db.select().from(schema.networthSnapshot);
    const legacyBreakdown = { ...saved!.breakdown };
    delete legacyBreakdown.cpfSrsPartial;
    await db
      .update(schema.networthSnapshot)
      .set({ breakdown: legacyBreakdown })
      .where(eq(schema.networthSnapshot.id, saved!.id));
    expect((await alice.portfolio.netWorthHistory()).points).toEqual(expected);
  });
});

describe("balance freshness in net worth", () => {
  test("only confirmed, included, readable pairs warn; sharing and archiving immediately change visibility", async () => {
    const { workspaceId, shared, privateAccount } = await workspaceFixture();
    const outgoing = await spendingEntry(shared.id, {
      isTransfer: true,
      amount: "-2000",
    });
    const incoming = await spendingEntry(privateAccount.id, {
      isTransfer: true,
      amount: "2000",
      postedDate: "2026-10-05",
    });
    await alice.portfolio.recordSnapshot({
      accountId: privateAccount.id,
      asOf: "2026-10-05",
      positions: [],
      cash: [{ currency: "SGD", amount: "2900" }],
    });
    // A newer blank legacy entry is ignored, just as in the actual net-worth total.
    await db.insert(schema.accountSnapshot).values({
      ownerId: "alice",
      accountId: shared.id,
      asOf: "2026-10-10",
      source: "manual",
    });
    const before = await alice.portfolio.netWorth();
    expect(before.transferWarnings).toEqual([]);
    const link = await alice.transfers.link({
      outgoing: { kind: "transaction", id: outgoing.id },
      incoming: { kind: "transaction", id: incoming.id },
      manual: true,
    });
    const worth = await alice.portfolio.netWorth();
    expect(worth.total).toBe(before.total);
    expect(worth).toMatchObject({
      oldestAsOf: "2026-10-01",
      asOf: "2026-10-05",
    });
    expect(worth.transferWarnings).toEqual([
      {
        id: link.id,
        kind: "double_counted",
        staleAccountId: shared.id,
        outgoing: {
          accountId: shared.id,
          accountName: "Shared bank",
          date: "2026-10-03",
          amount: "2000",
          currency: "SGD",
          asOf: "2026-10-01",
        },
        incoming: {
          accountId: privateAccount.id,
          accountName: "Private bank",
          date: "2026-10-05",
          amount: "2000",
          currency: "SGD",
          asOf: "2026-10-05",
        },
      },
    ]);
    expect((await bob.portfolio.netWorth()).transferWarnings).toEqual([]);
    expect(
      (await bob.portfolio.netWorth({ workspaceId })).transferWarnings,
    ).toEqual([]);
    await alice.workspaces.shareAccount({
      workspaceId,
      accountId: privateAccount.id,
    });
    expect(
      (await bob.portfolio.netWorth({ workspaceId })).transferWarnings,
    ).toEqual(worth.transferWarnings);
    await alice.workspaces.unshareAccount({
      workspaceId,
      accountId: shared.id,
    });
    expect(
      (await bob.portfolio.netWorth({ workspaceId })).transferWarnings,
    ).toEqual([]);
    await alice.accounts.remove({ id: privateAccount.id });
    expect((await alice.portfolio.netWorth()).transferWarnings).toEqual([]);
  });

  test("bank-to-investment transfers retain each currency, respect CPF/SRS inclusion, and resolve on the receiving date", async () => {
    const source = await alice.accounts.create(bank);
    const target = await alice.accounts.create({
      ...broker,
      name: "SRS",
      type: "srs",
      currency: "USD",
    });
    const outgoing = await spendingEntry(source.id, {
      isTransfer: true,
      amount: "-2000.1234",
    });
    const [incoming] = await db
      .insert(schema.investmentTransaction)
      .values({
        ownerId: "alice",
        accountId: target.id,
        type: "deposit",
        tradeDate: "2026-10-05",
        amount: "1490.5678",
        currency: "USD",
        fingerprint: "freshness-fx-deposit",
      })
      .returning();
    await alice.portfolio.recordSnapshot({
      accountId: source.id,
      asOf: "2026-10-03",
      positions: [],
      cash: [{ currency: "SGD", amount: "100" }],
    });
    await alice.portfolio.recordSnapshot({
      accountId: target.id,
      asOf: "2026-10-04",
      positions: [],
      cash: [{ currency: "USD", amount: "0" }],
    });
    await alice.transfers.link({
      outgoing: { kind: "transaction", id: outgoing.id },
      incoming: { kind: "investment", id: incoming!.id },
      manual: true,
    });
    expect(
      (await alice.portfolio.netWorth()).transferWarnings[0],
    ).toMatchObject({
      kind: "missing",
      staleAccountId: target.id,
      outgoing: { amount: "2000.1234", currency: "SGD" },
      incoming: { amount: "1490.5678", currency: "USD" },
    });
    const settings = settingsRouter.createCaller(contextFor("alice"));
    await settings.setCountCpfSrs({ count: false });
    expect(await alice.portfolio.netWorth()).toMatchObject({
      transferWarnings: [],
      asOf: "2026-10-03",
      oldestAsOf: "2026-10-03",
    });
    await settings.setCountCpfSrs({ count: true });
    await alice.portfolio.recordSnapshot({
      accountId: target.id,
      asOf: "2026-10-05",
      positions: [],
      cash: [{ currency: "USD", amount: "1490.5678" }],
    });
    expect((await alice.portfolio.netWorth()).transferWarnings).toEqual([]);
  });
});
