// Deterministic synthetic data only. Each measurement covers a named local phase.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../packages/bridge/src/store.js";
import { Outbox } from "../packages/connector/src/outbox.js";
import { messageMarkdown } from "../extensions/raycast/src/message-format.js";
import { RowCache } from "../extensions/raycast/src/session-state.js";
import { withDraftLock } from "../extensions/raycast/src/draft-lock.js";
import { bytesAt } from "../extensions/raycast/src/image-file.js";
import { MAX_IMAGE_BYTES } from "../packages/shared/src/protocol.js";

function result(name: string, times: number[], value: number) {
  times.sort((a, b) => a - b);
  const percentile = (p: number) =>
    +times[Math.ceil(times.length * p) - 1]!.toFixed(4);
  console.log(
    JSON.stringify({
      name,
      samples: times.length,
      p50: percentile(0.5),
      p95: percentile(0.95),
      value,
      rssMiB: Math.round(process.memoryUsage().rss / 1048576),
    }),
  );
}
async function bench(
  name: string,
  fn: (i: number) => number | Promise<number>,
  n = 60,
) {
  const times: number[] = [];
  let value = 0;
  for (let i = -3; i < n; i++) {
    const start = performance.now();
    value = await fn(i);
    if (i >= 0) times.push(performance.now() - start);
  }
  result(name, times, value);
  return value;
}
const body =
  "## Summary\n\n" +
  "Test **Markdown** and `code` for this isolated fixture. ".repeat(36) +
  "\n\n- Next step\n";
const page = Array.from({ length: 200 }, (_, i) => ({
  id: String(i),
  text: body + i,
}));
const cache = new RowCache();
let formats = 0;
function render(i?: number) {
  formats = 0;
  for (const row of page) {
    const text =
      i === undefined || row !== page.at(-1) ? row.text : row.text + i;
    cache.get(row.id, text, "", () => {
      formats++;
      return messageMarkdown(text);
    });
  }
  return formats;
}
await bench("format.all.calls", () => {
  for (const row of page) messageMarkdown(row.text);
  return page.length;
});
render();
assert.equal(await bench("format.unchanged.calls", () => render()), 0);
assert.equal(await bench("format.stream.calls", (i) => render(i)), 1);

function backlog(legacy: boolean) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE outbox(id TEXT PRIMARY KEY,data TEXT)");
  const ids = Array.from({ length: 1000 }, (_, i) => String(i));
  let reads = 0;
  try {
    if (legacy) {
      const insert = db.prepare("INSERT INTO outbox VALUES (?,?)");
      const scan = db.prepare("SELECT id,data FROM outbox ORDER BY rowid");
      for (const id of ids) {
        insert.run(id, "fixture");
        reads += scan.all().length;
      }
    } else {
      const queue = new Outbox(db);
      const flush = () =>
        queue.flush((id) => {
          assert.equal(id, ids[reads]);
          reads++;
        });
      for (const id of ids) {
        queue.append(id, "fixture");
        flush();
      }
      assert.equal(reads, 32);
      for (const id of ids) {
        queue.acknowledge(id);
        flush();
      }
      assert.equal(db.prepare("SELECT count(*) AS n FROM outbox").get()?.n, 0);
    }
    return reads;
  } finally {
    db.close();
  }
}
assert.equal(await bench("legacy.rows", () => backlog(true), 20), 500500);
assert.equal(await bench("window.rows", () => backlog(false), 20), 1000);

const root = mkdtempSync(join(tmpdir(), "argo-bench-"));
const store = new Store(join(root, "fixture.sqlite"));
try {
  const binding = store.createGrant("demo", "codex").bindingId;
  const insert = store.db.prepare("INSERT INTO messages VALUES(?,?,?,?)");
  const interaction = store.db.prepare(
    "INSERT INTO interactions VALUES(?,?,?)",
  );
  const size = (thing: unknown) => Buffer.byteLength(JSON.stringify(thing));
  store.db.exec("BEGIN");
  for (let j = 0; j < 1000; j++)
    interaction.run(
      binding,
      String(j),
      JSON.stringify({
        kind: "approval",
        requestId: String(j),
        state: "resolved",
        expiresAt: 1,
        title: "Review",
        detail: "x".repeat(1040),
      }),
    );
  store.db.exec("COMMIT");
  let i = 0;
  for (const total of [200, 1000, 10000]) {
    store.db.exec("BEGIN");
    for (; i < total; i++)
      insert.run(
        binding,
        String(i),
        JSON.stringify({
          id: String(i),
          createdAt: i + 1,
          role: "assistant",
          text: body + i,
          state: "accepted",
        }),
        i + 1,
      );
    store.db.exec("COMMIT");
    const initial = store.live(binding);
    store.acceptEvent(binding, "stream-" + total, {
      type: "message",
      messageId: String(i - 1),
      text: body + "changed",
      final: false,
    });
    const full = await bench("v1." + total + ".bytes", () =>
      size(store.snapshot(binding)),
    );
    await bench("initial." + total + ".bytes", () => size(store.live(binding)));
    const delta = await bench("delta." + total + ".bytes", () =>
      size(store.live(binding, undefined, initial.cursor, initial.sync!.epoch)),
    );
    assert.ok(delta < full * 0.01);
  }
  // A file-backed lock with in-memory LocalStorage stand-in. No Raycast IPC.
  const drafts = new Map([["draft", "fixture"]]);
  await bench("draft.lockAndRead.bytes", () =>
    withDraftLock(root, "target", async () => drafts.get("draft")!.length),
  );
  for (const length of [512, MAX_IMAGE_BYTES]) {
    const path = join(root, String(length));
    writeFileSync(path, Buffer.alloc(length), { mode: 0o600 });
    const allocated = await bench(
      "file." + length + ".allocated",
      async () => (await bytesAt(path, true)).buffer.byteLength,
    );
    assert.equal(allocated, length + 1);
  }
} finally {
  store.close();
  rmSync(root, { recursive: true, force: true });
}
