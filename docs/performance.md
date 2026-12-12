# Conversation performance and acceptance

Measured on macOS with Node 26.5 on 2026-12-12. The fixtures use a private temporary database, loopback transport and synthetic text. Results describe the named phases. Model inference, SSH and the time Raycast takes to draw a frame are outside these timings.

## Reproduce

From the repository root after installing dependencies, run the following commands.

```sh
npm run bench
npm run soak -- 1800
npm test
npm run test --workspace extensions/raycast
npm run typecheck
node scripts/sync-raycast-protocol.mjs --check
npm run build --workspace extensions/raycast -- --output "$PWD/dist/raycast"
npm run smoke
```

The benchmark emits JSON lines. Time is in milliseconds and the last part of each name specifies the unit of its value. It warms up three times, then takes 60 samples per case or 20 for a full backlog. RSS is process-wide, including the fixture and previous cases. Use the separate soak run to assess sustained memory use.

## Local measurements

| Phase | p50 ms | p95 ms | Work per sample |
| --- | ---: | ---: | ---: |
| Format all visible messages | 15.5003 | 15.9788 | 200 Markdown parses |
| Check unchanged rows | 0.0080 | 0.0488 | 0 parses |
| Replace one streaming reply | 0.0886 | 0.1068 | 1 parse |
| SQLite scan after each append | 106.45 | 113.27 | 500,500 returned rows |
| Windowed send including ACK drain | 5.15 | 5.71 | 1,000 returned rows |
| Private draft lock and in-memory read | 0.2000 | 0.2678 | 7 draft bytes |
| Read private metadata | 0.0452 | 0.0592 | 513 bytes allocated |
| Read maximum private image | 0.3215 | 1.1618 | 4,194,305 bytes allocated |

The Markdown workload contains about 2 KiB per row. One update avoids 99.5% of the parses and measured about 150× faster at p95 for formatting. The component regression also drives 80 edits, checks the selected ID and counts parses while reading and switching width. The 16 ms key-to-screen target still needs a native frame trace.

The backlog comparison uses the same in-memory SQLite table with 1,000 pushes before ACKs. The reference reruns the old ordered query after each insert. The production outbox seeks beyond its last row, sends at most 32 unacknowledged IDs and drains after ACKs. It read 500.5× fewer rows and took about 19.8× less time at p95. The row-count ratio for this pattern is (N + 1) / 2. It says nothing about speedups when network or durable writes dominate.

The file reader reserves one extra byte to detect growth during a read. For a 512-byte record the previous allocation was 4,194,305 bytes. A 4 MiB file still requires its full buffer. These are byte-reader measurements, excluding upload and encoding.

## Bridge data

Each database includes 1,000 historical approvals. Each row below measures snapshot preparation and JSON encoding in the store, excluding authentication and HTTP. The initial page is limited to 200 messages at every history depth. The incremental read follows one changed reply. Each cell shows p50 / p95 in ms followed by uncompressed bytes.

| Stored messages | Default v1 | Live first page | Live change |
| ---: | ---: | ---: | ---: |
| 200 | 1.818 / 2.123 · 1,565,387 | 0.647 / 0.768 · 425,586 | 0.013 / 0.015 · 2,665 |
| 1,000 | 1.798 / 2.032 · 1,565,715 | 0.630 / 0.773 · 425,914 | 0.014 / 0.015 · 2,666 |
| 10,000 | 1.794 / 2.068 · 1,566,314 | 0.668 / 0.719 · 426,513 | 0.015 / 0.028 · 2,668 |

At 200 messages the first page is 72.8% smaller and a routine change is 99.83% smaller. New or changed active requests and long replies increase payloads. Full replacement is intentional on epoch mismatch, missing change records, older cursors or 200 distinct changed messages. The in-memory invalidation index holds at most 1,000 entries.

The extension opts in with `view=live`. A response without `sync` uses legacy behavior. A supported response provides `epoch` and `cursor` for subsequent `since` reads. Only a matching `sync.from` may be merged. The ordered active ID list removes expired or resolved requests even when the bodies are omitted. History uses a separate read-only POST search with pages of 20. Exact message lookup is generation checked. Existing snapshot, SSE, WebSocket and attachment clients retain their original interfaces. The extension keeps the native conversation in memory only.

## Transport and stability

The 1,801-second soak exercised a real Connector, isolated Bridge and production Hub subscription. A second reader joined and left each cycle. It emitted a new 2 KiB revision about every 195 ms and finalized a reply every tenth revision.

- 9,107 revisions produced 9,106 distinct visible revisions in 9,107 reads including initialization. One intermediate revision was superseded before observation. The final text matched and no read failed.
- Emission to the client listener measured 6.34 ms p50 and 15.65 ms p95 for observed revisions. This ends before Raycast painting. A burst regression also feeds 1,000 synchronous invalidations and a completion, checking one follow-up read and no redundant post-submit read.
- Samples recorded one watch owner and three timeout handles throughout. Heap varied from 17.5 to 24.8 MiB, RSS from 61.1 to 90.1 MiB, ending at 64.2 MiB. No sustained growth appeared. This is a transport soak, with no full desktop or remote Agent load.
- The long run began before the final query cache, request-delta, full-queue and cleanup changes. A second run on the updated code lasted 91 seconds. It observed all 457 revisions in 458 reads, with one watch owner, zero failures and a 9.64 ms p95.

## Desktop acceptance

A separate development extension with its own LocalStorage, a private Bridge and an isolated Herdr 0.1.18 core were used. The synthetic Agent fixture included more than 200 messages. The fixture used no user conversation or real model and left theme settings unchanged. A separate distribution build wrote to the default local Argo extension directory. The commands above specify an isolated output path to avoid that side effect.

- In the light Raycast interface, Enter submitted a test prompt exactly once. Real window testing exposed an automatic selection callback for the newly inserted user message. The corrected view selects that prompt while waiting, then the correlated streaming reply. Arrow navigation kept an earlier message selected through completion. ⌘J returned to the latest reply and ⌘⇧F toggled full-width reading.
- Recent reopened a saved draft. Stopping the fixture Bridge preserved the draft and exposed reconnect. A development-only probe repeated target lookup and mount of the actual draft hook 30 times against Raycast LocalStorage. p50 was 6.02 ms and p95 was 9.21 ms. This excludes process launch, network verification and native frame rendering. The development log warned about redundant renders during testing, which included a probe that repeatedly mounted an identical static detail. The log does not isolate the cause. These timings do not establish cold-launch p95.
- A separate Python terminal under the isolated core used the [OSC 7501 fixture format](https://github.com/memset0/herdr-fleet/blob/main/HC_API.md#status-osc-7501) to report idle, working and done. It logged one input through the HC client and one distinct input through Raycast. The working view offered local drafting. The completed view followed the matching reply. A controlled observer test measures the initial capture reduction from two reads to one and immediate catch-up when a read overlaps an event.
- Dark appearance, a live Codex runtime, actual remote SSH latency and a 30-minute desktop memory trace remain unmeasured. Storage failure, image replacement, unknown decisions, old Bridge responses, reordered receipts, terminal replacement and multiple readers are covered by automated fixtures.

See [state machines and recovery](state-machines.md) for test locations.
