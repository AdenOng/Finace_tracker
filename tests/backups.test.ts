import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("backup files and service reports", async () => {
  const root = await mkdtemp(join(tmpdir(), "finfolio-backups-"));
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "test",
        "--preload",
        "./tests/setup.ts",
        "./tests/fixtures/backups.ts",
      ],
      {
        env: { ...process.env, BACKUP_DIR: root },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const output = await new Response(child.stderr).text();
    expect(await child.exited, output).toBe(0);
    expect(output).toContain("2 pass");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("pruning keeps the statement files that the remaining dumps need", async () => {
  const root = await mkdtemp(join(tmpdir(), "finfolio-prune-"));
  const prune = async (files: Record<string, number>) => {
    for (const file of await readdir(root)) await rm(join(root, file));
    for (const [name, daysOld] of Object.entries(files)) {
      const time = Date.now() / 1000 - daysOld * 86_400;
      await writeFile(join(root, name), "");
      await utimes(join(root, name), time, time);
    }
    const script = join(import.meta.dir, "../docker/backup/backup.sh");
    const { exitCode, stderr } = Bun.spawnSync(["sh", script, "prune"], {
      env: { ...process.env, BACKUPS: root, BACKUP_RETENTION_DAYS: "14" },
    });
    expect(exitCode, stderr.toString()).toBe(0);
    return (await readdir(root)).sort();
  };
  try {
    // Uploads are archived only when they change, so an old one can still be the current one.
    expect(
      await prune({
        "finfolio-20260801-020000.dump": 60,
        "finfolio-20260918-020000.dump": 12,
        "finfolio-20260930-020000.dump": 1,
        "finfolio-uploads-20260701-020000.tar.gz": 90,
        "finfolio-uploads-20260801-020000.tar.gz": 60,
        "finfolio-uploads-20260925-020000.tar.gz": 5,
      }),
    ).toEqual([
      "finfolio-20260918-020000.dump",
      "finfolio-20260930-020000.dump",
      "finfolio-uploads-20260801-020000.tar.gz",
      "finfolio-uploads-20260925-020000.tar.gz",
    ]);
    // Backups stopped long ago: the last dump and its statements stay.
    expect(
      await prune({
        "finfolio-20250101-020000.dump": 400,
        "finfolio-20250102-020000.dump": 399,
        "finfolio-uploads-20241201-020000.tar.gz": 430,
        "finfolio-uploads-20250102-020000.tar.gz": 399,
      }),
    ).toEqual([
      "finfolio-20250102-020000.dump",
      "finfolio-uploads-20250102-020000.tar.gz",
    ]);
    // Statements whose dump never worked are not thinned out.
    expect(
      await prune({
        "finfolio-uploads-20250101-020000.tar.gz": 400,
        "finfolio-uploads-20250102-020000.tar.gz": 399,
      }),
    ).toHaveLength(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
