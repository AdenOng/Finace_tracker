import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { type Database } from "../src/server/db";
import * as schema from "../src/server/db/schema";
import {
  setupFinance,
  workspaceDefaults,
  workspaceToken,
  addWorkspaceMember,
  workspaceFixture,
  db,
  accountsRouter,
  workspacesRouter,
  findPendingWorkspaceInvitation,
  acceptWorkspaceInvitation,
  resolveAccessScope,
  resolveWorkspaceScope,
  latestHoldings,
  contextFor,
  callers,
  alice,
  bob,
  charlie,
  bank,
  broker,
} from "./fixtures/finance";

setupFinance();

describe("workspace visibility", () => {
  test("shows only explicitly shared accounts and preserves personal scope", async () => {
    const { workspaceId, shared, privateAccount } = await workspaceFixture();
    const own = await bob.accounts.create({ ...bank, name: "Bob private" });
    await bob.portfolio.recordSnapshot({
      accountId: own.id,
      asOf: "2026-10-01",
      positions: [],
      cash: [{ currency: "SGD", amount: "50" }],
    });
    const rows = await bob.accounts.list({ workspaceId });
    expect(rows.map((r) => r.id)).toEqual([shared.id]);
    expect(rows[0]).toMatchObject({
      ownerId: "alice",
      ownerName: "Example Alice",
      totals: [{ currency: "SGD", amount: "100.1234" }],
    });
    expect(
      (await bob.accounts.get({ ...shared, workspaceId })).holdings?.cash,
    ).toEqual([{ currency: "SGD", amount: "100.1234", bucket: null }]);
    expect((await bob.portfolio.netWorth({ workspaceId })).total).toBe(
      "100.1234",
    );
    expect((await bob.portfolio.netWorth()).total).toBe("50");
    expect((await alice.portfolio.netWorth()).total).toBe("1000.1234");
    expect((await alice.portfolio.netWorth({ workspaceId })).total).toBe(
      "100.1234",
    );
    await expect(
      bob.accounts.get({ ...privateAccount, workspaceId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(bob.accounts.get(shared)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const transactions = await bob.spending.list({
      workspaceId,
      month: "2026-10",
      accountId: null,
      categoryId: null,
    });
    expect(transactions).toHaveLength(1);
    expect(transactions[0]!.accountId).toBe(shared.id);
    expect(
      await bob.spending.list({
        workspaceId,
        month: "2026-10",
        accountId: privateAccount.id,
        categoryId: null,
      }),
    ).toEqual([]);
    expect(
      await bob.spending.list({
        month: "2026-10",
        accountId: null,
        categoryId: null,
      }),
    ).toEqual([]);
    expect(await bob.workspaces.get({ workspaceId })).toMatchObject({
      role: "member",
      invitations: [],
    });
  });

  test("membership does not grant private access and separate audiences cannot see each other's accounts", async () => {
    const { workspaceId, privateAccount, shared } = await workspaceFixture();
    const other = await alice.workspaces.create({
      ...workspaceDefaults,
      name: "Investor audience",
      kind: "fund",
    });
    await addWorkspaceMember(other.id, "charlie", "viewer");
    await alice.workspaces.shareAccount({
      workspaceId: other.id,
      accountId: privateAccount.id,
    });
    expect(
      (await charlie.accounts.list({ workspaceId: other.id })).map((a) => a.id),
    ).toEqual([privateAccount.id]);
    await expect(
      charlie.accounts.get({ ...shared, workspaceId: other.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    for (const operation of [
      () => charlie.workspaces.get({ workspaceId }),
      () => charlie.accounts.list({ workspaceId }),
      () => charlie.portfolio.netWorth({ workspaceId }),
      () => charlie.spending.summary({ workspaceId, month: "2026-10" }),
      () => bob.accounts.list({ workspaceId: other.id }),
    ])
      await expect(operation()).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Instance admins have no implicit access to shared or private finances.
    const adminContext = contextFor("charlie");
    adminContext.session.user.role = "admin";
    await expect(
      accountsRouter.createCaller(adminContext).list({ workspaceId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const empty = await alice.workspaces.create({
      ...workspaceDefaults,
      name: "Empty",
    });
    expect(await alice.accounts.list({ workspaceId: empty.id })).toEqual([]);
  });

  test("sharing never permits financial mutations, snapshots, bulk edits, or reconciliation", async () => {
    const { workspaceId, shared, entry } = await workspaceFixture();
    expect(await bob.accounts.list({ workspaceId })).toHaveLength(1);
    for (const operation of [
      () => bob.accounts.update({ ...bank, id: shared.id }),
      () => bob.accounts.remove(shared),
      () => bob.accounts.restore(shared),
      () =>
        bob.portfolio.recordSnapshot({
          accountId: shared.id,
          asOf: "2026-10-02",
          positions: [],
          cash: [{ currency: "SGD", amount: "0" }],
        }),
      () =>
        bob.spending.create({
          accountId: shared.id,
          postedDate: "2026-10-01",
          description: "Forbidden",
          amount: "-1",
          currency: null,
          merchant: null,
          categoryId: null,
          notes: null,
          isTransfer: false,
        }),
      () =>
        bob.spending.update({
          id: entry.id,
          accountId: shared.id,
          postedDate: "2026-10-03",
          description: "Forbidden",
          merchant: null,
          amount: "-0.1",
          currency: "SGD",
          categoryId: null,
          isTransfer: false,
          notes: null,
        }),
      () => bob.spending.remove({ id: entry.id }),
      () => bob.spending.bulkRemove({ ids: [entry.id] }),
      () =>
        bob.spending.bulkUpdate({
          ids: [entry.id],
          changes: { notes: "Forbidden" },
        }),
      () => bob.reconciliation.list({ accountId: shared.id }),
    ])
      await expect(operation()).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await alice.accounts.get(shared)).holdings?.cash[0]?.amount).toBe(
      "100.1234",
    );
  });

  test("unsharing and removal revoke access even for a previously resolved scope", async () => {
    const { workspaceId, shared } = await workspaceFixture();
    const scope = await resolveWorkspaceScope(
      db,
      resolveAccessScope("bob"),
      workspaceId,
    );
    expect(
      (await latestHoldings(db as unknown as Database, scope, [shared.id]))
        .size,
    ).toBe(1);
    await alice.workspaces.unshareAccount({
      workspaceId,
      accountId: shared.id,
    });
    expect(await bob.accounts.list({ workspaceId })).toEqual([]);
    expect(
      (await latestHoldings(db as unknown as Database, scope, [shared.id]))
        .size,
    ).toBe(0);
    await alice.workspaces.shareAccount({ workspaceId, accountId: shared.id });
    await alice.workspaces.removeMember({ workspaceId, userId: "bob" });
    await expect(bob.accounts.list({ workspaceId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(
      (await latestHoldings(db as unknown as Database, scope, [shared.id]))
        .size,
    ).toBe(0);
    expect((await alice.accounts.get(shared)).name).toBe("Shared bank");
  });

  test("duplicates and sharing with multiple audiences never double-count; transfers are excluded", async () => {
    const { workspaceId, shared } = await workspaceFixture();
    await alice.workspaces.shareAccount({ workspaceId, accountId: shared.id });
    const other = await alice.workspaces.create({
      ...workspaceDefaults,
      name: "Second audience",
    });
    await alice.workspaces.shareAccount({
      workspaceId: other.id,
      accountId: shared.id,
    });
    expect(await db.$count(schema.workspaceAccountShare)).toBe(2);
    expect((await alice.portfolio.netWorth({ workspaceId })).total).toBe(
      "100.1234",
    );
    await alice.spending.create({
      accountId: shared.id,
      postedDate: "2026-10-02",
      amount: "-999",
      currency: "SGD",
      description: "Transfer",
      merchant: null,
      notes: null,
      categoryId: null,
      isTransfer: true,
    });
    const summary = await bob.spending.summary({
      workspaceId,
      month: "2026-10",
    });
    expect(summary).toHaveLength(1);
    expect(summary[0]!.count).toBe(1);
    expect(summary[0]!.spent).not.toBe("999");
  });

  test("uses workspace currency and reports missing rates, unpriced holdings and archived accounts", async () => {
    const { workspaceId, shared } = await workspaceFixture();
    await alice.workspaces.update({
      ...workspaceDefaults,
      workspaceId,
      displayCurrency: "USD",
    });
    let worth = await bob.portfolio.netWorth({ workspaceId });
    expect(worth.currency).toBe("USD");
    expect(worth.unconverted).toEqual([
      { currency: "SGD", amount: "100.1234" },
    ]);
    await db.insert(schema.fxRate).values({
      base: "SGD",
      quote: "USD",
      date: "2026-10-01",
      rate: "0.75",
      source: "test",
    });
    worth = await bob.portfolio.netWorth({ workspaceId });
    expect(worth.total).toBe("75.0926");
    const investment = await alice.accounts.create(broker);
    await alice.workspaces.shareAccount({
      workspaceId,
      accountId: investment.id,
    });
    await alice.portfolio.recordSnapshot({
      accountId: investment.id,
      asOf: "2026-10-01",
      cash: [],
      positions: [
        {
          symbol: "UNPRICED",
          exchange: "",
          name: "",
          assetClass: "stock",
          currency: "USD",
          quantity: "1",
          averageCost: null,
          price: null,
        },
      ],
    });
    expect((await bob.portfolio.netWorth({ workspaceId })).unpriced).toBe(1);
    await alice.accounts.remove(shared);
    expect(
      (await bob.portfolio.netWorth({ workspaceId })).accounts.map((a) => a.id),
    ).toEqual([investment.id]);
    expect(
      (await bob.accounts.list({ workspaceId })).find((a) => a.id === shared.id)
        ?.archivedAt,
    ).toBeInstanceOf(Date);
  });
});

describe("workspace management and invitations", () => {
  test("requires authentication and required two-factor enrollment", async () => {
    const signedOut = { ...contextFor("alice"), session: null };
    await expect(
      workspacesRouter.createCaller(signedOut).list(),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    const unenrolled = contextFor("alice");
    unenrolled.session.user.twoFactorEnabled = false;
    await expect(
      workspacesRouter.createCaller(unenrolled).create(workspaceDefaults),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  test("only owners manage membership; members share only their own accounts; viewers only read", async () => {
    const { workspaceId, shared, privateAccount } = await workspaceFixture();
    await addWorkspaceMember(workspaceId, "charlie", "viewer");
    const charlieOwn = await charlie.accounts.create(bank);
    await expect(
      charlie.workspaces.shareAccount({
        workspaceId,
        accountId: charlieOwn.id,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    for (const operation of [
      () => bob.workspaces.update({ ...workspaceDefaults, workspaceId }),
      () =>
        bob.workspaces.invite({
          workspaceId,
          email: "other@example.com",
          role: "member",
        }),
      () => bob.workspaces.removeMember({ workspaceId, userId: "charlie" }),
      () =>
        bob.workspaces.setMemberRole({
          workspaceId,
          userId: "charlie",
          role: "member",
        }),
      () => bob.workspaces.transferOwnership({ workspaceId, userId: "bob" }),
      () => bob.workspaces.remove({ workspaceId }),
    ])
      await expect(operation()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      bob.workspaces.shareAccount({
        workspaceId,
        accountId: privateAccount.id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      bob.workspaces.unshareAccount({ workspaceId, accountId: shared.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const bobOwn = await bob.accounts.create(bank);
    await bob.workspaces.shareAccount({ workspaceId, accountId: bobOwn.id });
    expect(
      (await charlie.accounts.list({ workspaceId })).map((a) => a.id),
    ).toContain(bobOwn.id);
    // Owner can revoke a member's grant without obtaining write access to their records.
    await alice.workspaces.unshareAccount({
      workspaceId,
      accountId: bobOwn.id,
    });
    await expect(
      alice.accounts.update({ ...bank, id: bobOwn.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await bob.accounts.get(bobOwn)).id).toBe(bobOwn.id);
  });

  test("departure and viewer demotion remove the member's shares across all financial queries", async () => {
    const { workspaceId } = await workspaceFixture();
    const own = await bob.accounts.create(bank);
    await bob.workspaces.shareAccount({ workspaceId, accountId: own.id });
    await alice.workspaces.setMemberRole({
      workspaceId,
      userId: "bob",
      role: "viewer",
    });
    expect(
      (await alice.accounts.list({ workspaceId })).map((a) => a.id),
    ).not.toContain(own.id);
    expect((await bob.workspaces.get({ workspaceId })).role).toBe("viewer");
    await alice.workspaces.setMemberRole({
      workspaceId,
      userId: "bob",
      role: "member",
    });
    await bob.workspaces.shareAccount({ workspaceId, accountId: own.id });
    await bob.workspaces.removeMember({ workspaceId, userId: "bob" });
    expect(await bob.workspaces.list()).toEqual([]);
    expect(
      (await alice.workspaces.get({ workspaceId })).shares.some(
        (s) => s.accountId === own.id,
      ),
    ).toBe(false);
    expect((await bob.accounts.get(own)).id).toBe(own.id);
  });

  test("owners must transfer before leaving; transfers revoke pending invites; deletion retains finances", async () => {
    const { workspaceId, shared } = await workspaceFixture();
    await expect(
      alice.workspaces.removeMember({ workspaceId, userId: "alice" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      alice.workspaces.setMemberRole({
        workspaceId,
        userId: "alice",
        role: "viewer",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const invite = await alice.workspaces.invite({
      workspaceId,
      email: "charlie@example.com",
      role: "viewer",
    });
    await alice.workspaces.transferOwnership({ workspaceId, userId: "bob" });
    expect((await bob.workspaces.get({ workspaceId })).role).toBe("owner");
    expect((await alice.workspaces.get({ workspaceId })).role).toBe("member");
    await expect(
      charlie.workspaces.acceptInvitation({
        token: workspaceToken(invite.url),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      alice.workspaces.remove({ workspaceId }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await bob.workspaces.remove({ workspaceId });
    expect(await alice.workspaces.list()).toEqual([]);
    expect(await db.$count(schema.workspaceMember)).toBe(0);
    expect(await db.$count(schema.workspaceAccountShare)).toBe(0);
    expect((await alice.accounts.get(shared)).holdings?.cash[0]?.amount).toBe(
      "100.1234",
    );
  });

  test("invites are email-bound, hashed, single-use, replaceable, revocable and expiring", async () => {
    const { id: workspaceId } =
      await alice.workspaces.create(workspaceDefaults);
    const first = await alice.workspaces.invite({
      workspaceId,
      email: "BOB@example.com",
      role: "viewer",
    });
    const token = workspaceToken(first.url);
    const [stored] = await db.select().from(schema.workspaceInvitation);
    expect(stored!.email).toBe("bob@example.com");
    expect(stored!.tokenHash).not.toBe(token);
    expect(stored!.tokenHash).toHaveLength(64);
    const invite = await findPendingWorkspaceInvitation(db, token);
    expect(invite).toMatchObject({
      workspaceName: "Our family",
      role: "viewer",
    });
    await expect(
      charlie.workspaces.acceptInvitation({ token }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await db.$count(schema.workspaceMember)).toBe(1);
    const second = await alice.workspaces.invite({
      workspaceId,
      email: "bob@example.com",
      role: "member",
    });
    await expect(
      bob.workspaces.acceptInvitation({ token }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await bob.workspaces.acceptInvitation({
      token: workspaceToken(second.url),
    });
    await expect(
      bob.workspaces.acceptInvitation({ token: workspaceToken(second.url) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      alice.workspaces.invite({
        workspaceId,
        email: "bob@example.com",
        role: "viewer",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const third = await alice.workspaces.invite({
      workspaceId,
      email: "charlie@example.com",
      role: "viewer",
    });
    const pending = (await alice.workspaces.get({ workspaceId }))
      .invitations[0]!;
    await alice.workspaces.revokeInvitation({
      workspaceId,
      invitationId: pending.id,
    });
    await expect(
      charlie.workspaces.acceptInvitation({ token: workspaceToken(third.url) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const fourth = await alice.workspaces.invite({
      workspaceId,
      email: "charlie@example.com",
      role: "viewer",
    });
    const fresh = (await alice.workspaces.get({ workspaceId })).invitations[0]!;
    await db
      .update(schema.workspaceInvitation)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.workspaceInvitation.id, fresh.id));
    expect(
      await findPendingWorkspaceInvitation(
        db as unknown as Database,
        workspaceToken(fourth.url),
      ),
    ).toBeNull();
    expect(
      await findPendingWorkspaceInvitation(
        db as unknown as Database,
        "invalid-token",
      ),
    ).toBeNull();
    await expect(
      charlie.workspaces.acceptInvitation({
        token: workspaceToken(fourth.url),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const audit = await db.select().from(schema.auditLog);
    expect(JSON.stringify(audit)).not.toContain(token);
    expect(audit.some((a) => a.action === "workspace.invitation.accept")).toBe(
      true,
    );
  });

  test("registration acceptance creates membership once and never grants an application role", async () => {
    const { id: workspaceId } = await alice.workspaces.create({
      ...workspaceDefaults,
      kind: "fund",
    });
    const invitation = await alice.workspaces.invite({
      workspaceId,
      email: "new-user@example.com",
      role: "viewer",
    });
    await db.insert(schema.user).values({
      id: "new-user",
      name: "New viewer",
      email: "new-user@example.com",
      role: "user",
    });
    const token = workspaceToken(invitation.url);
    await acceptWorkspaceInvitation(db as unknown as Database, token, {
      id: "new-user",
      email: "new-user@example.com",
    });
    const [newUser] = await db
      .select()
      .from(schema.user)
      .where(eq(schema.user.id, "new-user"));
    expect(newUser!.role).toBe("user");
    expect(
      (await callers("new-user").workspaces.get({ workspaceId })).role,
    ).toBe("viewer");
    await expect(
      acceptWorkspaceInvitation(db as unknown as Database, token, {
        id: "new-user",
        email: "new-user@example.com",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await db.delete(schema.user).where(eq(schema.user.id, "new-user"));
  });

  test("rejects invalid names, currencies, IDs and cross-workspace invitation revocation", async () => {
    await expect(
      alice.workspaces.create({ ...workspaceDefaults, name: " " }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      alice.workspaces.create({ ...workspaceDefaults, displayCurrency: "XYZ" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      alice.accounts.list({ workspaceId: "not-an-id" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const { id: workspaceId } =
      await alice.workspaces.create(workspaceDefaults);
    const other = await alice.workspaces.create({
      ...workspaceDefaults,
      name: "Other",
    });
    await alice.workspaces.invite({
      workspaceId,
      email: "bob@example.com",
      role: "viewer",
    });
    const invitationId = (await alice.workspaces.get({ workspaceId }))
      .invitations[0]!.id;
    await expect(
      alice.workspaces.revokeInvitation({
        workspaceId: other.id,
        invitationId,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      alice.workspaces.transferOwnership({ workspaceId, userId: "charlie" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

test("concurrent invitation acceptance succeeds once and does not duplicate membership", async () => {
  const { id: workspaceId } = await alice.workspaces.create(workspaceDefaults);
  const invitation = await alice.workspaces.invite({
    workspaceId,
    email: "bob@example.com",
    role: "viewer",
  });
  const token = workspaceToken(invitation.url);
  const outcomes = await Promise.allSettled([
    bob.workspaces.acceptInvitation({ token }),
    bob.workspaces.acceptInvitation({ token }),
  ]);
  expect(outcomes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(outcomes.filter((r) => r.status === "rejected")).toHaveLength(1);
  expect(
    (await alice.workspaces.get({ workspaceId })).members.filter(
      (m) => m.userId === "bob",
    ),
  ).toHaveLength(1);
});
