import { z } from "zod";

import { isoDateInput, pgTimestampText } from "~/server/api/inputs";
import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import {
  activityKinds,
  type ActivityKind,
  investmentActivity,
  investmentReturns,
} from "~/server/modules/portfolio/activity";

/** Trades, dividends and what they add up to. Always your own accounts, never a workspace's. */
export const investmentsRouter = createTRPCRouter({
  activity: protectedProcedure
    .input(
      z.object({
        accountId: z.uuid().optional(),
        kind: z
          .enum(Object.keys(activityKinds) as [ActivityKind, ...ActivityKind[]])
          .optional(),
        search: z.string().trim().max(100).default(""),
        cursor: z
          .object({
            tradeDate: isoDateInput,
            createdAt: pgTimestampText,
            id: z.uuid(),
          })
          .nullish(),
        limit: z.number().int().min(1).max(100).default(50),
      }),
    )
    .query(({ ctx, input }) => investmentActivity(ctx.db, ctx.scope, input)),

  returns: protectedProcedure
    .input(z.object({ accountId: z.uuid().optional() }).optional())
    .query(({ ctx, input }) =>
      investmentReturns(ctx.db, ctx.scope, input?.accountId),
    ),
});
