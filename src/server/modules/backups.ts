import "server-only";

import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { env } from "~/env";

/**
 * Backups are made by the compose `backup` service (docker/backup/backup.sh), not by the app: the
 * app image has no pg_dump and no reason to hold superuser-style access. The two talk through
 * files in BACKUP_DIR/control — a heartbeat, an in-progress marker and the last results from the
 * service, and a "run-now" request from the app.
 */
const DUMP_NAME = /^finfolio-\d{8}-\d{6}\.dump$/;
/** The uploaded statement files, archived only on days they changed. */
const UPLOADS_NAME = /^finfolio-uploads-\d{8}-\d{6}\.tar\.gz$/;
const HEARTBEAT_STALE_MS = 5 * 60_000;

const root = () => path.resolve(env.BACKUP_DIR);
const control = (name: string) => path.join(root(), "control", name);

export function isBackupName(name: string) {
  return DUMP_NAME.test(name) || UPLOADS_NAME.test(name);
}

/** Absolute path of a dump or uploads archive, or null for anything that is not one of ours. */
export function backupPath(name: string) {
  return isBackupName(name) ? path.join(root(), name) : null;
}

async function readText(file: string) {
  try {
    return (await readFile(file, "utf8")).trim();
  } catch {
    return null;
  }
}

async function mtime(file: string) {
  try {
    return (await stat(file)).mtime;
  } catch {
    return null;
  }
}

export async function listBackups() {
  let names: string[];
  try {
    names = await readdir(root());
  } catch {
    return { available: false as const, backups: [] };
  }
  const backups = await Promise.all(
    names.filter(isBackupName).map(async (name) => {
      const info = await stat(path.join(root(), name));
      return {
        name,
        kind: DUMP_NAME.test(name)
          ? ("database" as const)
          : ("uploads" as const),
        sizeBytes: info.size,
        createdAt: info.mtime,
      };
    }),
  );
  backups.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return { available: true as const, backups };
}

/** "ok 2026-10-20T01:00:00Z <detail…>" or "failed 2026-10-20T01:00:00Z <detail…>". */
function parseResult(line: string | null) {
  if (!line) return null;
  const [outcome, at, ...detail] = line.split(" ");
  const time = at ? new Date(at) : null;
  return {
    ok: outcome === "ok",
    at: time && !Number.isNaN(time.getTime()) ? time : null,
    detail: detail.join(" ").slice(0, 400),
  };
}

export async function backupServiceStatus() {
  const [
    heartbeat,
    lastRun,
    lastError,
    requestedAt,
    inProgressSince,
    offsite,
    verify,
  ] = await Promise.all([
    mtime(control("heartbeat")),
    readText(control("last-run")).then(parseResult),
    readText(control("last-error")),
    mtime(control("run-now")),
    mtime(control("in-progress")),
    readText(control("last-offsite")).then(parseResult),
    readText(control("last-verify")).then(parseResult),
  ]);
  return {
    running:
      !!heartbeat && Date.now() - heartbeat.getTime() < HEARTBEAT_STALE_MS,
    heartbeat,
    lastRun: lastRun
      ? {
          ok: lastRun.ok,
          at: lastRun.at,
          error: lastRun.ok ? null : (lastError?.slice(0, 400) ?? null),
        }
      : null,
    /** Encrypted copy on another machine; null until BACKUP_REMOTE is set. */
    offsite,
    /** Restoring the newest dump into a throwaway server; null until the first test. */
    verify,
    requestedAt,
    /** Set while pg_dump runs; the service writes it before clearing `run-now`. */
    inProgressSince,
    retentionDays: env.BACKUP_RETENTION_DAYS,
    directory: env.BACKUP_DIR,
  };
}

/** Asks the backup service for a dump at its next check (within a minute). */
export async function requestBackup() {
  await mkdir(path.dirname(control("run-now")), { recursive: true });
  await writeFile(control("run-now"), new Date().toISOString());
}
