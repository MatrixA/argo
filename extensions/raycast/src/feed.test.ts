import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { Hub } from "./core.js";
import type { Snapshot, BridgeEvent } from "./protocol.js";
import { subscribeHub } from "./feed.js";

class Probe extends Hub {
  reads = 0;
  watches = 0;
  closed = 0;
  cursor = 1;
  fail = false;
  change?: (event: BridgeEvent) => void;
  constructor() {
    super({ url: "http://127.0.0.1:5000", token: "t".repeat(64) });
  }
  override async sessions() {
    return { sessions: [], cursor: this.cursor };
  }
  override async snapshot() {
    this.reads++;
    if (this.fail) throw new Error("transient");
    return { cursor: this.cursor } as Snapshot;
  }
  override async watch(...args: Parameters<Hub["watch"]>) {
    this.watches++;
    this.change = args[2];
    args[4]("live");
  }
  override close() {
    this.closed++;
    super.close();
  }
  emit(type = "message") {
    this.change!({ bindingId: "target", cursor: ++this.cursor, type, createdAt: Date.now() });
  }
}
test("two views and catalogue share one stream, merge bursts, skip redundant POST refresh and release leases", async (t) => {
  const a = new Probe(),
    b = new Probe();
  const open = (p: Probe, key: string, id?: string) =>
    subscribeHub(
      key,
      "endpoint",
      () => p,
      id,
      () => {},
    );
  const first = open(a, "one", "target"),
    second = open(a, "one", "target"),
    catalogue = open(a, "one"),
    other = open(b, "two", "target");
  const leases = [first, second, catalogue, other];
  t.after(() => leases.forEach((l) => l.release()));
  await Promise.all(leases.map((l) => l.ready));
  assert.equal(a.watches, 1);
  assert.equal(a.reads, 1);
  assert.equal(b.watches, 1);
  for (let i = 0; i < 1000; i++) a.emit();
  a.emit("completed");
  await wait(100);
  assert.equal(a.reads, 2);
  await first.refresh(a.cursor);
  assert.equal(a.reads, 2);
  assert.equal(b.reads, 1);
  first.release();
  second.release();
  assert.equal(a.closed, 0);
  catalogue.release();
  assert.equal(a.closed, 1);
  assert.equal(b.closed, 0);
});
test("a failed read retries without another SSE invalidation", async (t) => {
  const a = new Probe();
  let applied = -1;
  const lease = subscribeHub(
    "retry",
    "endpoint",
    () => a,
    "target",
    (state) => {
      applied = state.snapshot?.cursor ?? -1;
    },
  );
  t.after(() => lease.release());
  await lease.ready;
  a.fail = true;
  a.emit("completed");
  await wait(60);
  assert.equal(applied, 1);
  a.fail = false;
  await wait(1100);
  assert.equal(applied, 2);
  assert.equal(a.reads, 3);
});
