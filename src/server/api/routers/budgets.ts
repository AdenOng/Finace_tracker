import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";

import { currencyInput, moneyInput, monthInput } from "~/server/api/inputs";
import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import { category, categoryBudget } from "~/server/db/schema";
import { writableBy } from "~/server/lib/access";
import { ratesInto } from "~/server/modules/portfolio/holdings";
import { convertAmounts } from "~/server/modules/portfolio/valuation";
import { checkCategory } from "~/server/modules/spending/guards";
import {
  displayCurrency,
  monthSummary,
} from "~/server/modules/spending/summary";

/** Personal monthly budgets. The same amount applies to every month. */
export const budgetsRouter = createTRPCRouter({
  /**
   * Each budget with what was spent against it in `month`. A category's budget covers its
   * subcategories, and "spent" is money out as shown in the monthly overview: refunds are money in.
   */
  list: protectedProcedure
    .input(z.object({ month: monthInput }))
    .query(async ({ ctx, input }) => {
      const budgets = await ctx.db
        .select({
          id: categoryBudget.id,
          categoryId: categoryBudget.categoryId,
          categoryName: category.name,
          categoryColor: category.color,
          amount: categoryBudget.amount,
          currency: categoryBudget.currency,
        })
        .from(categoryBudget)
        .leftJoin(category, eq(category.id, categoryBudget.categoryId))
        .where(writableBy(ctx.scope, categoryBudget.ownerId))
        .orderBy(asc(category.sortOrder), asc(category.name));
      if (budgets.length === 0) return { fxAsOf: null, budgets: [] };

      const [rows, categories] = await Promise.all([
        monthSummary(ctx.db, ctx.scope, input.month),
        ctx.db
          .select({ id: category.id, parentId: category.parentId })
          .from(category),
      ]);
      const parentOf = new Map(categories.map((c) => [c.id, c.parentId]));
      const conversions = new Map<
        string,
        Awaited<ReturnType<typeof ratesInto>>
      >();
      for (const target of new Set(budgets.map((b) => b.currency)))
        conversions.set(
          target,
          await ratesInto(
            ctx.db,
            target,
            rows.map((r) => r.currency),
          ),
        );

      return {
        fxAsOf:
          [...conversions.values()]
            .flatMap((c) => (c.asOf ? [c.asOf] : []))
            .sort()
            .at(0) ?? null,
        budgets: budgets
          // The overall budget leads; the rest keep the category order.
          .sort((a, b) => Number(!!a.categoryId) - Number(!!b.categoryId))
          .map((budget) => {
            const counted = rows.filter(
              (r) =>
                budget.categoryId === null ||
                r.categoryId === budget.categoryId ||
                (r.categoryId !== null &&
                  parentOf.get(r.categoryId) === budget.categoryId),
            );
            const { total, unconverted } = convertAmounts(
              counted.map((r) => ({ amount: r.spent, currency: r.currency })),
              budget.currency,
              conversions.get(budget.currency)!.rates,
            );
            const spent = total ?? "0";
            return {
              ...budget,
              spent,
              remaining: new Decimal(budget.amount).minus(spent).toFixed(4),
              unconverted: unconverted.map((a) => a.currency),
            };
          }),
      };
    }),

  /** Creates the budget for a category, or changes its amount. */
  set: protectedProcedure
    .input(
      z.object({
        categoryId: z.uuid().nullable(),
        amount: moneyInput.refine((v) => new Decimal(v).gt(0), {
          message: "Enter an amount above zero",
        }),
        /** Defaults to the display currency. */
        currency: currencyInput.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await checkCategory(ctx.db, input.categoryId);
      const values = {
        amount: input.amount,
        currency: input.currency ?? (await displayCurrency(ctx.db, ctx.scope)),
      };
      const [row] = await ctx.db
        .insert(categoryBudget)
        .values({
          ...values,
          categoryId: input.categoryId,
          ownerId: ctx.scope.userId,
        })
        .onConflictDoUpdate({
          target: [categoryBudget.ownerId, categoryBudget.categoryId],
          set: { ...values, updatedAt: new Date() },
        })
        .returning({ id: categoryBudget.id });
      return row!;
    }),

  remove: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const [row] = await ctx.db
        .delete(categoryBudget)
        .where(
          and(
            eq(categoryBudget.id, input.id),
            writableBy(ctx.scope, categoryBudget.ownerId),
          ),
        )
        .returning({ id: categoryBudget.id });
      if (!row)
        throw new TRPCError({ code: "NOT_FOUND", message: "Budget not found" });
      return row;
    }),
});
