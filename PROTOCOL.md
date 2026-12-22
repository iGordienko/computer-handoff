# Input handoff · semantic draft 1.0

## Motivation

A delayed click can land on a different screen after a person takes over. A new click can be computed from a screen that is gone. A lost reply can turn a retry into a second click. Treat control changes and command identity separately.

## Authority and ordering

The trusted host binds the authenticated tenant, session, client and role. A client cannot self-declare human status. Agree on a compatible version and check capabilities separately. Watching alone confers no input rights.

Within one session there is at most one current input owner. A human can preempt an agent. An agent cannot displace an active human. Change the generation monotonically when ownership changes or lapses. Renew only for the current authorized owner. Reject revoked clients. A reconnect reads current state and does not restore an obsolete grant.

Enforce authority at admission and again at the executor. Before acknowledging takeover, establish a barrier at the actual effect boundary that excludes older generations, including queued work. If the executor cannot establish it, do not report a successful takeover. This cannot undo effects that have already happened.

## Delivery and uncertainty

Within a tenant and session identify an attempt by client, generation and sequence. Bind that identity to the action. After permission checks, consult retained receipts before admitting new effects. For a known identical attempt return its result or pending. A changed action under the same retained identity is a conflict. For a new attempt require current ownership and a strictly increasing sequence in the current generation. Atomically reserve the identity against concurrent duplicates and validate ownership when advancing the sequence. Never infer permission to execute from a missing receipt.

Applied means the executor accepted the effect, not that an external business transaction succeeded. If delivery is uncertain, block re-execution. Report pending while a delayed executor can still act. After closing that possibility, report unknown if no outcome can be proven. Reconcile from independent observation before deciding on a new action. Retain the ledger and ownership state durably if claiming recovery across process loss.

## The view a command was computed from

Optional, declared by the executor as the `observation` capability.

A generation says who may write. It does not say that the writer looked again. An agent granted input anew holds a current generation and can still send a new action computed from what it saw before a person used the screen. A screen can also change with no change of owner.

The current owner may ask what the application shows and receive an opaque reference together with that content, both taken from one state. A command may name the reference it was computed from. The host refuses a reference issued before an ownership change, or to another tenant, session or client. The executor refuses, in the same step as the effect, a reference whose view no longer holds, including one it never issued. When in doubt it refuses. The refusal is `stale_observation`: observe again and send a new command under a new sequence. An executor without the capability refuses a command naming a view as `unsupported`; it never applies it unchecked. A receipt answers a retry of an applied command whatever has happened to the view since. A changed reference under a retained identity is a conflict.

A client that sends no reference gets no protection from this rule. A host may therefore require one from agents and answer `observation_required` otherwise. A person's input follows a live view and is not affected.

A timestamp or a maximum age was rejected: a screen can change within any window and stay valid far longer. An executor that cannot test a view atomically with its input must not declare the capability.

## Portable trace

Start with an empty document and an agent holding generation 1. In handoff.json, takeover acquires human input, release gives it up, grant gives the agent input again, and observe keeps a reference under a name. Other rows append text on successful execution only; `on` names the reference the command was computed from. Compare each result and document exactly. Replayed denotes an applied receipt with its replay flag set. This trace assumes retained receipts and unchanged permissions.

This draft defines behavior only. Authentication, encoding, transport and video negotiation belong to separate bindings. Require independent implementations and fault tests before claiming interoperability.
