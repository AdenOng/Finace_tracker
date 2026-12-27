/**
 * Shared harness for the finance router suites: one in-memory Postgres with the real migrations,
 * three synthetic people and their tRPC callers. Call `setupFinance()` at the top of a test file;
 * financial tables are emptied before every test.
 */
import { afterAll, beforeAll, beforeEach, mock, spyOn } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

import type { Database } from "../../src/server/db";
import * as schema from "../../src/server/db/schema";
import { exchangeRates } from "../../src/server/modules/portfolio/exchange-rates";

export const engine = new PGlite();
const spyOnRates = () => spyOn(exchangeRates, "latest").mockResolvedValue([]);
export let ratesRequest = spyOnRates();
export const db = drizzle(engine, { schema });
await mock.module("server-only", () => ({}));
await mock.module("~/server/db", () => ({ db }));
await mock.module("~/server/auth/config", () => ({
  auth: { api: { getSession: async () => null } },
}));
export const { accountsRouter } =
  await import("../../src/server/api/routers/accounts");
export const { planningRouter } =
  await import("../../src/server/api/routers/planning");
export const { portfolioRouter } =
  await import("../../src/server/api/routers/portfolio");
export const { investmentsRouter } =
  await import("../../src/server/api/routers/investments");
export const { transfersRouter } =
  await import("../../src/server/api/routers/transfers");
export const { spendingRouter } =
  await import("../../src/server/api/routers/spending");
export const { merchantRulesRouter } =
  await import("../../src/server/api/routers/merchant-rules");
export const { reconciliationRouter } =
  await import("../../src/server/api/routers/reconciliation");
export const { workspacesRouter } =
  await import("../../src/server/api/routers/workspaces");
export const { settingsRouter } =
  await import("../../src/server/api/routers/settings");
export const { preset } = await import("../../src/server/lib/preset");
export const { findPendingWorkspaceInvitation, acceptWorkspaceInvitation } =
  await import("../../src/server/modules/workspaces/invitations");
export const { resolveAccessScope, resolveWorkspaceScope } =
  await import("../../src/server/lib/access");
export const { latestHoldings } =
  await import("../../src/server/modules/portfolio/holdings");
export const { createTRPCRouter } = await import("../../src/server/api/trpc");
export const { backfillPriceHistory, coversRange, refreshQuotes } =
  await import("../../src/server/modules/portfolio/market-health");
export const { cachedInstanceSettings, setCachedInstanceSettings } =
  await import("../../src/server/lib/instance-settings-cache");
export const { backfillFrom, estimatedTimeline, recordNetWorth } =
  await import("../../src/server/modules/portfolio/history");

export function contextFor(id: string) {
  return {
    db: db as unknown as Database,
    headers: new Headers(),
    session: {
      session: {
        id: `session-${id}`,
        userId: id,
        token: `synthetic-token-${id}`,
        expiresAt: new Date(Date.now() + 60_000),
        createdAt: new Date(),
        updatedAt: new Date(),
        ipAddress: null,
        userAgent: null,
        impersonatedBy: null,
      },
      user: {
        id,
        name: `Example ${id}`,
        email: `${id}@example.com`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
        image: null,
        role: "user",
        banned: false,
        banReason: null,
        banExpires: null,
        twoFactorEnabled: true,
      },
    },
  };
}

export const callers = (id: string) => ({
  planning: planningRouter.createCaller(contextFor(id)),
  workspaces: workspacesRouter.createCaller(contextFor(id)),
  accounts: accountsRouter.createCaller(contextFor(id)),
  portfolio: portfolioRouter.createCaller(contextFor(id)),
  investments: investmentsRouter.createCaller(contextFor(id)),
  spending: spendingRouter.createCaller(contextFor(id)),
  transfers: transfersRouter.createCaller(contextFor(id)),
  rules: merchantRulesRouter.createCaller(contextFor(id)),
  reconciliation: reconciliationRouter.createCaller(contextFor(id)),
});
export const alice = callers("alice");
export const bob = callers("bob");
export const charlie = callers("charlie");

export let groceriesId: string;

export function setupFinance() {
  // Bun shares modules between test files in one process: the database is migrated once, and its
  // module mock is applied again in case another suite replaced it.
  beforeAll(async () => {
    await mock.module("~/server/db", () => ({ db }));
    ratesRequest = spyOnRates();
    if (groceriesId) return;
    const journal = (await Bun.file(
      new URL("../../drizzle/meta/_journal.json", import.meta.url),
    ).json()) as { entries: { tag: string }[] };
    for (const { tag } of journal.entries) {
      await engine.exec(
        await Bun.file(
          new URL(`../../drizzle/${tag}.sql`, import.meta.url),
        ).text(),
      );
    }
    await db.insert(schema.user).values([
      { id: "alice", name: "Example Alice", email: "alice@example.com" },
      { id: "bob", name: "Example Bob", email: "bob@example.com" },
      { id: "charlie", name: "Example Charlie", email: "charlie@example.com" },
    ]);
    await db.insert(schema.currency).values([
      { code: "SGD", name: "Singapore dollar", symbol: "S$" },
      { code: "USD", name: "US dollar", symbol: "US$" },
    ]);
    const [groceries] = await db
      .insert(schema.category)
      .values({ key: "groceries", name: "Groceries" })
      .returning();
    groceriesId = groceries!.id;
  }, 30_000);
  beforeEach(async () => {
    ratesRequest.mockReset();
    ratesRequest.mockResolvedValue([]);
    await engine.exec(
      "TRUNCATE TABLE workspace, audit_log, financial_account, security, fx_rate, user_settings, merchant_rule, networth_snapshot, category_budget CASCADE",
    );
  });
  afterAll(() => {
    ratesRequest.mockRestore();
  });
}

export const bank = {
  name: "Everyday",
  type: "checking" as const,
  institutionId: null,
  currency: "SGD",
  last4: "",
  notes: "",
};
export const broker = { ...bank, name: "Broker", type: "brokerage" as const };
export async function spendingEntry(
  accountId: string,
  overrides: Partial<Parameters<typeof alice.spending.create>[0]> = {},
) {
  return alice.spending.create({
    accountId,
    postedDate: "2026-10-03",
    description: "Supermarket",
    merchant: null,
    amount: "-0.1",
    currency: "SGD",
    categoryId: null,
    isTransfer: false,
    notes: null,
    ...overrides,
  });
}
export const october = { month: "2026-10", accountId: null, categoryId: null };

export const workspaceDefaults = {
  name: "Our family",
  kind: "family" as const,
  displayCurrency: "SGD",
};
export const workspaceToken = (url: string) =>
  new URL(url).pathname.split("/").at(-1)!;
export async function addWorkspaceMember(
  workspaceId: string,
  id: "bob" | "charlie",
  role: "member" | "viewer" = "member",
) {
  const invite = await alice.workspaces.invite({
    workspaceId,
    email: `${id}@example.com`,
    role,
  });
  await callers(id).workspaces.acceptInvitation({
    token: workspaceToken(invite.url),
  });
  return invite;
}
export async function workspaceFixture() {
  const { id: workspaceId } = await alice.workspaces.create(workspaceDefaults);
  await addWorkspaceMember(workspaceId, "bob");
  const shared = await alice.accounts.create({ ...bank, name: "Shared bank" });
  const privateAccount = await alice.accounts.create({
    ...bank,
    name: "Private bank",
  });
  await alice.workspaces.shareAccount({ workspaceId, accountId: shared.id });
  await alice.portfolio.recordSnapshot({
    accountId: shared.id,
    asOf: "2026-10-01",
    positions: [],
    cash: [{ currency: "SGD", amount: "100.1234" }],
  });
  await alice.portfolio.recordSnapshot({
    accountId: privateAccount.id,
    asOf: "2026-10-01",
    positions: [],
    cash: [{ currency: "SGD", amount: "900" }],
  });
  const entry = await spendingEntry(shared.id);
  await spendingEntry(privateAccount.id);
  return { workspaceId, shared, privateAccount, entry };
}
