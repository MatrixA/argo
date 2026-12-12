import type { AgentEvent, Message, Status } from "../../shared/src/protocol.js";

type Receipt = Extract<AgentEvent, { type: "receipt" }>["state"];
type Queue =
  | { kind: "blocked"; reason: "offline" | "unavailable" | "unknown" }
  | { kind: "enqueue" }
  | { kind: "dispatch" };

export function queueState(
  online: boolean,
  status: Status,
  runtime: Status | undefined,
  inFlight?: Message,
): Queue {
  if (!online) return { kind: "blocked", reason: "offline" };
  if (inFlight?.state === "unknown")
    return { kind: "blocked", reason: "unknown" };
  if (!["ready", "busy", "waiting"].includes(status))
    return { kind: "blocked", reason: "unavailable" };
  return !inFlight && status === "ready" && runtime === "ready"
    ? { kind: "dispatch" }
    : { kind: "enqueue" };
}

// Only a correlated completion (or explicit reconciliation) may release uncertain work.
export function acceptReceipt(state: Message["state"], next: Receipt): boolean {
  switch (state) {
    case "queued":
      return true;
    case "submitted":
      return next !== "submitted";
    case "accepted":
      return next === "unknown" || next === "failed";
    default:
      return false;
  }
}
