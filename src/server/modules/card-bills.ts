import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { todayIso } from "~/lib/dates";
import { isoDateInput, moneyInput } from "~/server/api/inputs";
import { cardPaymentAccount, cardStatement } from "~/server/db/schema";
import { type AccessScope, writableBy } from "~/server/lib/access";
import { requireWritableAccount } from "~/server/modules/accounts/ownership";
import {
  type FinanceDatabase,
  lockAccounts,
} from "~/server/modules/spending/guards";

const billFields = z.object({
  statementDate: isoDateInput,
  dueDate: isoDateInput,
  amountDue: moneyInput.refine(
    (v) => new Decimal(v).gte(0),
    "Amount due cannot be negative",
  ),
});
type BillFields = z.infer<typeof billFields>;

/** A statement bill plus whatever identifies its accounts, with the dates checked. */
export function billInput<T extends z.ZodRawShape>(accounts: T) {
  return billFields
    .extend(accounts)
    .refine(
      (v) => (v as BillFields).statementDate <= todayIso(),
      "Statement closing date cannot be in the future",
    )
    .refine(
      (v) => (v as BillFields).dueDate > (v as BillFields).statementDate,
      "Due date must follow the statement closing date",
    );
}

/** Locks both accounts and checks that the bank can pay the card. */
export async function requireCardBank(
  db: FinanceDatabase,
  scope: AccessScope,
  cardId: string,
  bankId: string,
) {
  await lockAccounts(db, scope, [cardId, bankId]);
  const card = await requireWritableAccount(db, scope, cardId);
  const bank = await requireWritableAccount(db, scope, bankId);
  if (
    card.type !== "credit_card" ||
    !["checking", "savings"].includes(bank.type) ||
    card.currency !== bank.currency
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Choose a credit card and a bank account in the same currency",
    });
  return card;
}

/** Which bank account pays the card from now on; bills already recorded keep theirs. */
export async function savePaymentBank(
  db: FinanceDatabase,
  scope: AccessScope,
  cardAccountId: string,
  bankAccountId: string,
) {
  await db
    .insert(cardPaymentAccount)
    .values({ cardAccountId, bankAccountId, ownerId: scope.userId })
    .onConflictDoUpdate({
      target: cardPaymentAccount.cardAccountId,
      set: { bankAccountId },
    });
}

export async function paymentBank(
  db: Pick<FinanceDatabase, "select">,
  scope: AccessScope,
  cardAccountId: string,
) {
  const [profile] = await db
    .select({ bankAccountId: cardPaymentAccount.bankAccountId })
    .from(cardPaymentAccount)
    .where(
      and(
        eq(cardPaymentAccount.cardAccountId, cardAccountId),
        writableBy(scope, cardPaymentAccount.ownerId),
      ),
    );
  return profile?.bankAccountId ?? null;
}

/**
 * Records a statement bill for a card already checked with `requireCardBank`. Returns null when
 * the card already has a bill for that closing date, which is left as it was.
 */
export async function recordCardBill(
  db: FinanceDatabase,
  scope: AccessScope,
  card: { id: string; currency: string },
  bankAccountId: string,
  { statementDate, dueDate, amountDue }: BillFields,
) {
  const [row] = await db
    .insert(cardStatement)
    .values({
      cardAccountId: card.id,
      bankAccountId,
      statementDate,
      dueDate,
      amountDue,
      ownerId: scope.userId,
      currency: card.currency,
    })
    .onConflictDoNothing()
    .returning({ id: cardStatement.id });
  return row ?? null;
}
