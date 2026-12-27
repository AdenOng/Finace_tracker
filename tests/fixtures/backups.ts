/** Runs in its own process (tests/backups.test.ts) so BACKUP_DIR can point at a temporary folder. */
import { expect, mock, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

await mock.module("server-only", () => ({}));
const { backupPath, backupServiceStatus, listBackups } =
  await import("../../src/server/modules/backups");

const root = process.env.BACKUP_DIR!;

test("only finished backup files are listed and downloadable", async () => {
  await mkdir(join(root, "control"), { recursive: true });
  const files = [
    "finfolio-20261227-010203.dump",
    "finfolio-uploads-20261227-010203.tar.gz",
    "finfolio-20261228-010203.dump.partial",
    "rclone.conf",
  ];
  for (const name of files) await writeFile(join(root, name), "x");
  const { backups } = await listBackups();
  expect(
    Object.fromEntries(backups.map((b) => [b.name, b.kind as string])),
  ).toEqual({
    "finfolio-20261227-010203.dump": "database",
    "finfolio-uploads-20261227-010203.tar.gz": "uploads",
  });
  expect(backupPath(files[0]!)).toBe(join(root, files[0]!));
  expect(backupPath(files[1]!)).toBe(join(root, files[1]!));
  for (const name of [...files.slice(2), "../.env", "control/last-run"])
    expect(backupPath(name)).toBeNull();
});

test("reads what the backup service reported", async () => {
  expect(await backupServiceStatus()).toMatchObject({
    running: false,
    lastRun: null,
    offsite: null,
    verify: null,
  });
  const report = (name: string, text: string) =>
    writeFile(join(root, "control", name), `${text}\n`);
  await report("heartbeat", "2026-12-27T01:00:00Z");
  await report("last-run", "ok 2026-12-27T01:02:03Z finfolio-x.dump");
  await report("last-verify", "ok 2026-12-27T01:03:00Z finfolio-x.dump 2 5 90");
  await report("last-offsite", "failed 2026-12-27T01:04:00Z no such host r2");
  expect(await backupServiceStatus()).toMatchObject({
    running: true,
    lastRun: { ok: true, at: new Date("2026-12-27T01:02:03Z"), error: null },
    verify: { ok: true, detail: "finfolio-x.dump 2 5 90" },
    offsite: { ok: false, detail: "no such host r2" },
  });
});
