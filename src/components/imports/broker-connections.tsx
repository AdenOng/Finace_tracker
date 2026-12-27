"use client";

import { RefreshCw } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { Button } from "~/components/ui/button";
import { ConfirmButton } from "~/components/ui/confirm-button";
import { Drawer } from "~/components/ui/dialog";
import { Checkbox, Field, Input, Select } from "~/components/ui/field";
import { Notice, Section, Tag } from "~/components/ui/panel";
import { useLocale, useT } from "~/i18n/client";
import { holdsSecurities } from "~/lib/accounts";
import { errorMessage } from "~/lib/errors";
import { formText } from "~/lib/form";
import { formatDateTime } from "~/lib/format";
import { api, type RouterOutputs } from "~/trpc/react";

type Account = RouterOutputs["accounts"]["list"][number];
type Connection = RouterOutputs["brokers"]["list"][number];

/** A sync that started longer ago than this lost its process and can be started again. */
const LOST_AFTER_MS = 5 * 60_000;
const isSyncing = (c: Connection) =>
  !!c.syncStartedAt && Date.now() - c.syncStartedAt.getTime() < LOST_AFTER_MS;

/** Accounts that fetch their own reports from the broker, and how the last fetch went. */
export function BrokerConnections({ accounts }: { accounts: Account[] }) {
  const t = useT();
  const copy = t.imports.brokers;
  const locale = useLocale();
  const utils = api.useUtils();
  const [editing, setEditing] = useState<Connection | "new" | null>(null);
  const list = api.brokers.list.useQuery(undefined, {
    refetchInterval: (query) =>
      query.state.data?.some(isSyncing) ? 2_500 : false,
  });
  const connections = list.data ?? [];
  const syncing = connections.some(isSyncing);
  const wasSyncing = useRef(false);
  useEffect(() => {
    // A finished sync may have added an import, or saved one.
    if (wasSyncing.current && !syncing)
      void Promise.all([
        utils.imports.invalidate(),
        utils.accounts.invalidate(),
        utils.portfolio.invalidate(),
        utils.investments.invalidate(),
      ]);
    wasSyncing.current = syncing;
  }, [syncing, utils]);
  const refresh = () => utils.brokers.invalidate();
  const sync = api.brokers.sync.useMutation({ onSettled: refresh });
  const remove = api.brokers.remove.useMutation({ onSettled: refresh });
  const available = accounts.filter(
    (a) =>
      !a.archivedAt &&
      holdsSecurities(a.type) &&
      !connections.some((c) => c.accountId === a.id),
  );
  const error = list.error ?? sync.error ?? remove.error;
  if (!connections.length && !available.length) return null;
  return (
    <Section
      title={copy.title}
      description={copy.description}
      actions={
        available.length ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={!list.data}
            onClick={() => setEditing("new")}
          >
            {copy.connect}
          </Button>
        ) : null
      }
    >
      {error ? (
        <Notice tone="error" className="mb-3">
          {errorMessage(error)}
        </Notice>
      ) : null}
      {connections.length ? (
        <ul className="divide-line divide-y">
          {connections.map((c) => (
            <li
              key={c.id}
              className="flex flex-wrap items-center justify-between gap-3 py-3"
            >
              <div className="min-w-0 flex-1 basis-64">
                <p className="flex flex-wrap items-center gap-2 font-medium">
                  {c.accountName}
                  {c.archivedAt ? <Tag>{t.accounts.view.archived}</Tag> : null}
                  {c.needsAttention ? (
                    <Tag tone="warn">{copy.needsAttention}</Tag>
                  ) : null}
                </p>
                <p className="text-ink-2 text-sm">
                  {[
                    "Interactive Brokers",
                    c.autoSync ? copy.daily : copy.byHand,
                    isSyncing(c)
                      ? copy.syncing
                      : c.lastSyncedAt
                        ? copy.lastSynced(
                            formatDateTime(c.lastSyncedAt, locale),
                          )
                        : copy.neverSynced,
                  ].join(" · ")}
                </p>
                {c.lastError ? (
                  <p className="text-loss mt-1 text-[13px]">{c.lastError}</p>
                ) : null}
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  loading={isSyncing(c) || sync.isPending}
                  disabled={!!c.archivedAt}
                  onClick={() => sync.mutate({ id: c.id })}
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  {copy.syncNow}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!!c.archivedAt}
                  onClick={() => setEditing(c)}
                >
                  {t.common.actions.edit}
                </Button>
                <ConfirmButton
                  size="sm"
                  variant="ghost"
                  loading={remove.isPending}
                  confirmLabel={copy.confirmRemove}
                  onConfirm={() => remove.mutate({ id: c.id })}
                >
                  {t.common.actions.remove}
                </ConfirmButton>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {editing ? (
        <ConnectionDrawer
          connection={editing === "new" ? null : editing}
          accounts={available}
          onClose={() => setEditing(null)}
          onSaved={async (id, isNew) => {
            setEditing(null);
            await refresh();
            // The first report shows at once whether the token and query work.
            if (isNew) sync.mutate({ id });
          }}
        />
      ) : null}
    </Section>
  );
}

function ConnectionDrawer({
  connection,
  accounts,
  onClose,
  onSaved,
}: {
  connection: Connection | null;
  accounts: Account[];
  onClose: () => void;
  onSaved: (id: string, isNew: boolean) => Promise<void>;
}) {
  const t = useT();
  const copy = t.imports.brokers;
  const [autoSync, setAutoSync] = useState(connection?.autoSync ?? true);
  const [autoSave, setAutoSave] = useState(connection?.autoSave ?? false);
  const save = api.brokers.save.useMutation({
    onSuccess: ({ id }) => onSaved(id, !connection),
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    save.mutate({
      accountId: connection?.accountId ?? formText(form, "accountId"),
      queryId: formText(form, "queryId"),
      token: formText(form, "token").trim() || undefined,
      autoSync,
      autoSave,
    });
  }
  return (
    <Drawer
      open
      onClose={onClose}
      title={connection ? copy.editTitle(connection.accountName) : copy.connect}
      description={copy.drawerDescription}
    >
      <form className="space-y-4" onSubmit={submit}>
        {save.error ? (
          <Notice tone="error">{errorMessage(save.error)}</Notice>
        ) : null}
        <details className="text-sm" open={!connection}>
          <summary className="cursor-pointer font-medium">{copy.setUp}</summary>
          <ol className="text-ink-2 mt-2 list-decimal space-y-2 pl-5">
            {Object.values(copy.steps).map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </details>
        {connection ? null : (
          <Field label={copy.account} htmlFor="broker-account">
            <Select
              id="broker-account"
              name="accountId"
              required
              defaultValue={
                accounts.find((a) => a.institutionKey === "ibkr")?.id ??
                accounts[0]?.id
              }
            >
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </Select>
          </Field>
        )}
        <Field label={copy.queryId} htmlFor="broker-query">
          <Input
            id="broker-query"
            name="queryId"
            inputMode="numeric"
            pattern="\d{1,20}"
            required
            defaultValue={connection?.queryId}
          />
        </Field>
        <Field
          label={copy.token}
          htmlFor="broker-token"
          hint={connection ? copy.tokenKept : copy.tokenHint}
        >
          <Input
            id="broker-token"
            name="token"
            type="password"
            autoComplete="off"
            required={!connection}
          />
        </Field>
        <Checkbox
          label={copy.autoSync}
          description={copy.autoSyncHint}
          checked={autoSync}
          onChange={(event) => setAutoSync(event.target.checked)}
        />
        <Checkbox
          label={copy.autoSave}
          description={copy.autoSaveHint}
          checked={autoSave}
          onChange={(event) => setAutoSave(event.target.checked)}
        />
        <Button type="submit" loading={save.isPending}>
          {connection ? t.common.actions.save : copy.connectAndSync}
        </Button>
      </form>
    </Drawer>
  );
}
