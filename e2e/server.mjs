/** Starts the standalone production build with an empty database (see playwright.config.ts). */
import { cp, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import pg from "pg";

const root = path.resolve(import.meta.dirname, "..");
const standalone = path.join(root, ".next/standalone");
await stat(path.join(standalone, "server.js")).catch(() => {
  throw new Error("Build the app first: bun run build");
});
// The same files the Dockerfile adds next to the traced server.
await cp(path.join(root, "public"), path.join(standalone, "public"), {
  recursive: true,
});
await cp(
  path.join(root, ".next/static"),
  path.join(standalone, ".next/static"),
  { recursive: true },
);

const target = new URL(process.env.DATABASE_URL ?? "");
const name = decodeURIComponent(target.pathname.slice(1));
if (!/^[a-z0-9_]+_e2e$/.test(name))
  throw new Error("Refusing to recreate a database that is not named …_e2e");
const admin = new URL(target);
admin.pathname = "/postgres";
const client = new pg.Client({ connectionString: admin.href });
await client.connect();
await client.query(`drop database if exists "${name}" with (force)`);
await client.query(`create database "${name}"`);
await client.end();

process.chdir(standalone);
await import(pathToFileURL(path.join(standalone, "server.js")).href);
