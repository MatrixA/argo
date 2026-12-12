# Argo state machines

Read the [glossary](../CONTEXT.md) first. A connection, an Agent turn, a decision and a local draft can change independently. For example, a healthy event stream may report an idle Agent whose last delivery is still uncertain. Check every guard before enabling an action and check again at the mutation boundary.

## Bridge path

```mermaid
stateDiagram-v2
    [*] --> Validating
    Validating --> Syncing: identity matches
    Validating --> Invalid: profile changed
    Syncing --> Live: snapshot applied and subscribed
    Live --> Stale: stream or refresh failed
    Stale --> Syncing: reconnect or retry
    Live --> Invalid: revoked
    state Live {
        [*] --> Connecting
        Connecting --> Ready: runtime ready
        Ready --> Busy: dispatch
        Busy --> Waiting: needs input
        Waiting --> Busy: Agent resumes
        Busy --> Ready: completion and ready
        Waiting --> Ready: ready and no outstanding work
    }
```

```mermaid
stateDiagram-v2
    Draft --> Marked: persist attempt
    Marked --> Draft: rejected and absence verified
    Marked --> Check: missing HTTP result
    Check --> Marked: explicit retry of original ID
    Check --> Recorded: matching message found
    Marked --> Recorded: Bridge accepted
    Recorded --> Queued
    Queued --> Dispatched: ready and queue open
    Dispatched --> Submitted
    Submitted --> Accepted
    Dispatched --> Accepted
    Dispatched --> Unknown: lost connection
    Submitted --> Unknown
    Accepted --> Unknown
    Accepted --> Completed
    Accepted --> Failed
    Unknown --> Completed: matching completion
    Unknown --> Failed: matching error
    Unknown --> Checked: human reconciles queue
```

The second diagram follows a typical delivery. A correlated result can also arrive before either receipt. Dispatched is the command's durable state. The v1 message remains queued until the first receipt or result. Checked releases the queue without rewriting the uncertain message.

| Current state | Input and guard | Next state and effects | Recovery or forbidden transition |
| --- | --- | --- | --- |
| No profile or Recent | Choose a source or load a saved reference | Validate file, credential identity and signed endpoint when pinned | Do not substitute a default profile for a different saved target |
| Validating | Pinned target | Restore only that draft in parallel, subscribe after verification | Identity mismatch blocks contact with that binding. A transient failure keeps Recent |
| Syncing | First load succeeds | Publish snapshot, open one stream per verified identity and address in this command runtime | An aborted owner cannot install a late response |
| Live | Event after applied cursor | Raise received cursor, coalesce streams, advance applied cursor on successful read | Retry a failed read even without another event. Heartbeats extend the inactivity deadline |
| Live or stale | Disconnect, invalid cursor or service restart | Mark existing content stale, reload before resubscription | A stale view may edit drafts. Reconnect cannot authorize mutations against a different identity |
| Live | Missing or revoked binding | Block sending, verify absence with a fresh list before forgetting a matching Recent | Authentication failure does not prove absence |
| Any subscription | Last reader leaves | Cancel timers, release resource and close the last stream | Sibling views keep their subscriptions |
| Connecting | Exact runtime registers and reports ready, busy or waiting | Publish current Agent state and capabilities | Wrong native session or runtime requires a new binding |
| Ready | Send capability, live binding, no uncertain message | Enqueue once, dispatch only with runtime ready and no in-flight message | A matching retry returns the existing message. Different content with that ID is rejected |
| Busy or waiting | New message with open queue | Enqueue for a later turn. An answer or interrupt can pass waiting sends | A completed prompt cannot dispatch its successor while the Agent still reports busy or waiting |
| Queued | Eligible command selected | Commit dispatch and in-flight marker together before socket write | Failed transaction leaves both unchanged. Never retry dispatched work automatically |
| Dispatched or submitted | Receipt identifies active command and matches any supplied message ID | Advance to submitted, accepted, failed or unknown | Reject stale, mismatched and backwards receipts. A failed delivery releases the slot |
| Streaming | Same assistant ID and compatible turn and parent | Replace the text, keep creation order. Final closes this reply | Ignore late partials, changed associations and attempts to rewrite a final reply |
| Outstanding | Matching completion or error | Record completed or failed, clear matching slot. Wait for runtime readiness | Unrelated completion cannot clear a different slot |
| Outstanding | Disconnect, restart, uncertain receipt or premature ready | Mark unknown and block subsequent sends | A later busy or waiting event cannot reopen the queue |
| Unknown | Correlated completion or human confirmation with Agent ready | Apply result to its own message or explicitly release only that slot | Do not fabricate a result or replay. A late result after reconciliation cannot affect a newer turn |
| Error or offline | Agent recovers | Re-evaluate runtime, queue and capabilities independently | Connection health alone never unlocks an unknown delivery |

The Connector persists outbound events in insertion order. It admits at most 32 unacknowledged events to a connection. ACK removes only a sent ID and makes room for another event. A reconnect resets the send cursor and replays remaining **events** with their original IDs. The Bridge deduplicates them. This does not retry an Agent command.

## Decisions and terminal input

```mermaid
stateDiagram-v2
    Pending --> Reviewing
    Reviewing --> Pending: cancel
    Reviewing --> Expired: time or identity invalid
    Reviewing --> Submitting: fresh parameters match
    Submitting --> Submitted: acknowledged
    Submitting --> Inspect: unknown outcome
    Submitted --> Resolved: Agent confirms
    Pending --> Resolved: handled elsewhere
    Pending --> Expired: deadline
```

| Current state | Input and guard | Next state and effects | Recovery or forbidden transition |
| --- | --- | --- | --- |
| Pending | Open request | Review exact parameters, generation, capabilities and Bridge time | Never approve from a list title or history |
| Reviewing | Deadline, changed request, resolution or lost connection | Disable submission and show cause | Reopen the current request. A failed preflight sent no decision |
| Reviewing | User confirms and fresh read still matches | Mark submitting, POST once. Bridge records submitted and queues the answer atomically | Ignore duplicate activation and late navigation after the review closes |
| Submitting | Failure after POST may have reached server | Keep uncertain review locked and inspect original Agent | No automatic retry. Fresh reads and server-side pending checks still apply |
| Pending or submitted | Resolution or service recovery | Resolved or expired, available via history | A repeated notification never reopens a decision |
| Terminal connecting | Exact socket, host, owning core and terminal match | Subscribe, take one observation and pin foreground program | Missing target or replacement invalidates the old review |
| Observing | Read in progress and another event arrives | Mark dirty, immediately perform one serialized follow-up read | Stable idle reads back off. Pause automatic reads while covered or mutating |
| Idle or done | Task submitted | Recheck destination, program, status and current capture | Working preserves a local draft. Blocked opens separate prompt controls. Unreported input needs explicit review |
| Blocked | Reviewed response or single key | Revalidate the exact screen immediately before input | Changed prompt, process or lifecycle requires a new review |
| Preflight | Storage available and no outstanding marker | Save exact attempt under the target lock before remote effects | On write failure send nothing |
| Uploading | Upload confirmed | Persist remote path, recheck program and screen, then mark sending | Upload alone does not imply input. If interrupted, report whether upload was confirmed |
| Sending | Positive HC response | Compare draft, remove matching marker, observe output | Acknowledgement of input does not prove completion |
| Sending | Known pre-write rejection | Keep draft and release attempt | Ambiguous failures keep the attempt across reopening. Inspect the original terminal before acknowledgement |
| Uncertain input | User verifies current output and exact attempt | Remove that marker only | Acknowledge never sends input, repeats upload or cancels running work |

## Draft and reading

| Current state | Input and guard | Next state and effects | Recovery or forbidden transition |
| --- | --- | --- | --- |
| Restoring | Local reference matches | Load text, image and unresolved attempt under their exact key | Invalid storage blocks destructive edits |
| Editing | Text changes | Reflect immediately, collapse queued saves, advance revision on persistence | Failed persistence keeps edits visible and blocks unsafe sending |
| Editing | Attach, replace or remove image | Check current attachment and retained bytes before saving | An uncertain upload keeps its original image. Do not replace another view's newer attachment |
| Sending | Another edit arrives | Keep the new revision and original attempt independently | Completion checks ID, revision, text and image before clearing. Editing back to the same text still counts as a new revision |
| Awaiting HTTP | Explicit status check | Match generation, ID, role, text and image metadata | Missing proof preserves the original retry ID. Explicit retry reuses it, never a new ID |
| Opening | First snapshot or generation change | Select latest reply, otherwise latest message or empty state | Drop old selection, history and follow intent across generations |
| Following | Own prompt inserted, then matching replies | Select the prompt while waiting, then the latest related reply | Ignore callbacks acknowledging programmatic selection. Unrelated replies cannot steal focus |
| Following | Select history | Stop following and display a latest-reply shortcut | Background refresh keeps selection and loaded pages |
| Manual | Jump to latest or send again | Jump once or follow the new turn | Split and full-width reading use the same selection |

## Verification map

| Constraint | Executable coverage |
| --- | --- |
| Dispatch atomicity, late receipts, premature ready, restart and manual reconciliation | `test/recovery.test.ts` |
| Delta continuity, searchable history, scoped lookup and v1 compatibility | `test/live.test.ts`, `test/images.test.ts` |
| ACK gaps, cursor reset, replay and row ID reuse | `test/outbox.test.ts` |
| Subscription sharing, retry, old connection cancellation and delayed draft saves | `extensions/raycast/src/feed.test.ts`, `hooks.test.ts`, `draft-lock.test.ts` |
| Request freshness, expiry, Recent, reading, action labels and 200-message cache | `extensions/raycast/src/core.test.ts` |
| Terminal replacement, observation, input, attachment recovery and attribution | `extensions/raycast/src/herdr*.test.ts`, `images.test.ts`, `screenshot.test.ts` |

See [performance measurements](performance.md) for reproduction commands and the boundary of the desktop checks.
