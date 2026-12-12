import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { startBridge } from "../packages/bridge/src/server.js";
import { secret } from "../packages/bridge/src/store.js";
import { Hub, HubError } from "../extensions/raycast/src/core.js";
import type { AgentEvent } from "../packages/shared/src/protocol.js";

async function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "argo-sync-"));
  const token = secret();
  const bridge = await startBridge({
    database: join(root, "db.sqlite"),
    token,
    port: 0,
  });
  const client = new Hub({ url: bridge.url, token });
  t.after(async () => {
    client.close();
    await bridge.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { store } = bridge;
  const grant = store.createGrant("example", "codex");
  const b = grant.bindingId;
  const g = store.register(b, {
    version: 1,
    type: "register",
    nativeSessionId: "native",
    runtimeId: "runtime",
    cwd: "/fixture",
    machine: "local",
    capabilities: {
      send: true,
      streaming: true,
      interrupt: false,
      questions: true,
      approvals: true,
    },
  });
  let id = 0;
  const emit = (e: AgentEvent) => store.acceptEvent(b, String(++id), e);
  emit({ type: "status", status: "ready" });
  return { store, b, g, emit, client, bridge, grant };
}

test("live snapshots converge with v1 and force full refresh on epoch or cursor mismatch", async (t) => {
  const { store, b, g, emit, client } = await fixture(t);
  for (let i = 0; i < 201; i++)
    emit({
      type: "message",
      messageId: "m" + i,
      text: "example",
      final: false,
    });
  const full = await client.snapshot(b);
  assert.equal(full.sync, undefined);
  const first = await client.snapshot(b, undefined, null);
  assert.deepEqual(first.messages, full.messages);
  assert.ok(first.sync?.epoch);
  emit({ type: "message", messageId: "m200", text: "streaming", final: false });
  emit({ type: "message", messageId: "m200", text: "final", final: true });
  const raw = store.live(b, undefined, first.cursor, first.sync.epoch);
  assert.equal(raw.messages.length, 1);
  assert.equal(raw.sync?.from, first.cursor);
  assert.equal(
    store.live(b, undefined, first.cursor, "stale").messages.length,
    200,
  );
  assert.equal(
    store.live(b, undefined, first.cursor + 100, first.sync.epoch).messages
      .length,
    200,
  );
  const second = await client.snapshot(b, undefined, first);
  assert.equal(second.messages[0], first.messages[0]);
  assert.deepEqual(second.messages, store.snapshot(b).messages);
  assert.equal(second.hasMore, true);
  store.enqueue(b, g, "next", "hello");
  const command = store.nextCommand(b)!;
  emit({ type: "receipt", commandId: command.commandId, state: "accepted" });
  const third = await client.snapshot(b, undefined, second);
  assert.deepEqual(third.messages, store.snapshot(b).messages);
  store.disconnect(b);
  const lost = await client.snapshot(b, undefined, third);
  assert.equal(lost.session.uncertainMessageId, "next");
  assert.equal(lost.messages.at(-1)?.state, "unknown");
  assert.equal((await client.lookup(b, "next")).message?.state, "unknown");
  assert.equal((await client.lookup(b, "unused")).message, null);
  await assert.rejects(
    async () => client.lookup(b, "../messages"),
    /Invalid|expected/i,
  );
});

test("history is paged and searchable, active decisions remain live and scoped", async (t) => {
  const { store, b, emit, g, client, bridge, grant } = await fixture(t);
  for (let i = 0; i < 44; i++)
    emit({
      type: "interaction",
      interaction: {
        requestId: "answer:" + i,
        kind: "approval",
        title: "Request " + i,
        detail: "fixture " + i,
        expiresAt: i < 42 ? 1 : Date.now() + 60_000,
      },
    });
  store.answer(b, g, "answer:43", { decision: "deny" });
  const page = await client.snapshot(b, undefined, null);
  assert.equal(page.sync?.historyCount, 42);
  assert.deepEqual(
    page.interactions.map((i) => i.state),
    ["pending", "submitted"],
  );
  const older = await client.history(b, "");
  assert.equal(older.interactions.length, 20);
  assert.equal(older.interactions[0]?.requestId, "answer:41");
  const more = await client.history(b, "", older.next);
  assert.equal(more.interactions.length, 20);
  assert.equal(more.interactions[0]?.requestId, "answer:21");
  assert.equal((await client.history(b, "FiXtUrE 0")).interactions.length, 1);
  emit({ type: "interactionResolved", requestId: "answer:43" });
  const live = await client.snapshot(b, undefined, page);
  assert.equal(live.interactions.length, 1);
  assert.equal(live.sync?.historyCount, 43);
  const scoped = new Hub({ url: bridge.url, token: grant.token });
  await assert.rejects(
    scoped.history(b, ""),
    (e: unknown) => e instanceof HubError && e.status === 401,
  );
  await assert.rejects(
    scoped.lookup(b, "abc"),
    (e: unknown) => e instanceof HubError && e.status === 401,
  );
  scoped.close();
  store.revoke(b);
  await assert.rejects(client.history(b, ""), HubError);
  await assert.rejects(client.lookup(b, "abc"), HubError);
});

test("delta includes just changed request bodies, prunes resolutions, and acks only the POST cursor", async (t) => {
  const { store, b, g, emit, client } = await fixture(t);
  const request = (requestId: string) =>
    emit({
      type: "interaction",
      interaction: {
        requestId,
        kind: "approval",
        title: "Fixture",
        detail: "long".repeat(1000),
        expiresAt: Date.now() + 30000,
      },
    });
  request("one");
  request("two");
  const initial = await client.snapshot(b, undefined, null);
  store.answer(b, g, "one", { decision: "deny" });
  request("three");
  emit({ type: "interactionResolved", requestId: "two" });
  const raw = store.live(b, undefined, initial.cursor, initial.sync!.epoch);
  assert.deepEqual(
    raw.interactions.map((r) => r.requestId),
    ["one", "three"],
  );
  const next = await client.snapshot(b, undefined, initial);
  assert.deepEqual(next.interactions, store.live(b).interactions);
  const cursor = await client.mutate(b, "/messages", {
    messageId: "new",
    generation: g,
    text: "prompt",
  });
  assert.equal(cursor, store.cursor());
  const patch = store.live(b, undefined, next.cursor, next.sync!.epoch);
  assert.deepEqual(patch.interactions, []);
  assert.deepEqual(patch.sync?.activeIds, ["one", "three"]);
  const final = await client.snapshot(b, undefined, next);
  assert.equal(final.interactions[0], next.interactions[0]);
  assert.deepEqual(final.messages, store.snapshot(b).messages);
});

test("updates beyond the live page remain available to a history reader", async (t) => {
  const { b, emit, client } = await fixture(t);
  for (let i = 0; i < 202; i++)
    emit({ type: "message", messageId: "m" + i, text: "body", final: false });
  const page = await client.snapshot(b, undefined, null);
  emit({ type: "message", messageId: "m1", text: "updated", final: true });
  emit({ type: "message", messageId: "new", text: "newest", final: true });
  const fresh = await client.snapshot(b, undefined, page);
  assert.equal(fresh.messages.length, 200);
  assert.equal(fresh.messages[0]!.id, "m3");
  assert.deepEqual(
    fresh.outsidePage?.map((m) => m.id),
    ["m1", "m2"],
  );
  assert.equal(fresh.outsidePage?.[0]?.text, "updated");
});

test("Bridge with no live capability can serve a new client from unchanged v1 snapshots", async (t) => {
  const { store, b, emit, grant } = await fixture(t);
  emit({ type: "message", messageId: "old", text: "legacy", final: true });
  const { createServer } = await import("node:http");
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url!);
    res.end(JSON.stringify(store.snapshot(b)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const hub = new Hub({
    url: "http://127.0.0.1:" + address.port,
    token: grant.token,
  });
  t.after(() => {
    hub.close();
    server.close();
  });
  const first = await hub.snapshot(b, undefined, null);
  const second = await hub.snapshot(b, undefined, first);
  assert.equal(first.sync, undefined);
  assert.deepEqual(first, second);
  assert.equal(hits.length, 2);
  assert.ok(hits.every((url) => url.endsWith("?view=live")));
});
