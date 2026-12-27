import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as schema from "../src/server/db/schema";
import {
  setupFinance,
  db,
  alice,
  bob,
  bank,
  broker,
  spendingEntry,
  october,
} from "./fixtures/finance";

setupFinance();

describe("transfer review", () => {
  const ref = (
    row: { id: string },
    kind: "transaction" | "investment" = "transaction",
  ) => ({ id: row.id, kind });
  async function pair(amount = "1000") {
    const source = await alice.accounts.create(bank);
    const target = await alice.accounts.create({ ...bank, name: "Savings" });
    const outgoing = await spendingEntry(source.id, {
      isTransfer: true,
      amount: `-${amount}`,
      description: "Transfer out",
    });
    const incoming = await spendingEntry(target.id, {
      isTransfer: true,
      amount,
      postedDate: "2026-10-05",
      description: "Transfer in",
    });
    return { source, target, outgoing: ref(outgoing), incoming: ref(incoming) };
  }
  test("suggests and confirms bank/card transfers without creating entries or changing spending totals; unlink reopens review", async () => {
    const rows = await pair();
    const [before] = await alice.transfers.list().then((r) => r.suggestions);
    expect(before).toMatchObject({
      outgoing: { id: rows.outgoing.id },
      incoming: { id: rows.incoming.id },
      days: 2,
    });
    expect(await bob.transfers.list()).toMatchObject({
      unmatched: [],
      suggestions: [],
      links: [],
    });
    const link = await alice.transfers.link(rows);
    expect((await alice.transfers.list()).unmatched).toEqual([]);
    expect(await db.$count(schema.transaction)).toBe(2);
    expect(await alice.spending.summary({ month: "2026-10" })).toEqual([]);
    expect(
      (await alice.spending.list(october)).every(
        (s) => s.transferLinkId === link.id,
      ),
    ).toBe(true);
    await expect(alice.transfers.link(rows)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await bob.transfers.unlink(link);
    expect((await alice.transfers.list()).links).toHaveLength(1);
    await alice.transfers.unlink(link);
    expect((await alice.transfers.list()).unmatched).toHaveLength(2);
    expect(
      (await alice.spending.list(october)).every(
        (s) => s.transferLinkId === null,
      ),
    ).toBe(true);
  });
  test("links bank to broker and broker to card, deriving investment directions from their type", async () => {
    const bankAccount = await alice.accounts.create(bank);
    const brokerAccount = await alice.accounts.create(broker);
    const card = await alice.accounts.create({
      ...bank,
      name: "Card",
      type: "credit_card",
    });
    const out = await spendingEntry(bankAccount.id, {
      isTransfer: true,
      amount: "-1000",
    });
    const intoCard = await spendingEntry(card.id, {
      isTransfer: true,
      amount: "800",
    });
    const investments = await db
      .insert(schema.investmentTransaction)
      .values([
        {
          ownerId: "alice",
          accountId: brokerAccount.id,
          type: "deposit",
          tradeDate: "2026-10-04",
          amount: "1000",
          currency: "SGD",
          fingerprint: "transfer-deposit",
        },
        {
          ownerId: "alice",
          accountId: brokerAccount.id,
          type: "withdrawal",
          tradeDate: "2026-10-04",
          amount: "800",
          currency: "SGD",
          fingerprint: "transfer-withdrawal",
        },
        {
          ownerId: "alice",
          accountId: brokerAccount.id,
          type: "fee",
          tradeDate: "2026-10-04",
          amount: "-2",
          currency: "SGD",
          fingerprint: "separate-fee",
        },
      ])
      .returning();
    const review = await alice.transfers.list();
    expect(review.unmatched).toHaveLength(4);
    expect(review.suggestions).toHaveLength(2);
    await alice.transfers.link({
      outgoing: ref(out),
      incoming: ref(investments[0]!, "investment"),
      fee: { amount: "2", currency: "SGD" },
    });
    await alice.transfers.link({
      outgoing: ref(investments[1]!, "investment"),
      incoming: ref(intoCard),
    });
    expect((await alice.transfers.list()).unmatched).toEqual([]);
    expect(
      (await alice.transfers.list()).links.some(
        (s) => s.feeAmount === "2.0000",
      ),
    ).toBe(true);
    expect(await db.$count(schema.investmentTransaction)).toBe(3);
  });
  test("same-currency differences become optional metadata; manual pairs allow other dates and separately recorded fees", async () => {
    const rows = await pair("100");
    await db
      .update(schema.transaction)
      .set({ amount: "99.5" })
      .where(eq(schema.transaction.id, rows.incoming.id));
    expect((await alice.transfers.list()).suggestions[0]?.feeAmount).toBe(
      "0.5000",
    );
    const confirmed = await alice.transfers.link(rows);
    expect((await alice.transfers.list()).links[0]).toMatchObject({
      feeAmount: "0.5000",
      feeCurrency: "SGD",
    });
    await alice.transfers.unlink(confirmed);
    await db
      .update(schema.transaction)
      .set({ postedDate: "2026-11-05" })
      .where(eq(schema.transaction.id, rows.incoming.id));
    await expect(alice.transfers.link(rows)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await alice.transfers.link({
      ...rows,
      manual: true,
      fee: { amount: "3.25", currency: "USD" },
    });
    expect((await alice.transfers.list()).links[0]).toMatchObject({
      feeAmount: "3.2500",
      feeCurrency: "USD",
    });
  });
  test("FX uses existing rate storage and records no implied fee; missing rates require a manual pair", async () => {
    const rows = await pair();
    await db
      .update(schema.transaction)
      .set({ currency: "USD", amount: "750" })
      .where(eq(schema.transaction.id, rows.incoming.id));
    expect((await alice.transfers.list()).suggestions).toEqual([]);
    await expect(alice.transfers.link(rows)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await db.insert(schema.fxRate).values({
      base: "SGD",
      quote: "USD",
      date: "2026-10-05",
      rate: "0.75",
      source: "test",
    });
    expect((await alice.transfers.list()).suggestions[0]).toMatchObject({
      fxRate: "0.75",
      feeAmount: null,
    });
    await alice.transfers.link(rows);
    expect((await alice.transfers.list()).links[0]?.feeAmount).toBeNull();
  });
  test("no counterpart decisions persist, can be reversed, and cannot dismiss a confirmed side", async () => {
    const rows = await pair();
    await alice.transfers.noCounterpart(rows.outgoing);
    const review = await alice.transfers.list();
    expect(review.unmatched).toHaveLength(1);
    expect(review.suggestions).toEqual([]);
    expect(review.excluded[0]?.id).toBe(rows.outgoing.id);
    await expect(
      alice.transfers.link({ ...rows, manual: true }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      bob.transfers.noCounterpart(rows.outgoing),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await alice.transfers.noCounterpart({ ...rows.outgoing, excluded: false });
    await alice.transfers.link(rows);
    await expect(
      alice.transfers.noCounterpart(rows.outgoing),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
  test("rejects same-account, wrong direction, ordinary spending and foreign or merely shared counterparts", async () => {
    const rows = await pair();
    await expect(
      alice.transfers.link({
        outgoing: rows.incoming,
        incoming: rows.outgoing,
        manual: true,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const sameAccount = await spendingEntry(rows.source.id, {
      isTransfer: true,
      amount: "1000",
    });
    await expect(
      alice.transfers.link({
        outgoing: rows.outgoing,
        incoming: ref(sameAccount),
        manual: true,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const ordinary = await spendingEntry(rows.target.id, { amount: "1000" });
    await expect(
      alice.transfers.link({
        outgoing: rows.outgoing,
        incoming: ref(ordinary),
        manual: true,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      bob.transfers.link({ ...rows, manual: true }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const shared = await alice.workspaces.create({
      name: "Shared transfer test",
      kind: "custom",
      displayCurrency: "SGD",
    });
    await db
      .insert(schema.workspaceMember)
      .values({ workspaceId: shared.id, userId: "bob", role: "member" });
    await alice.workspaces.shareAccount({
      workspaceId: shared.id,
      accountId: rows.target.id,
    });
    const foreignAccount = await bob.accounts.create(bank);
    const [foreign] = await db
      .insert(schema.transaction)
      .values({
        ownerId: "bob",
        accountId: foreignAccount.id,
        isTransfer: true,
        amount: "-1000",
        postedDate: "2026-10-03",
        currency: "SGD",
        description: "Bob out",
        fingerprint: "bob-transfer",
      })
      .returning();
    await expect(
      bob.transfers.link({
        outgoing: ref(foreign!),
        incoming: rows.incoming,
        manual: true,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await bob.transfers.list()).unmatched.map((s) => s.id)).toEqual([
      foreign!.id,
    ]);
  });
  test("competing confirmations cannot consume the same side, including manual attempts to reuse it", async () => {
    const rows = await pair();
    const third = await alice.accounts.create({
      ...bank,
      name: "Third account",
    });
    const other = await spendingEntry(third.id, {
      isTransfer: true,
      amount: "1000",
    });
    const results = await Promise.allSettled([
      alice.transfers.link(rows),
      alice.transfers.link({ outgoing: rows.outgoing, incoming: ref(other) }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(await db.$count(schema.transferLink)).toBe(1);
  });
  test("financial edits invalidate matching and exclusions; source deletion cascades the link", async () => {
    const rows = await pair();
    await alice.transfers.link(rows);
    await alice.spending.bulkUpdate({
      ids: [rows.outgoing.id],
      changes: { isTransfer: false },
    });
    expect((await alice.transfers.list()).links).toEqual([]);
    await alice.spending.bulkUpdate({
      ids: [rows.outgoing.id],
      changes: { isTransfer: true },
    });
    await alice.transfers.noCounterpart(rows.outgoing);
    await alice.spending.update({
      id: rows.outgoing.id,
      accountId: rows.source.id,
      postedDate: "2026-10-04",
      description: "Transfer edited",
      merchant: null,
      amount: "-1000",
      currency: "SGD",
      categoryId: null,
      isTransfer: true,
      notes: null,
    });
    expect((await alice.transfers.list()).excluded).toEqual([]);
    await alice.transfers.link(rows);
    await alice.spending.remove(rows.outgoing);
    expect((await alice.transfers.list()).links).toEqual([]);
    expect((await alice.transfers.list()).unmatched).toHaveLength(1);
  });
  test("schema rejects invalid sides, cross-role reuse and invalid fees", async () => {
    const rows = await pair();
    const insert = (values: typeof schema.transferLink.$inferInsert) =>
      db.insert(schema.transferLink).values(values).execute();
    await expect(
      insert({ ownerId: "alice", incomingTransactionId: rows.incoming.id }),
    ).rejects.toThrow();
    await expect(
      insert({
        ownerId: "alice",
        outgoingTransactionId: rows.outgoing.id,
        incomingTransactionId: rows.incoming.id,
        feeAmount: "-1",
        feeCurrency: "SGD",
      }),
    ).rejects.toThrow();
    await expect(
      insert({
        ownerId: "alice",
        outgoingTransactionId: rows.outgoing.id,
        incomingTransactionId: rows.incoming.id,
        feeCurrency: "SGD",
      }),
    ).rejects.toThrow();
    await alice.transfers.link(rows);
    await expect(
      insert({
        ownerId: "alice",
        outgoingTransactionId: rows.outgoing.id,
        incomingTransactionId: rows.incoming.id,
      }),
    ).rejects.toThrow();
    const third = await spendingEntry(rows.source.id, {
      isTransfer: true,
      amount: "-1000",
    });
    await expect(
      insert({
        ownerId: "alice",
        outgoingTransactionId: third.id,
        incomingTransactionId: rows.outgoing.id,
      }),
    ).rejects.toThrow();
    await expect(
      alice.transfers.link({ ...rows, fee: { amount: "-1", currency: "SGD" } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
  test("review history pages by keyset, unaffected by reviews added between pages", async () => {
    const account = await alice.accounts.create(bank);
    const exclude = async (n: number) => {
      const entry = await spendingEntry(account.id, {
        isTransfer: true,
        amount: `-${n}`,
        description: `Transfer ${n}`,
      });
      await alice.transfers.noCounterpart({
        id: entry.id,
        kind: "transaction",
      });
      return entry.id;
    };
    const original = [await exclude(1), await exclude(2), await exclude(3)];
    const first = await alice.transfers.history({ limit: 2 });
    expect(first.excluded).toHaveLength(2);
    expect(first).toMatchObject({ moreExcluded: true, moreLinks: false });
    // An empty list is exhausted from the start; only exclusions continue.
    expect(first.nextCursor).toMatchObject({ links: null });
    // A newer review would shift an offset by one and repeat a row; a keyset does not.
    await exclude(4);
    const second = await alice.transfers.history({
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(second.nextCursor).toBeNull();
    const seen = [...first.excluded, ...second.excluded].map((s) => s.id);
    expect(seen).toHaveLength(3);
    expect([...seen].sort()).toEqual([...original].sort());
  });
});
