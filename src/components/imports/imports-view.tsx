"use client";

import { useT, useLocale } from "~/i18n/client";
import { FileImage, FileText, Upload } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

import { InstitutionMark } from "~/components/accounts/institution-mark";
import { BrokerConnections } from "~/components/imports/broker-connections";
import { CsvMappingDrawer } from "~/components/imports/csv-mapping";
import { ImportStatus, isReading } from "~/components/imports/import-status";
import { Button } from "~/components/ui/button";
import { Notice, Section } from "~/components/ui/panel";
import {
  type AccountGroup,
  accountGroupOf,
  accountGroups,
} from "~/lib/accounts";
import { cn } from "~/lib/cn";
import {
  CsvError,
  decodeCsv,
  MAX_CSV_BYTES,
  MAX_CSV_ROWS,
  parseCsv,
  type CsvMapping,
} from "~/lib/csv-import";
import { formatDate, formatDateTime } from "~/lib/format";
import { api } from "~/trpc/react";

const ACCEPT = "application/pdf,image/png,image/jpeg,image/webp";
const CSV_ACCEPT = ".csv,text/csv";
/** Windows reports CSV files as Excel or gives no type at all, so the name decides. */
const isCsv = (file: File) =>
  /\.(csv|tsv)$/i.test(file.name) || file.type === "text/csv";
const MAX_BYTES = 20 * 1024 * 1024;

export function ImportsView({
  initialAccountId,
}: {
  initialAccountId: string | null;
}) {
  const t = useT();
  const locale = useLocale();
  const WHAT_IT_READS = t.imports.importsView.reads;
  const router = useRouter();
  const [accounts] = api.accounts.list.useSuspenseQuery();
  const open = accounts.filter((a) => !a.archivedAt);
  const [accountId, setAccountId] = useState<string | null>(
    open.some((a) => a.id === initialAccountId) ? initialAccountId : null,
  );
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<{
    message: string;
    jobId?: string;
  } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const utils = api.useUtils();
  const [csv, setCsv] = useState<{
    file: File;
    rows: string[][];
    remembered: CsvMapping | null;
  } | null>(null);

  const jobs = api.imports.list.useInfiniteQuery(
    {},
    {
      getNextPageParam: (last) => {
        const job = last.at(-1);
        return last.length === 100 && job
          ? { id: job.id, createdAt: job.cursorCreatedAt }
          : undefined;
      },
      refetchInterval: (query) =>
        query.state.data?.pages.some((page) =>
          page.some((j) => isReading(j.status, j.stale)),
        )
          ? 3000
          : false,
    },
  );
  const rows = jobs.data?.pages.flat() ?? [];
  const account = open.find((a) => a.id === accountId);
  const group = account ? accountGroupOf(account.type) : null;

  async function choose(file: File) {
    if (!account) return;
    if (!isCsv(file)) return upload(file);
    setError(null);
    if (file.size > MAX_CSV_BYTES)
      return setError({ message: t.imports.csv.tooLarge });
    try {
      const rows = parseCsv(
        decodeCsv(new Uint8Array(await file.arrayBuffer())),
      );
      // Without the last mapping, for example offline, the columns are guessed again.
      const remembered = await utils.imports.csvMapping
        .fetch({ accountId: account.id })
        .catch(() => null);
      setCsv({ file, rows, remembered });
    } catch (error) {
      setError({
        message:
          error instanceof CsvError && error.code === "too_many_rows"
            ? t.imports.csv.tooManyRows(MAX_CSV_ROWS)
            : t.imports.csv.empty,
      });
    }
  }

  async function upload(file: File, csvMapping?: CsvMapping) {
    if (!account) return;
    setError(null);
    if (file.size > MAX_BYTES) {
      setError({ message: t.imports.importsView.thatFileIsLargerThan });
      return;
    }
    if (!csvMapping && !ACCEPT.split(",").includes(file.type)) {
      setError({ message: t.imports.importsView.useAPdfPngJpeg });
      return;
    }
    setUploading(true);
    try {
      const body = new FormData();
      body.set(
        "file",
        csvMapping ? new File([file], file.name, { type: "text/csv" }) : file,
      );
      if (csvMapping) body.set("csvMapping", JSON.stringify(csvMapping));
      body.set("accountId", account.id);
      const response = await fetch("/api/imports", { method: "POST", body });
      const json = (await response.json().catch(() => ({}))) as {
        jobId?: string;
        error?: string;
      };
      if (response.status === 202 && json.jobId) {
        router.push(`/imports/${json.jobId}`);
        return;
      }
      setError({
        message: json.error ?? t.imports.importsView.theUploadFailedTryAgain,
        jobId: json.jobId,
      });
    } catch {
      setError({ message: t.imports.importsView.theUploadFailedCheckYour });
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="space-y-4">
      <section className="card overflow-hidden">
        <div className="ink-strip h-1.5" />
        <div className="grid gap-8 p-5 sm:p-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
          {/* 1. Which account */}
          <div>
            <p className="eyebrow">{t.imports.importsView.whichAccountIsIt}</p>
            {open.length === 0 ? (
              <p className="text-ink-2 mt-4 text-sm">
                {t.imports.importsView.addAnAccountFirstSo}{" "}
                <Link
                  href="/accounts"
                  className="font-semibold underline underline-offset-4"
                >
                  {t.imports.importsView.addOne}
                </Link>
                .
              </p>
            ) : (
              <div className="mt-4 space-y-5">
                {(Object.keys(accountGroups) as AccountGroup[]).map((g) => {
                  const items = open.filter(
                    (a) => accountGroupOf(a.type) === g,
                  );
                  if (items.length === 0) return null;
                  return (
                    <div key={g}>
                      <p className="text-ink-3 mb-2 text-[12px] font-semibold">
                        {t.common.accountGroups[g]}
                      </p>
                      <div className="grid gap-2 sm:grid-cols-2">
                        {items.map((a) => (
                          <button
                            key={a.id}
                            type="button"
                            onClick={() => setAccountId(a.id)}
                            aria-pressed={a.id === accountId}
                            className={cn(
                              "rounded-ctl flex min-w-0 items-center gap-3 border p-2.5 text-left transition-colors",
                              a.id === accountId
                                ? "border-ink bg-ink text-paper"
                                : "border-line-2 hover:border-ink",
                            )}
                          >
                            <InstitutionMark
                              institutionKey={a.institutionKey}
                              name={a.institutionName ?? a.name}
                              className="size-8"
                            />
                            <span className="min-w-0">
                              <span className="block truncate text-[13px] font-semibold">
                                {a.name}
                              </span>
                              <span
                                className={cn(
                                  "block truncate text-[11px]",
                                  a.id === accountId
                                    ? "text-paper/70"
                                    : "text-ink-3",
                                )}
                              >
                                {t.common.accountTypes[a.type]}
                                {a.last4 ? ` ··${a.last4}` : ""}
                              </span>
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 2. The file */}
          <div>
            <p className="eyebrow">{t.imports.importsView.dropTheStatement}</p>
            <div
              onDragOver={(e) => {
                e.preventDefault();
                if (account) setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                const file = e.dataTransfer.files[0];
                if (file) void choose(file);
              }}
              className={cn(
                "rounded-card mt-4 flex min-h-64 flex-col items-center justify-center border-2 border-dashed px-6 py-8 text-center transition-colors",
                !account
                  ? "border-line-2 text-ink-3"
                  : dragging
                    ? "border-art-cobalt bg-art-cobalt/5"
                    : "border-ink/40",
              )}
            >
              <span
                className={cn(
                  "grid size-14 place-items-center rounded-full",
                  account ? "bg-art-cobalt text-white" : "bg-wash",
                )}
              >
                <Upload
                  className={cn("size-6", uploading && "animate-bounce")}
                />
              </span>
              <p className="font-poster mt-4 text-[22px] font-bold">
                {uploading
                  ? t.imports.importsView.uploading
                  : account
                    ? t.imports.importsView.statementFor(account.name)
                    : t.imports.importsView.pickAnAccountFirst}
              </p>
              <p className="text-ink-2 mt-1 max-w-sm text-[13px]">
                {group
                  ? WHAT_IT_READS[group]
                  : t.imports.importsView.thenDropAPdfOr}
              </p>
              <input
                ref={input}
                type="file"
                accept={`${ACCEPT},${CSV_ACCEPT}`}
                className="sr-only"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void choose(file);
                }}
              />
              <Button
                className="mt-5"
                disabled={!account}
                loading={uploading}
                onClick={() => input.current?.click()}
              >
                {t.imports.importsView.chooseFile}
              </Button>
              <p className="text-ink-3 mt-3 font-mono text-[11px] tracking-wide">
                {t.imports.importsView.pdfPngJpegWebpUp}
              </p>
            </div>
            <p className="text-ink-3 mt-3 text-[12px]">
              {t.imports.importsView.uploadingSendsStatementTextOr}
            </p>
            {csv && account ? (
              <CsvMappingDrawer
                key={`${account.id}-${csv.file.name}-${csv.file.lastModified}`}
                file={csv.file}
                rows={csv.rows}
                account={account}
                remembered={csv.remembered}
                busy={uploading}
                error={error?.message ?? null}
                onImport={(mapping) => void upload(csv.file, mapping)}
                onClose={() => setCsv(null)}
              />
            ) : null}
            {error ? (
              <Notice tone="error" className="mt-3">
                {error.message}{" "}
                {error.jobId ? (
                  <Link
                    href={`/imports/${error.jobId}`}
                    className="font-semibold underline underline-offset-4"
                  >
                    {t.imports.importsView.openIt}
                  </Link>
                ) : null}
              </Notice>
            ) : null}
          </div>
        </div>
      </section>

      <BrokerConnections accounts={accounts} />

      <Section
        title={t.imports.importsView.recentImports}
        description={t.imports.importsView.openOneToCheckWhat}
      >
        {jobs.error ? <Notice tone="error">{jobs.error.message}</Notice> : null}
        {rows.length === 0 ? (
          <p className="text-ink-2 text-sm">
            {t.imports.importsView.nothingUploadedYet}
          </p>
        ) : (
          <ul className="-mx-2">
            {rows.map((j) => (
              <li key={j.id}>
                <Link
                  href={`/imports/${j.id}`}
                  className="hover:bg-wash flex items-center gap-3.5 rounded-[8px] px-2 py-3 transition-colors"
                >
                  <span className="bg-wash grid size-10 shrink-0 place-items-center rounded-[8px]">
                    {j.mimeType.startsWith("image/") ? (
                      <FileImage className="size-5" strokeWidth={1.6} />
                    ) : (
                      <FileText className="size-5" strokeWidth={1.6} />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[14px] font-semibold">
                      {j.fileName}
                    </span>
                    <span className="text-ink-3 block truncate text-[12px]">
                      {[
                        j.accountName ?? t.imports.importsView.removedAccount,
                        j.periodStart && j.periodEnd
                          ? `${formatDate(j.periodStart, locale)} – ${formatDate(j.periodEnd, locale)}`
                          : null,
                        formatDateTime(j.createdAt, locale),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                  <span className="flex flex-col items-end gap-1">
                    <ImportStatus status={j.status} stale={j.stale} />
                    {j.status === "needs_review" ? (
                      <span className="text-ink-3 text-[11px]">
                        {t.imports.importsView.selected(j.accepted, j.rows)}
                      </span>
                    ) : null}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
        {jobs.hasNextPage ? (
          <Button
            variant="ghost"
            className="mt-3"
            loading={jobs.isFetchingNextPage}
            onClick={() => void jobs.fetchNextPage()}
          >
            {t.imports.importsView.loadOlderImports}
          </Button>
        ) : null}
      </Section>
    </div>
  );
}
