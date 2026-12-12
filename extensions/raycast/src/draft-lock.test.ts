import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withDraftLock } from "./draft-lock.js";

test("a foreign writer holds the private draft transaction until exit, unrelated targets remain usable", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "argo-draft-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lock = (fn: () => Promise<void>) => withDraftLock(root, "target", fn);
  await lock(async () => {});
  const dir = join(root, "draft-locks");
  const file = join(dir, (await readdir(dir))[0]!);
  assert.equal((await stat(file)).mode & 0o077, 0);
  const child = spawn(process.execPath, [
    "--input-type=module",
    "-e",
    `
   import {DatabaseSync} from 'node:sqlite';
   const db=new DatabaseSync(process.argv[1]);
   db.exec("BEGIN IMMEDIATE");
   console.log("ready");
   process.stdin.resume();
 `,
    file,
  ]);
  t.after(() => {
    child.kill();
  });
  await once(child.stdout, "data");
  let entered = false;
  const pending = lock(async () => {
    entered = true;
  });
  await withDraftLock(root, "second", async () => {});
  assert.equal(entered, false);
  const closed = once(child, "exit");
  child.stdin.end();
  await closed;
  await pending;
  assert.equal(entered, true);
  await assert.rejects(
    lock(async () => {
      throw new Error("fixture");
    }),
    /fixture/,
  );
  await lock(async () => {});
});
