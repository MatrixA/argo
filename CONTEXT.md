# Argo

Argo lets someone continue an existing Agent session or interact with a specific Herdr terminal from Raycast. In either case the original program owns the work and its outcome.

## Language

### Destination

**Bridge** is the authority for an Agent's bindings, messages, requests and delivery outcomes. A port is only one way to reach it.

**Connector** is the participant attached to an existing Agent runtime. It receives commands and reports events to the Bridge.

**Binding** is the link between one Bridge and one existing Agent session. A display name or working directory can describe many bindings.

**Generation** identifies the lifetime of a binding that a user reviewed. A decision made against an earlier generation cannot transfer to its replacement.

**Herdr target** identifies the exact terminal, its owning core and the host core that routes to it. The foreground program can change within that terminal.

**Recent** is a reference to the last selected destination. Opening it never chooses an alternative destination for an old draft.

### Conversation

**Draft** is editable local text and its optional image for a specific destination. A terminal task, a prompt answer and literal terminal input have separate drafts.

**Attempt** is a particular intent to send specific text and an optional image. The user can edit the next draft while an attempt is unsettled.

**Turn** is the Agent's work on one message. A turn can generate multiple replies and can pause for a decision.

**Interaction** is an approval or question owned by the Agent. Submission records a decision and resolution confirms that the Agent handled it.

**Uncertain delivery** means Argo cannot tell whether the original program received or completed the work. Only inspecting that destination can justify unlocking the queue.

**Reconciliation** releases a queue after the user has checked the original Agent. The uncertain message keeps its recorded outcome.

**Follow** means that the reader is waiting for replies belonging to one send. Selecting history ends that intent.

**Capture** is one observation of a terminal screen or an explicitly selected image. Terminal output can be attributed to a task only when the observations support that attribution.
