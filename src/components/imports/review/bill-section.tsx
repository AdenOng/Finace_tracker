"use client";

import Decimal from "decimal.js";
import { useState } from "react";

import { Checkbox, Field, Input, Select } from "~/components/ui/field";
import { Section } from "~/components/ui/panel";
import { useT } from "~/i18n/client";
import { todayIso } from "~/lib/dates";
import { moneyPattern } from "~/lib/money";
import { api, type RouterInputs } from "~/trpc/react";

import type { Job } from "./types";

type Bill = NonNullable<RouterInputs["imports"]["commit"]["bill"]>;

/**
 * The bill a card statement carries, prefilled from what was read and edited before saving. Bills
 * are in the card's currency, so an amount in another one is left for the person to fill in.
 * `bill` is null while something is missing; `offered` says whether there is a bill to record.
 */
export function useStatementBill(job: Job, closingBalance: string | null) {
  const summary = job.summary;
  const applies =
    job.status === "needs_review" &&
    job.accountType === "credit_card" &&
    !!job.accountId &&
    !job.accountArchivedAt &&
    (!!summary?.paymentDueDate || closingBalance !== null);
  const setup = api.planning.billSetup.useQuery(
    { cardAccountId: job.accountId ?? "" },
    { enabled: applies },
  );
  const [edits, setEdits] = useState<Partial<Bill> & { record?: boolean }>({});
  const printedIn = summary?.currency?.toUpperCase();
  const otherCurrency =
    printedIn && setup.data && printedIn !== setup.data.currency
      ? printedIn
      : null;
  const owed =
    closingBalance === null || otherCurrency
      ? null
      : new Decimal(closingBalance).negated();
  const values: Bill = {
    statementDate: edits.statementDate ?? summary?.periodEnd ?? "",
    dueDate: edits.dueDate ?? summary?.paymentDueDate ?? "",
    amountDue:
      edits.amountDue ??
      (owed ? Decimal.max(owed, 0).toDecimalPlaces(2).toFixed(2) : ""),
    bankAccountId: edits.bankAccountId ?? setup.data?.bankAccountId ?? "",
  };
  const billed =
    setup.data?.billedDates.includes(values.statementDate) ?? false;
  const offered = applies && !!setup.data && setup.data.banks.length > 0;
  const complete =
    !!values.statementDate &&
    values.statementDate <= todayIso() &&
    values.dueDate > values.statementDate &&
    moneyPattern.test(values.amountDue) &&
    !values.amountDue.startsWith("-") &&
    !!values.bankAccountId;
  // Recorded without being asked only when the statement and the card's bank settle every field.
  const record =
    offered &&
    !billed &&
    (edits.record ??
      (!!summary?.paymentDueDate &&
        !!setup.data?.bankAccountId &&
        owed !== null));
  return {
    offered,
    billed,
    record,
    complete,
    values,
    /** The statement's currency, when the card is in another one. */
    otherCurrency,
    setup: setup.data,
    edit: (change: typeof edits) => setEdits((old) => ({ ...old, ...change })),
    /** What to send with the import; undefined when no bill is recorded. */
    input: record && complete ? values : undefined,
    /** Asked for, but not ready to save. */
    blocked: record && !complete,
  };
}

export function BillSection({
  bill,
  disabled,
}: {
  bill: ReturnType<typeof useStatementBill>;
  disabled: boolean;
}) {
  const t = useT();
  const copy = t.imports.bill;
  if (!bill.offered) return null;
  const { values, edit } = bill;
  return (
    <Section title={copy.title} description={copy.description}>
      {bill.billed ? (
        <p className="text-ink-2 text-sm">{copy.alreadyRecorded}</p>
      ) : (
        <>
          <Checkbox
            label={copy.record}
            checked={bill.record}
            disabled={disabled}
            onChange={(event) => edit({ record: event.target.checked })}
          />
          {bill.record ? (
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <Field
                label={t.planning.cardBills.statementClosingDate}
                htmlFor="import-bill-statement-date"
              >
                <Input
                  id="import-bill-statement-date"
                  type="date"
                  max={todayIso()}
                  value={values.statementDate}
                  disabled={disabled}
                  onChange={(e) => edit({ statementDate: e.target.value })}
                />
              </Field>
              <Field
                label={t.planning.cardBills.paymentDueDate}
                htmlFor="import-bill-due-date"
              >
                <Input
                  id="import-bill-due-date"
                  type="date"
                  value={values.dueDate}
                  disabled={disabled}
                  onChange={(e) => edit({ dueDate: e.target.value })}
                />
              </Field>
              <Field
                label={t.planning.cardBills.fullAmount(
                  bill.setup?.currency ?? "",
                )}
                htmlFor="import-bill-amount"
              >
                <Input
                  id="import-bill-amount"
                  inputMode="decimal"
                  placeholder="0.00"
                  value={values.amountDue}
                  disabled={disabled}
                  onChange={(e) => edit({ amountDue: e.target.value.trim() })}
                />
              </Field>
              <Field label={copy.paidFrom} htmlFor="import-bill-bank">
                <Select
                  id="import-bill-bank"
                  value={values.bankAccountId}
                  disabled={disabled}
                  onChange={(e) => edit({ bankAccountId: e.target.value })}
                >
                  <option value="">{copy.chooseBank}</option>
                  {bill.setup?.banks.map((bank) => (
                    <option key={bank.id} value={bank.id}>
                      {bank.name}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          ) : null}
          {bill.record && bill.otherCurrency && bill.setup ? (
            <p className="text-ink-2 mt-3 text-[13px]">
              {copy.otherCurrency(bill.otherCurrency, bill.setup.currency)}
            </p>
          ) : null}
          {bill.blocked ? (
            <p className="text-warn mt-3 text-[13px]">{copy.incomplete}</p>
          ) : null}
        </>
      )}
    </Section>
  );
}
