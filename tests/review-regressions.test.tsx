/** Cases found while reviewing imports, broker sync, returns and planning. */
import { beforeEach, describe, expect, test } from "bun:test";
import { QueryClientProvider } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { eq } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";

import { useStatementBill } from "../src/components/imports/review/bill-section";
import { addDays } from "../src/lib/cash-flow";
import { applyMapping, guessMapping, parseCsv } from "../src/lib/csv-import";
import { todayIso } from "../src/lib/dates";
import type { Database } from "../src/server/db";
import * as schema from "../src/server/db/schema";
import type { StatementExtraction } from "../src/server/modules/extraction/schemas";
import { createQueryClient } from "../src/trpc/query-client";
import { api } from "../src/trpc/react";
import {
  alice,
  bank,
  broker,
  contextFor,
  db,
  resolveAccessScope,
  setupFinance,
  spendingEntry,
} from "./fixtures/finance";

const { brokersRouter } = await import("../src/server/api/routers/brokers");
const { importsRouter } = await import("../src/server/api/routers/imports");
const { claimSync, runSync } =
  await import("../src/server/modules/brokers/sync");
const { stageExtraction } = await import("../src/server/modules/imports/stage");

setupFinance();
const scope = resolveAccessScope("alice");
const database = db as unknown as Database;
const brokers = brokersRouter.createCaller(contextFor("alice"));
const imports = importsRouter.createCaller(contextFor("alice"));
beforeEach(async () => {
  // Removing a test account does not remove the owner's import history.
  await db
    .delete(schema.document)
    .where(eq(schema.document.ownerId, scope.userId));
});

function csv(text: string, type: "credit_card" | "brokerage") {
  const rows = parseCsv(text);
  return applyMapping(rows, guessMapping(rows, { type, currency: "SGD" }), type)
    .extraction;
}

async function staged(
  accountId: string,
  type: "credit_card" | "brokerage",
  out: StatementExtraction,
) {
  const [doc] = await db
    .insert(schema.document)
    .values({
      ownerId: scope.userId,
      accountId,
      fileName: "example.csv",
      mimeType: "text/csv",
      sizeBytes: 1,
      sha256: "fixture",
      storageKey: "fixture",
    })
    .returning();
  const [job] = await db
    .insert(schema.extractionJob)
    .values({
      ownerId: scope.userId,
      documentId: doc!.id,
      status: "needs_review",
      result: out,
    })
    .returning();
  await database.transaction((tx) =>
    stageExtraction(
      tx,
      scope,
      job!.id,
      { id: accountId, type, currency: "SGD" },
      out,
    ),
  );
  return imports.get({ id: job!.id });
}

const cardExport =
  "Date,Description,Amount,Balance\n2026-10-02,Cafe,-10,120\n2026-10-01,Cafe,-10,110";
test("newest-first card balances retain the debt sign and the closing date", async () => {
  const { id } = await alice.accounts.create({ ...bank, type: "credit_card" });
  const job = await staged(id, "credit_card", csv(cardExport, "credit_card"));
  expect(job.balanceCheck.closingBalance).toBe("-120");
});

test("a USD closing balance cannot preselect an SGD bill", async () => {
  const { id } = await alice.accounts.create({ ...bank, type: "credit_card" });
  const { id: bankAccountId } = await alice.accounts.create(bank);
  const key = { cardAccountId: id };
  await alice.planning.setPaymentBank({ ...key, bankAccountId });
  const job = await staged(id, "credit_card", {
    ...csv(cardExport, "credit_card"),
    transactions: [],
    currency: "USD",
    openingBalance: 45.5,
    closingBalance: 45.5,
    openingBalanceDirection: "owed",
    closingBalanceDirection: "owed",
    paymentDueDate: "2026-10-25",
  });
  const client = createQueryClient();
  client.setQueryData(
    getQueryKey(api.planning.billSetup, key, "query"),
    await alice.planning.billSetup(key),
  );
  function Probe() {
    const bill = useStatementBill(job, job.balanceCheck.closingBalance);
    return bill.input ? "queued" : "needs input";
  }
  const state = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <api.Provider
        client={api.createClient({ links: [] })}
        queryClient={client}
      >
        <Probe />
      </api.Provider>
    </QueryClientProvider>,
  );
  expect(state).toBe("needs input");
});

const trade =
  '<Trade tradeID="9" currency="USD" symbol="XYZ" assetCategory="STK" tradeDate="20260925" buySell="BUY" quantity="1" tradePrice="1" netCash="-1"/>';
async function connect(autoSave = true) {
  const { id: accountId } = await alice.accounts.create({
    ...broker,
    currency: "USD",
    last4: "0001",
  });
  const settings = { accountId, queryId: "42", autoSave, autoSync: true };
  const { id } = await brokers.save({
    ...settings,
    token: "12345678901234567890",
  });
  async function sync({
    account = "U0000001",
    to = "20260930",
    cash = "1000",
    position = 'position="10"',
    trades = "",
    duringFetch = (): Promise<void> => Promise.resolve(),
  } = {}) {
    const xml = `<FlexQueryResponse><FlexStatements>
    <FlexStatement accountId="${account}" fromDate="20260901" toDate="${to}">
      <OpenPositions><OpenPosition symbol="ACME" currency="USD" ${position} markPrice="150" costBasisPrice="100" assetCategory="STK"/></OpenPositions>
      <CashReport><CashReportCurrency currency="USD" endingCash="${cash}"/></CashReport>
      <Trades>${trades}</Trades>
    </FlexStatement>
   </FlexStatements></FlexQueryResponse>`;
    expect(await claimSync(database, scope, id)).toBe(true);
    await runSync(database, scope, id, async () => {
      await duringFetch();
      return xml;
    });
  }
  return { sync, settings };
}

describe("broker sync", () => {
  test("an unreadable position cannot turn into an automatic cash-only snapshot", async () => {
    const { sync } = await connect();
    await sync({ position: "" });
    expect(await db.$count(schema.accountSnapshot)).toBe(0);
  });
  test("the wrong broker account cannot auto-save into the connected account", async () => {
    const { sync } = await connect();
    await sync({ account: "U0009999" });
    expect(await db.$count(schema.accountSnapshot)).toBe(0);
  });
  test("turning off auto-save while awaiting the broker takes effect before commit", async () => {
    const { sync, settings } = await connect();
    await sync({
      duringFetch: async () => {
        await brokers.save({ ...settings, autoSave: false });
      },
    });
    expect(await db.$count(schema.accountSnapshot)).toBe(0);
  });
  test("a shorter report preserves pending trades after its end date", async () => {
    const { sync } = await connect(false);
    await sync({ trades: trade });
    await sync({ to: "20260915" });
    const rows = await db.select().from(schema.stagedRow);
    expect(rows.some((row) => row.data.reference === "9")).toBe(true);
  });
  test("the next daily sync does not revert a saved skip decision to accept", async () => {
    const { sync } = await connect(false);
    await sync({ trades: trade });
    const [job] = await imports.list();
    const row = (await imports.get({ id: job!.id })).rows.find(
      (r) => r.kind === "investment_transaction",
    )!;
    await imports.updateRows({
      jobId: job!.id,
      ids: [row.id],
      decision: "skip",
    });
    await sync({ to: "20261001", trades: trade });
    const decisions = (await db.select().from(schema.stagedRow))
      .filter((r) => r.data.reference === "9")
      .map((r) => r.decision);
    expect(decisions).toContain("skip");
  });
  test("a corrected cash balance for an existing date is saved or offered for review", async () => {
    const { sync } = await connect();
    await sync({ cash: "100" });
    await sync({ cash: "120" });
    const balances = await db.select().from(schema.cashBalance);
    const pending = (await imports.list()).filter(
      (j) => j.status === "needs_review",
    );
    const reviews = await Promise.all(
      pending.map((j) => imports.get({ id: j.id })),
    );
    expect(
      balances.some((b) => Number(b.amount) === 120) ||
        reviews.some((j) =>
          j.rows.some(
            (r) => r.kind === "cash_balance" && Number(r.data.amount) === 120,
          ),
        ),
    ).toBe(true);
  });
});

async function saleAfterSnapshot(empty: boolean) {
  const { id } = await alice.accounts.create(broker);
  await alice.portfolio.recordSnapshot({
    accountId: id,
    asOf: "2026-01-01",
    positions: [
      {
        symbol: "ACME",
        exchange: "XNAS",
        assetClass: "stock",
        quantity: "10",
        averageCost: "100",
        price: "150",
        currency: "SGD",
        value: null,
        name: "Acme",
      },
    ],
    cash: [],
  });
  if (empty)
    await alice.portfolio.recordSnapshot({
      accountId: id,
      asOf: "2026-02-01",
      positions: [],
      cash: [{ currency: "SGD", amount: "0" }],
    });
  const job = await staged(
    id,
    "brokerage",
    csv(
      "Trade Date,Type,Symbol,Quantity,Price,Amount,Currency\n2026-03-01,Sell,ACME,10,150,1500,SGD",
      "brokerage",
    ),
  );
  expect(
    (await imports.commit({ jobId: job.id, asOf: "2026-03-01" })).activity,
  ).toBe(1);
  return alice.investments.returns();
}
test("selling all ten shares at 150 on a cost of 100 yields 500 overall", async () => {
  const result = await saleAfterSnapshot(false);
  expect(Number(result.total)).toBe(500);
});
test("a zero-cash empty snapshot clears the earlier cost basis", async () => {
  const result = await saleAfterSnapshot(true);
  expect(result.unknownSales).toBe(1);
});

async function addPlan(
  s: Awaited<ReturnType<typeof alice.planning.suggestions>>[number],
) {
  await alice.planning.createSchedule({
    accountId: s.accountId,
    name: s.name,
    amount: s.amount,
    frequency: s.frequency,
    startDate: s.nextDate,
    endDate: null,
  });
}
test("foreign amounts cannot be added to a native-currency plan at face value", async () => {
  const { id } = await alice.accounts.create(bank);
  for (const age of [95, 65, 35, 5])
    await spendingEntry(id, {
      postedDate: addDays(todayIso(), -age),
      description: "Music",
      amount: "-10",
      currency: "USD",
    });
  const [s] = await alice.planning.suggestions();
  if (!s || s.onCard) return;
  await addPlan(s);
  const [saved] = await db.select().from(schema.recurringSchedule);
  expect(saved!.currency === "SGD" && Number(saved!.amount) === -10).toBe(
    false,
  );
});
test("planning one subscription leaves the second subscription with the same payee available", async () => {
  const { id } = await alice.accounts.create(bank);
  for (const age of [95, 65, 35, 5])
    for (const [amount, offset] of [
      ["-4", 0],
      ["-16", 10],
    ] as const)
      await spendingEntry(id, {
        amount,
        description: "Subscriptions",
        postedDate: addDays(todayIso(), -age - offset),
      });
  const before = await alice.planning.suggestions();
  expect(before).toHaveLength(2);
  await addPlan(before[0]!);
  expect((await alice.planning.suggestions()).map((s) => s.amount)).toEqual([
    before[1]!.amount,
  ]);
});
