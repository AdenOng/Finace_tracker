import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { after } from "next/server";
import { z } from "zod";

import { holdsSecurities } from "~/lib/accounts";
import {
  createTRPCRouter,
  expensiveProcedure,
  protectedProcedure,
} from "~/server/api/trpc";
import { brokerConnection, financialAccount } from "~/server/db/schema";
import { writableBy } from "~/server/lib/access";
import { encryptSecret } from "~/server/lib/secrets";
import { requireWritableAccount } from "~/server/modules/accounts/ownership";
import { claimSync, runSync } from "~/server/modules/brokers/sync";

const connectionInput = z.object({
  accountId: z.uuid(),
  queryId: z
    .string()
    .trim()
    .regex(/^\d{1,20}$/, "The Query ID is the number shown next to the query"),
  /** Left out when only the other settings change; the saved one is never sent back. */
  token: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{10,200}$/, "Paste the whole token, without spaces")
    .optional(),
  autoSync: z.boolean(),
  autoSave: z.boolean(),
});

/** Read-only links to brokers. Tokens go in and never come out. */
export const brokersRouter = createTRPCRouter({
  list: protectedProcedure.query(({ ctx }) =>
    ctx.db
      .select({
        id: brokerConnection.id,
        accountId: brokerConnection.accountId,
        accountName: financialAccount.name,
        archivedAt: financialAccount.archivedAt,
        queryId: brokerConnection.queryId,
        autoSync: brokerConnection.autoSync,
        autoSave: brokerConnection.autoSave,
        syncStartedAt: brokerConnection.syncStartedAt,
        lastSyncedAt: brokerConnection.lastSyncedAt,
        lastError: brokerConnection.lastError,
        needsAttention: brokerConnection.needsAttention,
      })
      .from(brokerConnection)
      .innerJoin(
        financialAccount,
        eq(financialAccount.id, brokerConnection.accountId),
      )
      .where(writableBy(ctx.scope, brokerConnection.ownerId))
      .orderBy(financialAccount.name),
  ),

  /** Connects an account, or changes its connection. */
  save: protectedProcedure
    .input(connectionInput)
    .mutation(async ({ ctx, input }) => {
      const account = await requireWritableAccount(
        ctx.db,
        ctx.scope,
        input.accountId,
      );
      if (!holdsSecurities(account.type))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Choose an investment account",
        });
      const { accountId, token, ...settings } = input;
      const values = {
        ...settings,
        ...(token ? { tokenEncrypted: encryptSecret(token) } : {}),
        // Whatever was wrong may be fixed now; the next sync finds out.
        lastError: null,
        needsAttention: false,
      };
      const [updated] = await ctx.db
        .update(brokerConnection)
        .set(values)
        .where(
          and(
            eq(brokerConnection.accountId, accountId),
            writableBy(ctx.scope, brokerConnection.ownerId),
          ),
        )
        .returning({ id: brokerConnection.id });
      if (updated) return updated;
      if (!token)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Paste the Flex Web Service token",
        });
      const [created] = await ctx.db
        .insert(brokerConnection)
        .values({
          ...values,
          tokenEncrypted: encryptSecret(token),
          accountId,
          ownerId: ctx.scope.userId,
        })
        .returning({ id: brokerConnection.id });
      return created!;
    }),

  /** Starts a sync and returns at once; `list` shows how it went. */
  sync: expensiveProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      if (!(await claimSync(ctx.db, ctx.scope, input.id)))
        throw new TRPCError({
          code: "CONFLICT",
          message: "This connection is already syncing",
        });
      after(() => runSync(ctx.db, ctx.scope, input.id));
    }),

  /** Forgets the token and settings. Imports made from it stay. */
  remove: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const [row] = await ctx.db
        .delete(brokerConnection)
        .where(
          and(
            eq(brokerConnection.id, input.id),
            writableBy(ctx.scope, brokerConnection.ownerId),
          ),
        )
        .returning({ id: brokerConnection.id });
      if (!row)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Connection not found",
        });
    }),
});
