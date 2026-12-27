import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { todayIso } from "../src/lib/dates";
import * as schema from "../src/server/db/schema";
import {
  setupFinance,
  engine,
  db,
  contextFor,
  alice,
  bob,
  groceriesId,
  bank,
  spendingEntry,
  october,
} from "./fixtures/finance";

setupFinance();

test("mobile saves are idempotent, reject changed retries and keep transaction details scoped", async () => {
  const account = await alice.accounts.create(bank);
  const input = {
    accountId: account.id,
    postedDate: todayIso(),
    description: "Lost response retry",
    amount: "-12.3400",
    currency: null,
    categoryId: null,
    merchant: null,
    notes: null,
    isTransfer: false,
    cleared: false,
    idempotencyKey: crypto.randomUUID(),
  };
  const first = await alice.spending.create(input);
  expect(await alice.spending.create({ ...input, amount: "-12.34" })).toEqual(
    first,
  );
  await expect(
    alice.spending.create({ ...input, amount: "-13.00" }),
  ).rejects.toThrow("different transaction");
  const rows = await alice.spending.list({
    month: todayIso().slice(0, 7),
    accountId: account.id,
    categoryId: null,
  });
  expect(rows).toHaveLength(1);
  expect((await alice.spending.get(first)).amount).toBe("-12.3400");
  await expect(bob.spending.get(first)).rejects.toThrow();
  await expect(bob.spending.create(input)).rejects.toThrow();
  await alice.spending.update({ ...input, id: first.id, amount: "-15.50" });
  expect((await alice.spending.get(first)).amount).toBe("-15.5000");
  await alice.spending.remove(first);
  await expect(alice.spending.get(first)).rejects.toThrow();
});

describe("spending", () => {
  test("pages tied dates with full timestamp precision and exports every matching row", async () => {
    const account = await alice.accounts.create(bank);
    await db.insert(schema.transaction).values(
      Array.from({ length: 205 }, (_, i) => ({
        ownerId: "alice",
        accountId: account.id,
        postedDate: "2026-10-03",
        description: "Paged purchase",
        amount: "-1",
        currency: "SGD",
        source: "manual" as const,
        fingerprint: `paged-${i}`,
      })),
    );
    // All rows round to the same JS millisecond; the cursor must preserve microseconds.
    await engine.query(
      `update "transaction" set created_at =
      case when fingerprint::text < 'paged-100' then
        '2026-10-03 12:00:00.000001+00'::timestamptz
      else '2026-10-03 12:00:00.000002+00'::timestamptz end
      where account_id = $1`,
      [account.id],
    );
    const input = { ...october, accountId: account.id };
    expect(await alice.spending.list(input)).toHaveLength(100);
    const all = await alice.spending.export(input);
    expect(all).toHaveLength(205);
    const collected: typeof all = [];
    let cursor: (typeof all)[number] | undefined;
    for (;;) {
      const page = await alice.spending.list({ ...input, limit: 37, cursor });
      collected.push(...page);
      if (page.length < 37) break;
      cursor = page.at(-1);
    }
    expect(collected.map((r) => r.id)).toEqual(all.map((r) => r.id));
    expect(new Set(collected.map((r) => r.id)).size).toBe(205);
    expect(await bob.spending.export(input)).toHaveLength(0);
    expect(
      await alice.spending.export({ ...input, search: "missing" }),
    ).toHaveLength(0);
    expect(
      await alice.spending.export({
        ...input,
        month: "2026-09",
        search: "paged",
      }),
    ).toHaveLength(205);
    const other = await alice.accounts.create(bank);
    await spendingEntry(other.id);
    const summary = await alice.spending.summary({
      month: "2026-10",
      accountId: account.id,
    });
    expect(summary).toHaveLength(1);
    expect(summary[0]?.spent).toBe("205.0000");
  });
  test("keeps an archived category and its provenance on unrelated edits", async () => {
    const account = await alice.accounts.create(bank);
    const [archived] = await db
      .insert(schema.category)
      .values({
        key: "archive-regression",
        name: "Old category",
      })
      .returning();
    await alice.rules.create({
      pattern: "supermarket",
      categoryId: archived!.id,
    });
    await spendingEntry(account.id);
    const [row] = await alice.spending.list(october);
    await db
      .update(schema.category)
      .set({ archivedAt: new Date() })
      .where(eq(schema.category.id, archived!.id));
    await alice.spending.update({ ...row!, notes: "Only notes changed" });
    expect((await alice.spending.list(october))[0]).toMatchObject({
      categoryId: archived!.id,
      categorySource: "rule",
      notes: "Only notes changed",
    });
    await expect(
      spendingEntry(account.id, { categoryId: archived!.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await alice.spending.update({ ...row!, categoryId: null });
    expect((await alice.spending.list(october))[0]).toMatchObject({
      categoryId: null,
      categorySource: "user",
    });
    await expect(alice.spending.update({ ...row! })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });
  test("lists a month and summarises it without transfers", async () => {
    const account = await alice.accounts.create(bank);
    const base = {
      accountId: account.id,
      merchant: null,
      currency: null,
      categoryId: null,
      isTransfer: false,
      notes: null,
    };
    await alice.spending.create({
      ...base,
      postedDate: "2026-10-03",
      description: "Supermarket",
      amount: "-45.10",
      categoryId: groceriesId,
    });
    await alice.spending.create({
      ...base,
      postedDate: "2026-10-04",
      description: "Market",
      amount: "-4.90",
      categoryId: groceriesId,
    });
    await alice.spending.create({
      ...base,
      postedDate: "2026-10-05",
      description: "Card bill",
      amount: "-500",
      isTransfer: true,
    });
    await alice.spending.create({
      ...base,
      postedDate: "2026-09-30",
      description: "Last month",
      amount: "-1",
    });

    const rows = await alice.spending.list({
      month: "2026-10",
      accountId: null,
      categoryId: null,
    });
    expect(rows.map((r) => r.description)).toEqual([
      "Card bill",
      "Market",
      "Supermarket",
    ]);
    expect(rows[0]?.currency).toBe("SGD");

    // A search ignores the month and case, and treats % and _ as plain text.
    const search = (text: string) =>
      alice.spending.list({
        month: "2026-01",
        accountId: null,
        categoryId: null,
        search: text,
      });
    expect((await search("MARKET")).map((r) => r.description)).toEqual([
      "Market",
      "Supermarket",
    ]);
    expect((await search("last")).map((r) => r.postedDate)).toEqual([
      "2026-09-30",
    ]);
    expect(await search("%")).toHaveLength(0);
    expect(
      await bob.spending.list({
        month: "2026-10",
        accountId: null,
        categoryId: null,
        search: "market",
      }),
    ).toHaveLength(0);

    const summary = await alice.spending.summary({ month: "2026-10" });
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({
      categoryName: "Groceries",
      spent: "50.0000",
      received: "0",
      count: 2,
    });

    expect(
      await bob.spending.list({
        month: "2026-10",
        accountId: null,
        categoryId: null,
      }),
    ).toHaveLength(0);
    await expect(
      bob.spending.remove({ id: rows[0]!.id }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      alice.spending.create({
        ...base,
        postedDate: "2026-10-05",
        description: "Zero",
        amount: "0.00",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  test("converts a month's spending into the display currency and names currencies without a rate", async () => {
    const account = await alice.accounts.create(bank);
    const entry = (amount: string, currency: string | null) =>
      alice.spending.create({
        accountId: account.id,
        postedDate: "2026-10-03",
        description: `Card ${amount} ${currency ?? ""}`,
        merchant: null,
        amount,
        currency,
        categoryId: groceriesId,
        isTransfer: false,
        notes: null,
      });
    await entry("-40", null);
    await entry("-10", "USD");
    await entry("25", "USD");

    let month = await alice.spending.converted({ month: "2026-10" });
    expect(month).toMatchObject({
      currency: "SGD",
      spent: "40",
      received: "0",
      unconverted: ["USD"],
    });

    await db.insert(schema.fxRate).values({
      base: "SGD",
      quote: "USD",
      date: "2026-10-01",
      rate: "0.8",
      source: "test",
    });
    month = await alice.spending.converted({ month: "2026-10" });
    expect(month).toMatchObject({
      currency: "SGD",
      spent: "52.5",
      received: "31.25",
      unconverted: [],
      categories: [
        { categoryId: groceriesId, spent: "52.5", received: "31.25" },
      ],
    });
    expect((await bob.spending.converted({ month: "2026-10" })).spent).toBe(
      "0",
    );
  });

  test("transactions in an archived account stay editable but cannot be added", async () => {
    const account = await alice.accounts.create(bank);
    const entry = {
      accountId: account.id,
      postedDate: "2026-10-03",
      description: "Coffee",
      merchant: null,
      amount: "-5",
      currency: null,
      categoryId: null,
      isTransfer: false,
      notes: null,
    };
    const { id } = await alice.spending.create(entry);
    await alice.accounts.remove(account);
    await alice.spending.update({ ...entry, id, categoryId: groceriesId });
    await expect(alice.spending.create(entry)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

test("manual and bulk categorisation consistently include and exclude transfers without changing amounts", async () => {
  const account = await alice.accounts.create(bank);
  const [parent] = await db
    .insert(schema.category)
    .values({ key: "transfer-writes", name: "Transfers", kind: "transfer" })
    .returning();
  const [child] = await db
    .insert(schema.category)
    .values({
      key: "transfer-writes.child",
      name: "Funding",
      parentId: parent!.id,
    })
    .returning();
  await db
    .update(schema.category)
    .set({ archivedAt: new Date() })
    .where(eq(schema.category.id, parent!.id));
  const { catalogRouter } = await import("../src/server/api/routers/catalog");
  const categories = await catalogRouter
    .createCaller(contextFor("alice"))
    .categories();
  expect(categories.find((c) => c.id === child!.id)?.kind).toBe("transfer");
  expect(categories.some((c) => c.id === parent!.id)).toBe(false);
  const first = await spendingEntry(account.id, {
    categoryId: child!.id,
    amount: "-20",
  });
  const second = await spendingEntry(account.id, {
    categoryId: groceriesId,
    isTransfer: true,
    amount: "30",
  });
  let rows = await alice.spending.list(october);
  expect(rows.find((r) => r.id === first.id)).toMatchObject({
    isTransfer: true,
    categoryId: child!.id,
  });
  expect(rows.find((r) => r.id === second.id)).toMatchObject({
    isTransfer: false,
    categoryId: groceriesId,
  });
  expect(
    (await alice.spending.summary({ month: "2026-10" })).map((r) => [
      r.spent,
      r.received,
    ]),
  ).toEqual([["0", "30.0000"]]);
  await alice.spending.update({
    ...rows.find((r) => r.id === first.id)!,
    isTransfer: false,
  });
  expect(
    (await alice.spending.list(october)).find((r) => r.id === first.id)
      ?.isTransfer,
  ).toBe(true);
  await alice.spending.update({
    ...rows.find((r) => r.id === first.id)!,
    categoryId: groceriesId,
  });
  expect(
    (await alice.spending.list(october)).find((r) => r.id === first.id)
      ?.isTransfer,
  ).toBe(false);
  await alice.spending.bulkUpdate({
    ids: [first.id, second.id],
    changes: { categoryId: child!.id, isTransfer: false },
  });
  rows = await alice.spending.list(october);
  expect(rows.every((r) => r.isTransfer && r.categoryId === child!.id)).toBe(
    true,
  );
  expect(await alice.spending.summary({ month: "2026-10" })).toEqual([]);
  await alice.spending.bulkUpdate({
    ids: [first.id, second.id],
    changes: { isTransfer: false },
  });
  rows = await alice.spending.list(october);
  expect(
    rows.every(
      (r) =>
        !r.isTransfer && r.categoryId === null && r.categorySource === "user",
    ),
  ).toBe(true);
  await alice.spending.bulkUpdate({
    ids: [first.id],
    changes: { categoryId: groceriesId },
  });
  await alice.spending.bulkUpdate({
    ids: [first.id, second.id],
    changes: { isTransfer: true },
  });
  rows = await alice.spending.list(october);
  expect(rows.every((r) => r.isTransfer && r.categoryId === null)).toBe(true);
  expect(rows.find((r) => r.id === first.id)?.amount).toBe("-20.0000");
  expect(rows.find((r) => r.id === second.id)?.amount).toBe("30.0000");
  await expect(
    bob.spending.bulkUpdate({
      ids: [first.id],
      changes: { categoryId: child!.id },
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("notes and merchant edits preserve legacy transfer flags, spending totals and confirmed links", async () => {
  const source = await alice.accounts.create(bank);
  const target = await alice.accounts.create({ ...bank, name: "Savings" });
  const [transfer] = await db
    .insert(schema.category)
    .values({
      key: "legacy-transfer-edit",
      name: "Transfers",
      kind: "transfer",
    })
    .returning();
  // These combinations were allowed before category and type choices were coupled.
  const legacy = await db
    .insert(schema.transaction)
    .values([
      {
        ownerId: "alice",
        accountId: source.id,
        postedDate: "2026-10-03",
        description: "Legacy transfer",
        amount: "-20",
        currency: "SGD",
        categoryId: groceriesId,
        categorySource: "user" as const,
        isTransfer: true,
        fingerprint: "legacy-transfer-edit",
      },
      {
        ownerId: "alice",
        accountId: source.id,
        postedDate: "2026-10-03",
        description: "Legacy expense",
        amount: "-30",
        currency: "SGD",
        categoryId: transfer!.id,
        categorySource: "user" as const,
        isTransfer: false,
        fingerprint: "legacy-expense-edit",
      },
    ])
    .returning();
  const incoming = await spendingEntry(target.id, {
    amount: "20",
    isTransfer: true,
  });
  const link = await alice.transfers.link({
    outgoing: { kind: "transaction", id: legacy[0]!.id },
    incoming: { kind: "transaction", id: incoming.id },
  });
  const before = await alice.spending.summary({ month: "2026-10" });
  const ids = legacy.map((r) => r.id);
  await alice.spending.bulkUpdate({
    ids,
    changes: { notes: "Only notes changed" },
  });
  for (const row of (await alice.spending.list(october)).filter((r) =>
    ids.includes(r.id),
  )) {
    expect(row.isTransfer).toBe(
      legacy.find((r) => r.id === row.id)!.isTransfer,
    );
    await alice.spending.update({ ...row, merchant: "A new merchant" });
  }
  const after = await alice.spending.list(october);
  for (const original of legacy) {
    expect(after.find((r) => r.id === original.id)).toMatchObject({
      isTransfer: original.isTransfer,
      categoryId: original.categoryId,
      categorySource: original.categorySource,
      notes: "Only notes changed",
      merchant: "A new merchant",
    });
  }
  expect(after.find((r) => r.id === legacy[0]!.id)?.transferLinkId).toBe(
    link.id,
  );
  expect(await alice.spending.summary({ month: "2026-10" })).toEqual(before);
});
