// Isolated transport stress test. No model, user endpoint or installed Raycast command.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { startBridge } from "../packages/bridge/src/server.js";
import { secret } from "../packages/bridge/src/store.js";
import { Connection } from "../packages/connector/src/connection.js";
import { Hub } from "../extensions/raycast/src/core.js";
import { subscribeHub } from "../extensions/raycast/src/feed.js";
import type { Snapshot } from "../extensions/raycast/src/protocol.js";

const root = mkdtempSync(join(tmpdir(), "argo-soak-"));
const token = secret();
const bridge = await startBridge({
  database: join(root, "test.sqlite"),
  token,
  port: 0,
});
const grant = bridge.store.createGrant("synthetic", "codex");
const connector = new Connection(
  { version: 1, ...grant, adapter: "codex", url: bridge.url },
  join(root, "outbox.sqlite"),
);
let watches = 0,
  reads = 0,
  bytes = 0,
  observed = 0,
  failures = 0;
const durations: number[] = [];
class Probe extends Hub {
  override watch(...args: Parameters<Hub["watch"]>) {
    watches++;
    return super.watch(...args);
  }
  override async snapshot(...args: Parameters<Hub["snapshot"]>) {
    reads++;
    return super.snapshot(...args);
  }
}
let last: Snapshot | undefined;
let running = true;
const started = new Map<string, number>();
const listen = () =>
  subscribeHub(
    "fixture",
    bridge.url,
    () => new Probe({ url: bridge.url, token }),
    grant.bindingId,
    (state) => {
      if (state.error) failures++;
      if (!state.snapshot || last === state.snapshot) return;
      last = state.snapshot;
      const message = last.messages.at(-1);
      const at = message && started.get(message.text);
      if (at && message) {
        observed++;
        durations.push(performance.now() - at);
        bytes += message.text.length;
        started.delete(message.text);
      }
    },
  );
const run = async () => {
  connector.start({
    nativeSessionId: "fixture",
    runtimeId: "fixture",
    machine: "fixture",
    cwd: "/fixture",
    capabilities: {
      send: true,
      streaming: true,
      interrupt: false,
      approvals: false,
      questions: false,
    },
    async handle() {},
    async close() {},
  });
  connector.emit({ type: "status", status: "ready" });
  await connector.ready();
  const feed = listen();
  await feed.ready;
  const begin = performance.now();
  const seconds = Number(process.argv[2] ?? 1800);
  let ticks = 0;
  function report() {
    const sorted = [...durations].sort((a, b) => a - b);
    const memory = process.memoryUsage();
    console.log(
      JSON.stringify({
        seconds: Math.round((performance.now() - begin) / 1000),
        ticks,
        watches,
        reads,
        observed,
        failures,
        p50: sorted[Math.floor(sorted.length * 0.5)],
        p95: sorted[Math.floor(sorted.length * 0.95)],
        rss: memory.rss,
        heap: memory.heapUsed,
        timers: process.getActiveResourcesInfo().filter((k) => k === "Timeout")
          .length,
      }),
    );
  }
  try {
    while (running && performance.now() - begin < seconds * 1000) {
      const temp = listen();
      const text = String(ticks) + "x".repeat(2000);
      if (started.size > 50) started.clear();
      started.set(text, performance.now());
      connector.emit({
        type: "message",
        messageId: "m" + Math.floor(ticks / 10),
        text,
        final: ticks % 10 === 9,
      });
      ticks++;
      await wait(195);
      temp.release();
      if (ticks % 150 === 0) report();
    }
    await wait(500);
    report();
    assert.equal(watches, 1);
    assert.equal(failures, 0);
    assert.ok(bytes > 0 && observed >= ticks * 0.95);
    assert.equal(
      last?.messages.at(-1)?.text,
      String(ticks - 1) + "x".repeat(2000),
    );
  } finally {
    feed.release();
  }
};
process.on("SIGTERM", () => {
  running = false;
});
try {
  await run();
} finally {
  await connector.close();
  await bridge.close();
  rmSync(root, { recursive: true, force: true });
}
