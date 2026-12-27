import { describe, expect, test } from "bun:test";
import {
  setupFinance,
  alice,
  bob,
  groceriesId,
  bank,
  broker,
  spendingEntry,
  october,
} from "./fixtures/finance";

setupFinance();

describe("account reconciliation", () => {
  test("preserves sub-cent precision when large credits and debits cancel", async () => {
    const account = await alice.accounts.create(bank);
    for (const [index, amount] of [
      "9999999999999999.9999",
      "9999999999999999.9999",
      "-9999999999999999.9999",
      "-9999999999999999.9999",
    ].entries()) {
      await spendingEntry(account.id, {
        postedDate: `2026-10-0${index + 1}`,
        amount,
      });
    }
    const preview = await alice.reconciliation.preview({
      accountId: account.id,
      currency: "SGD",
      startDate: "2026-10-01",
      endDate: "2026-10-31",
      openingBalance: "0",
      closingBalance: "0",
    });
    expect(preview.movement).toBe("0");
    expect(preview.difference).toBe("0");
  });
  async function statement() {
    const account = await alice.accounts.create(bank);
    const first = await spendingEntry(account.id);
    const transfer = await spendingEntry(account.id, {
      amount: "-0.2",
      isTransfer: true,
    });
    await spendingEntry(account.id, {
      postedDate: "2026-09-30",
      amount: "-99",
    });
    await spendingEntry(account.id, { currency: "USD", amount: "-99" });
    const period = {
      accountId: account.id,
      currency: "SGD",
      startDate: "2026-10-01",
      endDate: "2026-10-31",
      openingBalance: "100",
      closingBalance: "99.7",
    };
    return { account, first, transfer, period };
  }

  test("reconciles exact decimal balances including transfers and only the statement currency", async () => {
    const { period, first, transfer } = await statement();
    const preview = await alice.reconciliation.preview(period);
    expect(preview).toMatchObject({
      movement: "-0.3",
      expectedClosing: "99.7",
      difference: "0",
      overlaps: false,
    });
    expect(new Set(preview.rows.map((r) => r.id))).toEqual(
      new Set([first.id, transfer.id]),
    );
    await expect(
      alice.reconciliation.finish({
        ...period,
        revision: preview.revision,
        verifiedIds: [first.id],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const saved = await alice.reconciliation.finish({
      ...period,
      revision: preview.revision,
      verifiedIds: [first.id, transfer.id],
    });
    const rows = await alice.spending.list(october);
    expect(rows.filter((r) => r.reconciliationId === saved.id)).toHaveLength(2);
    expect(
      rows
        .filter((r) => r.reconciliationId === saved.id)
        .every((r) => r.cleared),
    ).toBe(true);
    expect(rows.find((r) => r.currency === "USD")?.reconciliationId).toBeNull();
    const history = await alice.reconciliation.list({
      accountId: period.accountId,
    });
    expect(history[0]).toMatchObject({
      closingBalance: "99.7000",
      openingBalance: "100.0000",
    });
    await expect(
      alice.reconciliation.finish({
        ...period,
        revision: preview.revision,
        verifiedIds: [first.id, transfer.id],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      bob.reconciliation.list({ accountId: period.accountId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(bob.reconciliation.preview(period)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      bob.reconciliation.finish({
        ...period,
        revision: preview.revision,
        verifiedIds: [first.id, transfer.id],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(bob.reconciliation.reopen(saved)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test("blocks balance-affecting writes until reopening, while allowing categorization", async () => {
    const { period, first, transfer } = await statement();
    const preview = await alice.reconciliation.preview(period);
    const saved = await alice.reconciliation.finish({
      ...period,
      revision: preview.revision,
      verifiedIds: [first.id, transfer.id],
    });
    const row = (await alice.spending.list(october)).find(
      (r) => r.id === first.id,
    )!;
    await expect(
      alice.spending.update({ ...row, amount: "-3" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      alice.spending.update({ ...row, description: "Changed" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(alice.spending.remove(first)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(
      alice.spending.bulkRemove({ ids: [first.id] }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      alice.spending.bulkUpdate({
        ids: [first.id],
        changes: { cleared: false },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(spendingEntry(period.accountId)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    const outside = (await alice.spending.list(october)).find(
      (r) => r.currency === "USD",
    )!;
    await expect(
      alice.spending.update({ ...outside, currency: "SGD" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await alice.spending.update({
      ...row,
      categoryId: groceriesId,
      notes: "Verified",
    });
    await alice.spending.bulkUpdate({
      ids: [first.id, transfer.id],
      changes: { merchant: "Reviewed" },
    });
    // Re-categorizing with rules also preserves the financial check.
    await alice.rules.create({
      pattern: "supermarket",
      categoryId: groceriesId,
    });
    const rulePreview = await alice.rules.preview({
      ids: [first.id, transfer.id],
    });
    expect(rulePreview.changes).toHaveLength(0);
    await alice.reconciliation.reopen(saved);
    expect(
      (await alice.spending.list(october)).filter((r) => r.reconciliationId),
    ).toHaveLength(0);
    expect(
      (await alice.spending.list(october)).find((r) => r.id === first.id)
        ?.cleared,
    ).toBe(true);
    await alice.spending.update({ ...row, amount: "-0.4" });
    await alice.spending.remove(transfer);
    await spendingEntry(period.accountId);
  });

  test("rejects discrepancies, stale previews, malformed dates and investment accounts", async () => {
    const { period, first, transfer } = await statement();
    const mismatch = { ...period, closingBalance: "100" };
    const preview = await alice.reconciliation.preview(mismatch);
    expect(preview.difference).toBe("0.3");
    await expect(
      alice.reconciliation.finish({
        ...mismatch,
        revision: preview.revision,
        verifiedIds: [first.id, transfer.id],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const matching = await alice.reconciliation.preview(period);
    await spendingEntry(period.accountId, { amount: "1" });
    await expect(
      alice.reconciliation.finish({
        ...period,
        revision: matching.revision,
        verifiedIds: [first.id, transfer.id],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      alice.reconciliation.preview({ ...period, startDate: "2026-11-01" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const brokerage = await alice.accounts.create(broker);
    await expect(
      alice.reconciliation.preview({ ...period, accountId: brokerage.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(
      await alice.reconciliation.list({ accountId: period.accountId }),
    ).toHaveLength(0);
  });

  test("protects an empty reconciled period and retains it when archiving an account", async () => {
    const account = await alice.accounts.create(bank);
    const period = {
      accountId: account.id,
      currency: "SGD",
      startDate: "2026-10-01",
      endDate: "2026-10-31",
      openingBalance: "0",
      closingBalance: "0",
    };
    const preview = await alice.reconciliation.preview(period);
    const saved = await alice.reconciliation.finish({
      ...period,
      revision: preview.revision,
      verifiedIds: [],
    });
    await expect(
      alice.accounts.update({ ...broker, id: account.id }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(spendingEntry(account.id)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(await alice.accounts.remove(account)).toEqual({
      outcome: "archived",
    });
    expect(
      await alice.reconciliation.list({ accountId: account.id }),
    ).toHaveLength(1);
    await alice.reconciliation.reopen(saved);
    await alice.accounts.restore(account);
    await spendingEntry(account.id);
  });
});
