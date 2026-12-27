import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createHTTPServer } from "@trpc/server/adapters/standalone";
import { api, TRPCReactProvider } from "../src/trpc/react";
import * as schema from "../src/server/db/schema";
import {
  setupFinance,
  db,
  merchantRulesRouter,
  createTRPCRouter,
  contextFor,
  alice,
  bob,
  groceriesId,
  bank,
  spendingEntry,
  october,
} from "./fixtures/finance";

setupFinance();

describe("merchant rules", () => {
  test("previews 500 IDs through the production HTTP client and applies multiple categories", async () => {
    const account = await alice.accounts.create(bank);
    const [other] = await db
      .insert(schema.category)
      .values({
        key: "bulk-rule-category",
        name: "Other bulk category",
      })
      .returning();
    await alice.rules.create({ pattern: "coffee", categoryId: groceriesId });
    await alice.rules.create({ pattern: "books", categoryId: other!.id });
    const rows = await db
      .insert(schema.transaction)
      .values(
        Array.from({ length: 500 }, (_, i) => ({
          ownerId: "alice",
          accountId: account.id,
          postedDate: "2026-10-03",
          description: i % 2 === 0 ? "Coffee" : "Books",
          amount: "-1",
          currency: "SGD",
          source: "manual" as const,
          fingerprint: `bulk-http-${i}`,
        })),
      )
      .returning({ id: schema.transaction.id });
    const ids = rows.map((r) => r.id);
    // Exercise the provider's real transport, rather than bypassing HTTP with a caller.
    const server = createHTTPServer({
      basePath: "/api/trpc/",
      router: createTRPCRouter({ merchantRules: merchantRulesRouter }),
      createContext: () => contextFor("alice"),
      allowMethodOverride: true,
    });
    const requests: { method: string | undefined; url: string | undefined }[] =
      [];
    server.on("request", (req) =>
      requests.push({ method: req.method, url: req.url }),
    );
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing test port");
    const previousPort = process.env.PORT;
    process.env.PORT = String(address.port);
    let client: ReturnType<typeof api.useUtils>["client"] | undefined;
    function CaptureClient() {
      client = api.useUtils().client;
      return null;
    }
    try {
      renderToStaticMarkup(
        createElement(TRPCReactProvider, null, createElement(CaptureClient)),
      );
      const preview = await client!.merchantRules.preview.query({ ids });
      expect(preview.changes).toHaveLength(500);
      expect(requests[0]?.method).toBe("POST");
      expect(requests[0]?.url?.length).toBeLessThan(1000);
      expect(
        await client!.merchantRules.applyRules.mutate({
          ids,
          revision: preview.revision,
        }),
      ).toEqual({ count: 500 });
      const saved = await alice.spending.export(october);
      expect(
        saved.filter(
          (r) => r.categoryId === groceriesId && r.categorySource === "rule",
        ),
      ).toHaveLength(250);
      expect(
        saved.filter(
          (r) => r.categoryId === other!.id && r.categorySource === "rule",
        ),
      ).toHaveLength(250);
    } finally {
      process.env.PORT = previousPort;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  });
  test("uses normalized, literal contains matches and gives specific rules precedence", async () => {
    const account = await alice.accounts.create(bank);
    const [other] = await db
      .insert(schema.category)
      .values({ key: "other-rule-test", name: "Other" })
      .returning();
    await alice.rules.create({ pattern: "MARKET", categoryId: other!.id });
    const rule = await alice.rules.create({
      pattern: "  Supermarket   online  ",
      categoryId: groceriesId,
    });
    await spendingEntry(account.id, {
      description: "CARD SUPERMARKET ONLINE 123",
    });
    const [row] = await alice.spending.list(october);
    expect(row).toMatchObject({
      categoryId: groceriesId,
      categorySource: "rule",
    });
    expect((await alice.rules.list())[0]?.pattern).toBe("supermarket online");
    expect(await bob.rules.list()).toHaveLength(0);
    await expect(
      bob.rules.update({ ...rule, pattern: "taken", categoryId: groceriesId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(bob.rules.remove(rule)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    // SQL wildcard characters are literal text, never patterns.
    await alice.rules.create({ pattern: "%", categoryId: groceriesId });
    await spendingEntry(account.id, { description: "Unmatched" });
    expect(
      (await alice.spending.list(october)).find(
        (r) => r.description === "Unmatched",
      )?.categoryId,
    ).toBeNull();
    await expect(
      alice.rules.create({ pattern: "x", categoryId: crypto.randomUUID() }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  test("previews existing entries, preserves manual choices and transfers, and detects stale reviews", async () => {
    const account = await alice.accounts.create(bank);
    const automatic = await spendingEntry(account.id);
    const manual = await spendingEntry(account.id, { categoryId: groceriesId });
    const transfer = await spendingEntry(account.id, { isTransfer: true });
    const clearedCategory = await spendingEntry(account.id);
    await alice.spending.bulkUpdate({
      ids: [clearedCategory.id],
      changes: { categoryId: null },
    });
    const rule = await alice.rules.create({
      pattern: "market",
      categoryId: groceriesId,
    });
    const ids = [automatic.id, manual.id, transfer.id, clearedCategory.id];
    const preview = await alice.rules.preview({ ids });
    expect(preview.changes.map((r) => r.id)).toEqual([automatic.id]);
    expect(preview.skipped).toBe(3);
    await expect(bob.rules.preview({ ids })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await alice.rules.update({
      ...rule,
      pattern: "supermarket",
      categoryId: groceriesId,
    });
    await expect(
      alice.rules.applyRules({ ids, revision: preview.revision }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const reviewed = await alice.rules.preview({ ids });
    expect(
      await alice.rules.applyRules({ ids, revision: reviewed.revision }),
    ).toEqual({ count: 1 });
    expect(
      (await alice.spending.list(october)).find((r) => r.id === automatic.id)
        ?.categorySource,
    ).toBe("rule");
    expect((await alice.rules.preview({ ids })).changes).toHaveLength(0);
  });

  test("a manually changed category is preserved on later rule application", async () => {
    const account = await alice.accounts.create(bank);
    await alice.rules.create({
      pattern: "supermarket",
      categoryId: groceriesId,
    });
    const entry = await spendingEntry(account.id);
    const [row] = await alice.spending.list(october);
    await alice.spending.update({
      ...row!,
      merchant: null,
      categoryId: null,
      notes: null,
    });
    expect((await alice.spending.list(october))[0]).toMatchObject({
      categoryId: null,
      categorySource: "user",
    });
    expect(
      (await alice.rules.preview({ ids: [entry.id] })).changes,
    ).toHaveLength(0);
  });
});

describe("bulk transactions", () => {
  test("bulk notes preserve distinct nullable categories, transfer flags and provenance", async () => {
    const account = await alice.accounts.create(bank);
    const originals = await db
      .insert(schema.transaction)
      .values(
        [
          {
            categoryId: groceriesId,
            categorySource: "ai" as const,
            isTransfer: false,
          },
          {
            categoryId: groceriesId,
            categorySource: "rule" as const,
            isTransfer: false,
          },
          { categoryId: null, categorySource: null, isTransfer: true },
        ].map((classification, index) => ({
          ownerId: "alice",
          accountId: account.id,
          postedDate: "2026-10-03",
          description: "Mixed bulk patch",
          amount: "-10",
          currency: "SGD",
          fingerprint: `mixed-bulk-${index}`,
          ...classification,
        })),
      )
      .returning();
    expect(
      await alice.spending.bulkUpdate({
        ids: originals.map((row) => row.id),
        changes: { notes: "Shared note", merchant: "Shared merchant" },
      }),
    ).toEqual({ count: 3 });
    const rows = await alice.spending.list({
      ...october,
      accountId: account.id,
    });
    for (const original of originals) {
      expect(rows.find((row) => row.id === original.id)).toMatchObject({
        categoryId: original.categoryId,
        categorySource: original.categorySource,
        isTransfer: original.isTransfer,
        notes: "Shared note",
        merchant: "Shared merchant",
        amount: "-10.0000",
      });
    }
  });
  test("updates only chosen fields and rejects mixed ownership atomically", async () => {
    const account = await alice.accounts.create(bank);
    const first = await spendingEntry(account.id, {
      notes: "Keep",
      merchant: "Market",
    });
    const second = await spendingEntry(account.id, {
      amount: "-0.2",
      notes: "Also keep",
    });
    const result = await alice.spending.bulkUpdate({
      ids: [first.id, second.id],
      changes: { categoryId: groceriesId, cleared: true },
    });
    expect(result.count).toBe(2);
    let rows = await alice.spending.list(october);
    expect(rows.every((r) => r.cleared && r.categorySource === "user")).toBe(
      true,
    );
    expect(rows.find((r) => r.id === first.id)).toMatchObject({
      notes: "Keep",
      merchant: "Market",
      amount: "-0.1000",
    });
    const other = await bob.accounts.create(bank);
    const foreign = await bob.spending.create({
      accountId: other.id,
      postedDate: "2026-10-03",
      description: "Private",
      merchant: null,
      amount: "-1",
      currency: null,
      categoryId: null,
      isTransfer: false,
      notes: null,
    });
    await expect(
      alice.spending.bulkUpdate({
        ids: [first.id, foreign.id],
        changes: { notes: "Taken" },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      alice.spending.bulkRemove({ ids: [first.id, foreign.id] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    rows = await alice.spending.list(october);
    expect(rows.find((r) => r.id === first.id)?.notes).toBe("Keep");
    await alice.spending.bulkUpdate({
      ids: [first.id],
      changes: { merchant: "", notes: "", categoryId: null },
    });
    expect(
      (await alice.spending.list(october)).find((r) => r.id === first.id),
    ).toMatchObject({
      merchant: null,
      notes: null,
      categoryId: null,
      categorySource: "user",
    });
    await expect(
      alice.spending.bulkUpdate({ ids: [first.id], changes: {} }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      alice.spending.bulkRemove({ ids: [first.id, first.id] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      alice.spending.bulkUpdate({
        ids: [first.id, second.id],
        changes: { categoryId: crypto.randomUUID() },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(
      await alice.spending.bulkRemove({ ids: [first.id, second.id] }),
    ).toEqual({ count: 2 });
    expect(await alice.spending.list(october)).toHaveLength(0);
  });
});

test("merchant rules derive transfer status on manual creation and application to existing entries", async () => {
  const account = await alice.accounts.create(bank);
  const [transfer] = await db
    .insert(schema.category)
    .values({ key: "transfer-rule", name: "Transfers", kind: "transfer" })
    .returning();
  const existing = await spendingEntry(account.id, {
    description: "Broker deposit",
  });
  await alice.rules.create({
    pattern: "broker deposit",
    categoryId: transfer!.id,
  });
  const created = await spendingEntry(account.id, {
    description: "Broker deposit",
  });
  const ids = [existing.id];
  const preview = await alice.rules.preview({ ids });
  await alice.rules.applyRules({ ids, revision: preview.revision });
  const rows = await alice.spending.list(october);
  for (const id of [existing.id, created.id])
    expect(rows.find((r) => r.id === id)).toMatchObject({
      categoryId: transfer!.id,
      isTransfer: true,
      categorySource: "rule",
    });
});
