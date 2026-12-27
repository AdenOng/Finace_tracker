import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import * as schema from "../src/server/db/schema";
import {
  alice,
  bank,
  bob,
  db,
  groceriesId,
  ratesRequest,
  setupFinance,
  spendingEntry,
} from "./fixtures/finance";

setupFinance();

test("spending trend covers empty months, rolls subcategories up and converts currencies", async () => {
  const account = await alice.accounts.create(bank);
  const [child] = await db
    .insert(schema.category)
    .values({
      key: "groceries.market",
      name: "Wet market",
      parentId: groceriesId,
    })
    .returning();
  ratesRequest.mockResolvedValue([
    { date: "2026-10-02", base: "USD", quote: "SGD", rate: "1.5", source: "t" },
  ]);
  await db.insert(schema.fxRate).values({
    date: "2026-10-02",
    base: "USD",
    quote: "SGD",
    rate: "1.5",
    source: "test",
  });
  await spendingEntry(account.id, { amount: "-10", categoryId: groceriesId });
  await spendingEntry(account.id, { amount: "-5", categoryId: child!.id });
  await spendingEntry(account.id, { amount: "-2", currency: "USD" });
  await spendingEntry(account.id, { amount: "-99", isTransfer: true });
  await spendingEntry(account.id, { amount: "40", postedDate: "2026-08-31" });
  await spendingEntry(account.id, { amount: "-1", postedDate: "2026-07-31" });

  const trend = await alice.spending.trend({ month: "2026-10", months: 3 });
  expect(trend.currency).toBe("SGD");
  expect(trend.unconverted).toEqual([]);
  expect(trend.months.map((m) => [m.month, m.spent, m.received])).toEqual([
    ["2026-08", "0", "40"],
    ["2026-09", "0", "0"],
    ["2026-10", "18", "0"],
  ]);
  expect(
    trend.months[2]!.categories.find((c) => c.categoryId === groceriesId)
      ?.spent,
  ).toBe("15");
  expect(
    (await bob.spending.trend({ month: "2026-10", months: 3 })).months.every(
      (m) => m.spent === "0",
    ),
  ).toBe(true);
  // Shared reference data stays as the other suites expect it.
  await db.delete(schema.category).where(eq(schema.category.id, child!.id));
});

test("budgets track a category and everything, and stay private to their owner", async () => {
  const account = await alice.accounts.create(bank);
  await spendingEntry(account.id, { amount: "-120", categoryId: groceriesId });
  await spendingEntry(account.id, { amount: "-30" });
  await spendingEntry(account.id, { amount: "15", categoryId: groceriesId });
  await alice.spending.budgets.set({ categoryId: groceriesId, amount: "50" });
  await alice.spending.budgets.set({ categoryId: null, amount: "400" });
  // Setting it again changes the amount instead of adding a second budget.
  await alice.spending.budgets.set({ categoryId: groceriesId, amount: "100" });
  await alice.spending.budgets.set({ categoryId: null, amount: "500" });

  const { budgets } = await alice.spending.budgets.list({ month: "2026-10" });
  expect(
    budgets.map((b) => [b.categoryName, b.amount, b.spent, b.remaining]),
  ).toEqual([
    [null, "500.0000", "150", "350.0000"],
    ["Groceries", "100.0000", "120", "-20.0000"],
  ]);
  expect(
    (await alice.spending.budgets.list({ month: "2026-09" })).budgets.map(
      (b) => b.spent,
    ),
  ).toEqual(["0", "0"]);

  expect(
    (await bob.spending.budgets.list({ month: "2026-10" })).budgets,
  ).toEqual([]);
  expect(
    bob.spending.budgets.remove({ id: budgets[0]!.id }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(
    alice.spending.budgets.set({ categoryId: null, amount: "0" }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await alice.spending.budgets.remove({ id: budgets[0]!.id });
  expect(
    (await alice.spending.budgets.list({ month: "2026-10" })).budgets,
  ).toHaveLength(1);
});
