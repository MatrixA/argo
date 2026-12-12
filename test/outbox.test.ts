import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Outbox } from "../packages/connector/src/outbox.js";

test("outbox bounds its window, drains once, survives a gap, replay and rowid reuse", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE outbox(id TEXT PRIMARY KEY,data TEXT)");
  let queue = new Outbox(db);
  const sent: string[] = [];
  const drain = () => queue.flush((id) => sent.push(id));
  for (let i = 0; i < 1000; i++) {
    queue.append(String(i), "fixture");
    drain();
  }
  assert.equal(sent.length, 32);
  queue.acknowledge("999");
  for (let i = 1; i < 1000; i++) {
    queue.acknowledge(String(i));
    drain();
  }
  assert.deepEqual(
    sent,
    Array.from({ length: 1000 }, (_, i) => String(i)),
  );
  queue.append("new", "after tail ACK");
  drain();
  assert.equal(sent.at(-1), "new");
  queue.reset();
  drain();
  assert.deepEqual(sent.slice(-2), ["0", "new"]);
  queue.acknowledge("0");
  queue = new Outbox(db);
  drain();
  assert.equal(sent.length, 1004);
  queue.acknowledge("new");
  assert.equal(db.prepare("SELECT count(*) AS n FROM outbox").get()?.n, 0);
});

test("a saturated durable outbox leaves room to restore status only after a real ACK", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE outbox(id TEXT PRIMARY KEY,data TEXT)");
  const outbox = new Outbox(db);
  for (let i = 0; i < 10000; i++) outbox.append(String(i), "event");
  assert.equal(outbox.full, true);
  assert.throws(() => outbox.append("extra", "status"), /full/);
  outbox.flush(() => {});
  outbox.acknowledge("9999");
  assert.equal(outbox.full, true);
  outbox.acknowledge("0");
  assert.equal(outbox.full, false);
  outbox.append("restore", "status");
  assert.equal(outbox.full, true);
});
