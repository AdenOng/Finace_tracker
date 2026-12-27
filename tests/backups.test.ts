import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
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
