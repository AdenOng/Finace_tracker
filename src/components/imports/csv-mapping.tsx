"use client";

import Decimal from "decimal.js";
import { useMemo, useState } from "react";

import { Button } from "~/components/ui/button";
import { Drawer } from "~/components/ui/dialog";
import { Checkbox, Field, Input, Select } from "~/components/ui/field";
import { Notice } from "~/components/ui/panel";
import { Table, Td, Th, Tr } from "~/components/ui/table";
import { FilterTabs } from "~/components/ui/tabs";
import { useLocale, useT } from "~/i18n/client";
import { holdsSecurities, type AccountType } from "~/lib/accounts";
import { cn } from "~/lib/cn";
import {
  applyMapping,
  type CsvField,
  type CsvMapping,
  fieldsFor,
  guessMapping,
  mappingFor,
  MAX_CSV_ROWS,
  repeatableFields,
} from "~/lib/csv-import";
import { formatDate, formatMoney, formatQuantity } from "~/lib/format";

/** Shown on the raw side, and on the "how it will be read" side. */
const RAW_ROWS = 5;
const READ_ROWS = 8;

type Account = {
  id: string;
  name: string;
  type: AccountType;
  currency: string;
};

/**
 * Confirms what each column of a CSV means, showing how the rows will be read as the choices
 * change. The guess is usually right, so most files only need a look and one click.
 */
export function CsvMappingDrawer({
  file,
  rows,
  account,
  remembered,
  busy,
  error,
  onImport,
  onClose,
}: {
  file: File;
  rows: string[][];
  account: Account;
  remembered: CsvMapping | null;
  busy: boolean;
  error: string | null;
  onImport: (mapping: CsvMapping) => void;
  onClose: () => void;
}) {
  const t = useT();
  const copy = t.imports.csv;
  const locale = useLocale();
  const [mapping, setMapping] = useState(() =>
    mappingFor(rows, account, remembered),
  );
  const change = (patch: Partial<CsvMapping>) =>
    setMapping((previous) => ({ ...previous, ...patch }));

  const tooLong = rows.length - mapping.headerRow - 1 > MAX_CSV_ROWS;
  const { extraction, problems } = useMemo(
    () =>
      applyMapping(
        tooLong ? rows.slice(0, mapping.headerRow + 1) : rows,
        mapping,
        account.type,
      ),
    [rows, mapping, account.type, tooLong],
  );
  const header = mapping.headerRow >= 0 ? (rows[mapping.headerRow] ?? []) : [];
  const raw = rows
    .slice(mapping.headerRow + 1)
    .filter((row) => row.some(Boolean))
    .slice(0, RAW_ROWS);
  const count =
    extraction.transactions.length +
    extraction.investmentTransactions.length +
    extraction.positions.length;
  const uses = (field: CsvField) => mapping.columns.includes(field);
  const missing: CsvField[] = [];
  if (mapping.kind === "holdings") {
    if (!uses("symbol")) missing.push("symbol");
    if (!uses("quantity")) missing.push("quantity");
  } else {
    if (!uses("date") && !uses("postedDate")) missing.push("date");
    if (
      !uses("amount") &&
      !uses("debit") &&
      !uses("credit") &&
      !(uses("quantity") && uses("price"))
    )
      missing.push("amount");
  }
  // Dates such as 05/10/2026 read either way; others leave nothing to choose.
  const numericDates = mapping.columns.some(
    (field, i) =>
      ["date", "postedDate", "settleDate"].includes(field) &&
      raw.some((row) => /^\d{1,2}[-/.]\d{1,2}[-/.]\d/.test(row[i] ?? "")),
  );

  function setColumn(index: number, field: CsvField) {
    change({
      columns: mapping.columns.map((current, i) =>
        i === index
          ? field
          : // A field that may only be used once moves here.
            current === field && !repeatableFields.has(field)
            ? "ignore"
            : current,
      ),
    });
  }

  const dates = [extraction.periodStart, extraction.periodEnd];
  return (
    <Drawer
      open
      onClose={onClose}
      title={copy.title}
      description={copy.description(file.name, account.name)}
      className="max-w-4xl"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t.common.actions.cancel}
          </Button>
          <Button
            loading={busy}
            disabled={count === 0 || missing.length > 0}
            onClick={() => onImport(mapping)}
          >
            {copy.import(count)}
          </Button>
        </>
      }
    >
      <div className="space-y-6">
        {error ? <Notice tone="error">{error}</Notice> : null}
        {holdsSecurities(account.type) ? (
          <FilterTabs
            label={copy.contents}
            value={mapping.kind === "holdings" ? "holdings" : "trades"}
            onChange={(kind) => setMapping(guessMapping(rows, account, kind))}
            options={[
              { value: "trades", label: copy.trades },
              { value: "holdings", label: copy.holdings },
            ]}
          />
        ) : null}

        <section>
          <h3 className="text-[15px] font-semibold">{copy.columnsTitle}</h3>
          <p className="text-ink-2 mt-0.5 mb-3 text-[13px]">
            {copy.columnsHint}
          </p>
          <div className="border-line rounded-ctl overflow-x-auto border">
            <table className="w-full border-collapse text-[12px]">
              <thead>
                <tr>
                  {mapping.columns.map((field, i) => (
                    <th
                      key={i}
                      className="border-line min-w-40 border-b p-2 text-left align-bottom font-normal"
                    >
                      <span className="text-ink-3 mb-1 block max-w-44 truncate">
                        {header[i] ?? copy.column(i + 1)}
                      </span>
                      <Select
                        aria-label={copy.columnMeaning(
                          header[i] ?? copy.column(i + 1),
                        )}
                        value={field}
                        onChange={(event) =>
                          setColumn(i, event.target.value as CsvField)
                        }
                        className={cn(
                          "h-9 text-[13px]",
                          field === "ignore" && "text-ink-3",
                        )}
                      >
                        {fieldsFor[mapping.kind].map((option) => (
                          <option key={option} value={option}>
                            {option === "description" &&
                            mapping.kind === "holdings"
                              ? copy.fields.name
                              : copy.fields[option]}
                          </option>
                        ))}
                      </Select>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {raw.map((row, r) => (
                  <tr key={r}>
                    {mapping.columns.map((field, i) => (
                      <td
                        key={i}
                        className={cn(
                          "border-line max-w-44 truncate border-t px-2 py-1.5",
                          field === "ignore" ? "text-ink-3" : "text-ink",
                        )}
                      >
                        {row[i]}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="grid gap-4 sm:grid-cols-2">
          {numericDates ? (
            <Field label={copy.dateOrder} htmlFor="csv-dates">
              <Select
                id="csv-dates"
                value={mapping.dateOrder}
                onChange={(event) =>
                  change({
                    dateOrder: event.target.value as CsvMapping["dateOrder"],
                  })
                }
              >
                <option value="DMY">{copy.dayFirst}</option>
                <option value="MDY">{copy.monthFirst}</option>
                <option value="YMD">{copy.yearFirst}</option>
              </Select>
            </Field>
          ) : null}
          <Field
            label={copy.headerRow}
            htmlFor="csv-header"
            hint={copy.headerHint}
          >
            <Input
              id="csv-header"
              type="number"
              min={0}
              max={Math.min(rows.length, 200)}
              value={mapping.headerRow + 1}
              onChange={(event) => {
                const line = Math.min(
                  Math.max(0, Math.trunc(Number(event.target.value) || 0)),
                  Math.min(rows.length, 200),
                );
                change({
                  headerRow: line - 1,
                  header:
                    line === 0
                      ? []
                      : rows[line - 1]!.map((cell) => cell.slice(0, 200)),
                });
              }}
            />
          </Field>
          <div className="space-y-3 sm:col-span-2">
            {uses("amount") && mapping.kind === "transactions" ? (
              <Checkbox
                label={copy.invert}
                description={copy.invertHint}
                checked={mapping.invertAmounts}
                onChange={(event) =>
                  change({ invertAmounts: event.target.checked })
                }
              />
            ) : null}
            <Checkbox
              label={copy.decimalComma}
              description={copy.decimalCommaHint}
              checked={mapping.decimalComma}
              onChange={(event) =>
                change({ decimalComma: event.target.checked })
              }
            />
          </div>
        </section>

        <section>
          <h3 className="text-[15px] font-semibold">{copy.preview}</h3>
          {tooLong ? (
            <Notice tone="error" className="mt-3">
              {copy.tooManyRows(MAX_CSV_ROWS)}
            </Notice>
          ) : missing.length ? (
            <Notice tone="warn" className="mt-3">
              {copy.missing(
                missing.map((field) => copy.fields[field]).join(", "),
              )}
            </Notice>
          ) : (
            <>
              <p className="text-ink-2 mt-0.5 mb-3 text-[13px]" role="status">
                {copy.found(count)}
                {dates[0] && dates[1]
                  ? ` ${copy.period(formatDate(dates[0], locale), formatDate(dates[1], locale))}`
                  : ""}
                {problems.length ? ` ${copy.leftOut(problems.length)}` : ""}
              </p>
              {problems.length ? (
                <p className="text-warn mb-3 text-[12px]">
                  {problems
                    .slice(0, 5)
                    .map((p) => copy.problem(p.line, copy.reasons[p.reason]))
                    .join(" · ")}
                  {problems.length > 5 ? " …" : ""}
                </p>
              ) : null}
              <Preview extraction={extraction} />
              {mapping.kind === "holdings" ? (
                <p className="text-ink-3 mt-3 text-[12px]">{copy.noCash}</p>
              ) : null}
            </>
          )}
        </section>
      </div>
    </Drawer>
  );
}

function Preview({
  extraction,
}: {
  extraction: ReturnType<typeof applyMapping>["extraction"];
}) {
  const t = useT();
  const copy = t.imports.csv;
  const locale = useLocale();
  if (extraction.positions.length)
    return (
      <Table>
        <thead>
          <tr>
            <Th>{copy.fields.symbol}</Th>
            <Th>{copy.fields.name}</Th>
            <Th className="text-right">{copy.fields.quantity}</Th>
            <Th className="text-right">{copy.fields.averageCost}</Th>
            <Th className="text-right">{copy.fields.value}</Th>
          </tr>
        </thead>
        <tbody>
          {extraction.positions.slice(0, READ_ROWS).map((p, i) => (
            <Tr key={i}>
              <Td className="font-semibold">{p.symbol}</Td>
              <Td>{p.name}</Td>
              <Td className="figures text-right">
                {formatQuantity(new Decimal(p.quantity).toFixed())}
              </Td>
              <Td className="figures text-right">
                {p.averageCost === null
                  ? "—"
                  : formatMoney(p.averageCost, p.currency)}
              </Td>
              <Td className="figures text-right">
                {p.marketValue === null
                  ? "—"
                  : formatMoney(p.marketValue, p.currency)}
              </Td>
            </Tr>
          ))}
        </tbody>
      </Table>
    );
  const lines = extraction.transactions.length
    ? extraction.transactions.map((row) => ({
        date: row.postedDate ?? row.date,
        text: row.description,
        amount: row.amount,
        currency: row.currency,
      }))
    : extraction.investmentTransactions.map((row) => ({
        date: row.tradeDate,
        text: [
          copy.types[row.type],
          row.quantity === null
            ? null
            : formatQuantity(new Decimal(row.quantity).toFixed()),
          row.symbol,
          row.symbol ? null : row.description,
        ]
          .filter(Boolean)
          .join(" "),
        amount: row.amount,
        currency: row.currency,
      }));
  return (
    <Table>
      <thead>
        <tr>
          <Th>{t.common.fields.date}</Th>
          <Th>{copy.fields.description}</Th>
          <Th className="text-right">{t.common.fields.amount}</Th>
        </tr>
      </thead>
      <tbody>
        {lines.slice(0, READ_ROWS).map((line, i) => (
          <Tr key={i}>
            <Td className="whitespace-nowrap">
              {formatDate(line.date, locale)}
            </Td>
            <Td className="break-words">{line.text}</Td>
            <Td
              className={cn(
                "figures text-right whitespace-nowrap",
                line.amount > 0 && "text-gain",
              )}
            >
              {formatMoney(line.amount, line.currency, { signed: true })}
            </Td>
          </Tr>
        ))}
      </tbody>
    </Table>
  );
}
