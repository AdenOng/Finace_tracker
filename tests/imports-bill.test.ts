import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import type { Database } from "../src/server/db";
import * as schema from "../src/server/db/schema";
import {
  alice,
  bank,
  bob,
  contextFor,
  db,
  resolveAccessScope,
  setupFinance,
} from "./fixtures/finance";

const { importsRouter } = await import("../src/server/api/routers/imports");
const { stageExtraction } = await import("../src/server/modules/imports/stage");
const { buildStatementSchema } =
  await import("../src/server/modules/extraction/schemas");

setupFinance();
const imports = importsRouter.createCaller(contextFor("alice"));

/** A card statement as the reader returns it, staged for review. */
async function cardStatementJob(
  cardId: string,
  name: string,
  overrides: Record<string, unknown> = {},
) {
  const out = buildStatementSchema(["groceries"]).parse({
    documentType: "card_statement",
    institutionName: null,
    accountName: null,
    accountLast4: null,
    currency: "SGD",
    periodStart: "2026-09-01",
    periodEnd: "2026-09-30",
    openingBalance: 0,
    openingBalanceDirection: "owed",
    closingBalance: 45.5,
    closingBalanceDirection: "owed",
    paymentDueDate: "2026-10-25",
    transactions: [
      {
        date: "2026-09-10",
        postedDate: null,
        description: name,
        merchant: null,
        amount: -45.5,
        currency: "SGD",
        originalAmount: null,
        originalCurrency: null,
        categoryKey: null,
        isTransfer: false,
      },
    ],
    positions: [],
    cashBalances: [],
    investmentTransactions: [],
    warnings: [],
    ...overrides,
  });
  const [doc] = await db
    .insert(schema.document)
    .values({
      ownerId: "alice",
      accountId: cardId,
      fileName: `${name}.pdf`,
      mimeType: "application/pdf",
      sizeBytes: 1,
      sha256: name,
      storageKey: name,
    })
    .returning();
  const [job] = await db
    .insert(schema.extractionJob)
    .values({
      ownerId: "alice",
      documentId: doc!.id,
      status: "needs_review",
      result: out,
    })
    .returning();
  await (db as unknown as Database).transaction((tx) =>
    stageExtraction(
      tx,
      resolveAccessScope("alice"),
      job!.id,
      { id: cardId, type: "credit_card", currency: "SGD" },
      out,
    ),
  );
  return job!.id;
}
const setup = async () => ({
  card: await alice.accounts.create({
    ...bank,
    name: "Card",
    type: "credit_card" as const,
  }),
  everyday: await alice.accounts.create(bank),
});
const bill = (bankAccountId: string) => ({
  bankAccountId,
  statementDate: "2026-09-30",
  dueDate: "2026-10-25",
  amountDue: "45.50",
});

test("saving a card statement can record its bill and the bank that pays it", async () => {
  const { card, everyday } = await setup();
  const jobId = await cardStatementJob(card.id, "september");
  expect((await imports.get({ id: jobId })).summary).toMatchObject({
    paymentDueDate: "2026-10-25",
    periodEnd: "2026-09-30",
  });
  expect(await alice.planning.billSetup({ cardAccountId: card.id })).toEqual({
    currency: "SGD",
    bankAccountId: null,
    banks: [{ id: everyday.id, name: "Everyday" }],
    billedDates: [],
  });
  expect(
    await imports.commit({
      jobId,
      asOf: "2026-09-30",
      bill: bill(everyday.id),
    }),
  ).toMatchObject({ transactions: 1, balances: 1, bills: 1 });
  expect((await alice.planning.overview()).bills).toMatchObject([
    {
      cardAccountId: card.id,
      bankAccountId: everyday.id,
      statementDate: "2026-09-30",
      dueDate: "2026-10-25",
      amountDue: "45.5000",
      currency: "SGD",
    },
  ]);
  expect(
    await alice.planning.billSetup({ cardAccountId: card.id }),
  ).toMatchObject({
    bankAccountId: everyday.id,
    billedDates: ["2026-09-30"],
  });
  await expect(
    bob.planning.billSetup({ cardAccountId: card.id }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("a bill already recorded for that statement is left as it was", async () => {
  const { card, everyday } = await setup();
  await alice.planning.setPaymentBank({
    cardAccountId: card.id,
    bankAccountId: everyday.id,
  });
  await alice.planning.createStatement({
    cardAccountId: card.id,
    statementDate: "2026-09-30",
    dueDate: "2026-10-20",
    amountDue: "99",
  });
  const jobId = await cardStatementJob(card.id, "repeat");
  expect(
    await imports.commit({
      jobId,
      asOf: "2026-09-30",
      bill: bill(everyday.id),
    }),
  ).toMatchObject({ transactions: 1, bills: 0 });
  expect(await db.select().from(schema.cardStatement)).toMatchObject([
    { dueDate: "2026-10-20", amountDue: "99.0000" },
  ]);
});

test("nothing is saved when the bill cannot be, and bills stay optional", async () => {
  const { card, everyday } = await setup();
  const foreign = await bob.accounts.create(bank);
  const wallet = await alice.accounts.create({
    ...bank,
    name: "Dollars",
    currency: "USD",
  });
  const jobId = await cardStatementJob(card.id, "atomic");
  const save = (values: ReturnType<typeof bill>) =>
    imports.commit({ jobId, asOf: "2026-09-30", bill: values });
  await expect(save(bill(foreign.id))).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(save(bill(wallet.id))).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  await expect(save(bill(card.id))).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  for (const invalid of [
    { dueDate: "2026-09-30" },
    { statementDate: "2999-01-01", dueDate: "2999-02-01" },
    { amountDue: "-1" },
  ])
    await expect(
      save({ ...bill(everyday.id), ...invalid }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await db.select().from(schema.transaction)).toHaveLength(0);
  expect(await db.select().from(schema.cardPaymentAccount)).toHaveLength(0);

  expect(await imports.commit({ jobId, asOf: "2026-09-30" })).toMatchObject({
    transactions: 1,
    bills: 0,
  });
  expect(await db.select().from(schema.cardStatement)).toHaveLength(0);
});

test("imports read before due dates were extracted still open", async () => {
  const { card } = await setup();
  const jobId = await cardStatementJob(card.id, "older");
  const [job] = await db
    .select()
    .from(schema.extractionJob)
    .where(eq(schema.extractionJob.id, jobId));
  const older = Object.fromEntries(
    Object.entries(job!.result as Record<string, unknown>).filter(
      ([key]) => key !== "paymentDueDate",
    ),
  );
  await db
    .update(schema.extractionJob)
    .set({ result: older })
    .where(eq(schema.extractionJob.id, jobId));
  expect((await imports.get({ id: jobId })).summary?.paymentDueDate).toBeNull();
});
