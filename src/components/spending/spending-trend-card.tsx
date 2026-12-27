"use client";

import Decimal from "decimal.js";
import { useState } from "react";

import { ColumnChart } from "~/components/finance/column-chart";
import { Select } from "~/components/ui/field";
import { Notice, Section } from "~/components/ui/panel";
import { Table, Td, Th, Tr } from "~/components/ui/table";
import { FilterTabs } from "~/components/ui/tabs";
import { categoryLabel, useLocale, useT } from "~/i18n/client";
import { intlLocale } from "~/i18n/config";
import { cn } from "~/lib/cn";
import { currentMonth } from "~/lib/dates";
import { formatDate, formatMoney, formatMonth } from "~/lib/format";
import { api, type RouterOutputs } from "~/trpc/react";

type Category = RouterOutputs["catalog"]["categories"][number];

const NONE = "none";

/** Money out per month up to the chosen month, for everything or one category. */
export function SpendingTrendCard({
  month,
  categories,
  onMonthChange,
}: {
  month: string;
  categories: Category[];
  onMonthChange: (month: string) => void;
}) {
  const t = useT();
  const copy = t.spending.trend;
  const locale = useLocale();
  const [months, setMonths] = useState<"6" | "12">("6");
  const [category, setCategory] = useState("");
  const trend = api.spending.trend.useQuery(
    { month, months: Number(months) },
    { placeholderData: (previous) => previous },
  );
  const data = trend.data;
  const currency = data?.currency ?? "SGD";

  const rows = (data?.months ?? []).map((row) => ({
    month: row.month,
    spent: category
      ? (row.categories.find((c) => (c.categoryId ?? NONE) === category)
          ?.spent ?? "0")
      : row.spent,
    received: row.received,
  }));
  // Months before the first entry, and the month still in progress, would pull the average down.
  const recorded = rows.findIndex(
    (r) => !new Decimal(r.spent).isZero() || !new Decimal(r.received).isZero(),
  );
  const complete = rows
    .slice(Math.max(0, recorded))
    .filter((r) => r.month < currentMonth());
  const average =
    recorded >= 0 && complete.length >= 2
      ? Decimal.sum(...complete.map((r) => r.spent)).div(complete.length)
      : null;
  const hasSpending = rows.some((r) => new Decimal(r.spent).gt(0));
  const present = new Set(
    (data?.months ?? []).flatMap((m) =>
      m.categories
        .filter((c) => new Decimal(c.spent).gt(0))
        .map((c) => c.categoryId ?? NONE),
    ),
  );
  const options = categories.filter(
    (c) => present.has(c.id) || c.id === category,
  );
  const money = (value: Decimal.Value) => formatMoney(value, currency);
  const shortMonth = new Intl.DateTimeFormat(intlLocale[locale], {
    month: "short",
    timeZone: "UTC",
  });

  return (
    <Section
      title={copy.title}
      description={copy.description}
      amounts="spending-trend"
    >
      <div className="mb-5 flex flex-wrap items-center gap-2">
        <FilterTabs
          label={copy.period}
          value={months}
          onChange={setMonths}
          options={[
            { value: "6", label: copy.lastMonths(6) },
            { value: "12", label: copy.lastMonths(12) },
          ]}
        />
        <Select
          aria-label={copy.category}
          className="w-auto max-w-full min-w-40 flex-1 sm:flex-none"
          value={category}
          onChange={(event) => setCategory(event.target.value)}
        >
          <option value="">{copy.allSpending}</option>
          {options.map((c) => (
            <option key={c.id} value={c.id}>
              {categoryLabel(t, c.name)}
            </option>
          ))}
          {present.has(NONE) || category === NONE ? (
            <option value={NONE}>
              {t.spending.spendingView.uncategorised}
            </option>
          ) : null}
        </Select>
      </div>
      {trend.error ? (
        <Notice tone="error">{trend.error.message}</Notice>
      ) : !data ? (
        <div
          role="status"
          aria-label={t.common.status.loading}
          className="bg-wash h-44 animate-pulse rounded-lg"
        />
      ) : !hasSpending ? (
        <p className="text-ink-2 py-6 text-sm">{copy.empty}</p>
      ) : (
        <div
          className={cn(
            "transition-opacity",
            trend.isPlaceholderData && "opacity-60",
          )}
        >
          <ColumnChart
            label={copy.chartLabel(
              formatMonth(rows[0]!.month, locale),
              formatMonth(rows.at(-1)!.month, locale),
            )}
            selectedKey={month}
            onSelect={onMonthChange}
            reference={
              average
                ? {
                    label: copy.average,
                    value: average.toNumber(),
                    text: money(average),
                  }
                : null
            }
            columns={rows.map((row) => ({
              key: row.month,
              short: shortMonth.format(new Date(`${row.month}-01T00:00:00Z`)),
              label: formatMonth(row.month, locale),
              value: Number(row.spent),
              text: money(row.spent),
              details: category
                ? undefined
                : [
                    {
                      label: t.spending.spendingView.moneyIn,
                      text: money(row.received),
                    },
                    {
                      label: copy.net,
                      text: money(new Decimal(row.received).minus(row.spent)),
                    },
                  ],
            }))}
          >
            <details className="mt-4 text-sm">
              <summary className="text-ink-2 w-fit cursor-pointer text-[13px] font-medium underline underline-offset-4">
                {copy.showTable}
              </summary>
              <Table className="mt-3">
                <thead>
                  <tr>
                    <Th>{copy.month}</Th>
                    <Th className="text-right">
                      {t.spending.spendingView.moneyOut}
                    </Th>
                    {category ? null : (
                      <Th className="text-right">
                        {t.spending.spendingView.moneyIn}
                      </Th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {[...rows].reverse().map((row) => (
                    <Tr key={row.month}>
                      <Td>{formatMonth(row.month, locale)}</Td>
                      <Td className="figures text-right">
                        <span className="sensitive">{money(row.spent)}</span>
                      </Td>
                      {category ? null : (
                        <Td className="figures text-right">
                          <span className="sensitive">
                            {money(row.received)}
                          </span>
                        </Td>
                      )}
                    </Tr>
                  ))}
                </tbody>
              </Table>
            </details>
          </ColumnChart>
        </div>
      )}
      {data?.unconverted.length ? (
        <Notice tone="warn" className="mt-4">
          {copy.unconverted(data.unconverted.join(", "))}
        </Notice>
      ) : data?.fxAsOf ? (
        <p className="text-ink-3 mt-4 text-[12px]">
          {copy.fxNote(currency, formatDate(data.fxAsOf, locale))}
        </p>
      ) : null}
    </Section>
  );
}
