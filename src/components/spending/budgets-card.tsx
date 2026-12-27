"use client";

import Decimal from "decimal.js";
import { useState } from "react";

import { CategoryLabel } from "~/components/spending/monthly-summary-card";
import { Button } from "~/components/ui/button";
import { Combobox } from "~/components/ui/combobox";
import { ConfirmButton } from "~/components/ui/confirm-button";
import { Drawer } from "~/components/ui/dialog";
import { Field, Input } from "~/components/ui/field";
import { Notice, Section } from "~/components/ui/panel";
import { categoryLabel, useT } from "~/i18n/client";
import { orderCategories } from "~/lib/categories";
import { cn } from "~/lib/cn";
import { errorMessage } from "~/lib/errors";
import { formatMoney, normalizeDecimal } from "~/lib/format";
import { formText } from "~/lib/form";
import { api, type RouterOutputs } from "~/trpc/react";

type Budget = RouterOutputs["spending"]["budgets"]["list"]["budgets"][number];
type Category = RouterOutputs["catalog"]["categories"][number];

const OVERALL = "overall";

function BudgetName({ budget }: { budget: Budget }) {
  const t = useT();
  return budget.categoryId ? (
    <CategoryLabel name={budget.categoryName} color={budget.categoryColor} />
  ) : (
    <span className="font-semibold">{t.spending.budgets.overall}</span>
  );
}

function BudgetRow({ budget }: { budget: Budget }) {
  const t = useT();
  const copy = t.spending.budgets;
  const used = new Decimal(budget.spent).div(budget.amount);
  const over = new Decimal(budget.remaining).isNegative();
  const near = !over && used.gte(0.9);
  return (
    <li>
      <div className="flex min-w-0 items-baseline justify-between gap-3 text-[13px]">
        <span className="min-w-0 truncate">
          <BudgetName budget={budget} />
        </span>
        <span className="figures shrink-0">
          <span className="sensitive">
            {copy.spentOf(
              formatMoney(budget.spent, budget.currency),
              formatMoney(budget.amount, budget.currency),
            )}
          </span>
        </span>
      </div>
      <div
        role="meter"
        aria-label={
          budget.categoryName
            ? categoryLabel(t, budget.categoryName)
            : copy.overall
        }
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.min(100, Math.round(used.times(100).toNumber()))}
        className="bg-wash mt-2 h-2 overflow-hidden rounded-full"
      >
        <div
          className={cn(
            "h-full rounded-full",
            over
              ? "bg-loss"
              : near
                ? "bg-warn"
                : "bg-[var(--color-art-cobalt)]",
          )}
          style={{
            width: `${Decimal.min(100, used.times(100)).toNumber()}%`,
          }}
        />
      </div>
      <p
        className={cn(
          "mt-1.5 text-[12px]",
          over ? "text-loss font-medium" : near ? "text-warn" : "text-ink-3",
        )}
      >
        <span className="sensitive">
          {(over ? copy.over : copy.left)(
            formatMoney(new Decimal(budget.remaining).abs(), budget.currency),
          )}
        </span>
        {budget.unconverted.length ? (
          <span className="text-warn block">
            {copy.unconverted(budget.unconverted.join(", "))}
          </span>
        ) : null}
      </p>
    </li>
  );
}

export function BudgetsCard({
  month,
  categories,
}: {
  month: string;
  categories: Category[];
}) {
  const t = useT();
  const copy = t.spending.budgets;
  const [editing, setEditing] = useState(false);
  const list = api.spending.budgets.list.useQuery(
    { month },
    { placeholderData: (previous) => previous },
  );
  const budgets = list.data?.budgets;
  return (
    <Section
      title={copy.title}
      description={copy.description}
      amounts="spending-budgets"
      actions={
        budgets?.length ? (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setEditing(true)}
          >
            {copy.edit}
          </Button>
        ) : null
      }
    >
      {list.error ? (
        <Notice tone="error">{list.error.message}</Notice>
      ) : !budgets ? (
        <div
          role="status"
          aria-label={t.common.status.loading}
          className="bg-wash h-24 animate-pulse rounded-lg"
        />
      ) : budgets.length === 0 ? (
        <div className="flex flex-col items-start gap-4 py-2">
          <p className="text-ink-2 text-sm">{copy.empty}</p>
          <Button variant="secondary" onClick={() => setEditing(true)}>
            {copy.setFirst}
          </Button>
        </div>
      ) : (
        <ul
          className={cn(
            "space-y-5 transition-opacity",
            list.isPlaceholderData && "opacity-60",
          )}
        >
          {budgets.map((budget) => (
            <BudgetRow key={budget.id} budget={budget} />
          ))}
        </ul>
      )}
      {editing ? (
        <BudgetsDrawer
          budgets={budgets ?? []}
          categories={categories}
          onClose={() => setEditing(false)}
        />
      ) : null}
    </Section>
  );
}

function BudgetsDrawer({
  budgets,
  categories,
  onClose,
}: {
  budgets: Budget[];
  categories: Category[];
  onClose: () => void;
}) {
  const t = useT();
  const copy = t.spending.budgets;
  const utils = api.useUtils();
  const set = api.spending.budgets.set.useMutation({
    onSuccess: () => utils.spending.budgets.invalidate(),
  });
  const remove = api.spending.budgets.remove.useMutation({
    onSuccess: () => utils.spending.budgets.invalidate(),
  });
  const [choice, setChoice] = useState("");
  const error = set.error ?? remove.error;
  const busy = set.isPending || remove.isPending;
  const taken = new Set(budgets.map((b) => b.categoryId ?? OVERALL));
  const available = [
    { value: OVERALL, label: copy.overall },
    ...orderCategories(categories.filter((c) => c.kind === "expense")).map(
      (c) => ({
        value: c.id,
        label: `${c.parentId ? "— " : ""}${categoryLabel(t, c.name)}`,
        keywords: c.name,
      }),
    ),
  ].filter((option) => !taken.has(option.value));

  function save(
    event: React.FormEvent<HTMLFormElement>,
    target: { categoryId: string | null; currency?: string },
  ) {
    event.preventDefault();
    const form = event.currentTarget;
    const amount = normalizeDecimal(formText(new FormData(form), "amount"));
    void set
      .mutateAsync({ ...target, amount })
      .then(() => {
        form.reset();
        setChoice("");
      })
      .catch(() => undefined);
  }

  return (
    <Drawer
      open
      onClose={onClose}
      title={copy.edit}
      description={copy.drawerDescription}
      footer={
        <Button variant="ghost" onClick={onClose}>
          {t.common.actions.done}
        </Button>
      }
    >
      <div className="space-y-6">
        {error ? <Notice tone="error">{errorMessage(error)}</Notice> : null}
        <form
          className="space-y-4"
          onSubmit={(event) =>
            save(event, { categoryId: choice === OVERALL ? null : choice })
          }
        >
          <Field label={copy.budgetFor} htmlFor="budget-category">
            <Combobox
              id="budget-category"
              value={choice}
              onChange={setChoice}
              placeholder={copy.choose}
              options={available}
            />
          </Field>
          <Field
            label={copy.monthlyAmount}
            htmlFor="budget-amount"
            hint={copy.amountHint}
          >
            <Input
              id="budget-amount"
              name="amount"
              required
              inputMode="decimal"
              autoComplete="off"
            />
          </Field>
          <Button
            type="submit"
            disabled={!choice || busy}
            loading={set.isPending}
          >
            {copy.add}
          </Button>
        </form>
        {budgets.length ? (
          <ul className="divide-line border-line divide-y border-t">
            {budgets.map((budget) => (
              // The amount is part of the key so a saved change refills the field.
              <li key={`${budget.id}-${budget.amount}`} className="py-4">
                <form
                  className="flex flex-wrap items-end gap-2"
                  onSubmit={(event) =>
                    save(event, {
                      categoryId: budget.categoryId,
                      currency: budget.currency,
                    })
                  }
                >
                  <div className="min-w-0 flex-1 basis-40">
                    <label
                      htmlFor={`budget-${budget.id}`}
                      className="mb-1.5 block truncate text-[13px]"
                    >
                      <BudgetName budget={budget} />{" "}
                      <span className="text-ink-3">{budget.currency}</span>
                    </label>
                    <Input
                      id={`budget-${budget.id}`}
                      name="amount"
                      required
                      inputMode="decimal"
                      autoComplete="off"
                      defaultValue={new Decimal(budget.amount).toString()}
                    />
                  </div>
                  <Button type="submit" variant="secondary" disabled={busy}>
                    {t.common.actions.save}
                  </Button>
                  <ConfirmButton
                    variant="danger"
                    disabled={busy}
                    confirmLabel={t.common.actions.confirm}
                    onConfirm={() => remove.mutate({ id: budget.id })}
                  >
                    {t.common.actions.remove}
                  </ConfirmButton>
                </form>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </Drawer>
  );
}
