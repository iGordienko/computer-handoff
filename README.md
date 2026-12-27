# Computer Handoff

**You grab the mouse. Your AI agent's last click is still in flight. Does it land?**

![An agent's late input is refused after a person takes control](assets/demo.gif)

Computer-use agents share a screen with people. Sooner or later you take over in the middle of a task, and three nasty things can happen:

- 👻 **Ghost input.** A delayed command lands *after* you took control, on a screen that has already changed.
- 🔁 **Double input.** The reply got lost, the agent retries, and the form is submitted twice.
- 🤷 **"Probably done."** The connection died halfway. Nobody knows whether it happened, so somebody guesses.

Computer Handoff is a small **protocol and TypeScript core** that gives each of them a definite answer.

## See it in 10 seconds

You need [Bun](https://bun.sh) 1.4+. Nothing to install, no model, no API key, and it never touches your real desktop.

```sh
git clone https://github.com/iGordienko/computer-handoff && cd computer-handoff
bun demo.ts
```

```text
agent 1 applied A               the agent types A, its reply gets lost
Human took control 2            you take over
agent 2 stale_generation A      its late B is refused
agent 1 replayed A              its retry gets the old receipt, nothing is typed
agent 1 duplicate_conflict A    same command id with new text: refused
person 1 applied AD             you type D
Human released control          you hand control back
Agent has control again 4
agent 1 stale_observation AD    a NEW command from its old view of the screen: refused
agent 2 applied ADE             it looks again, then types E
```

(The explanations on the right are added here.)

## Four ideas

**1. Control has a number.** Every change of owner raises the *generation*. A command carries the generation it was issued under. Old number, no effect. A person can preempt an agent; an agent cannot displace an active person.

**2. It is checked twice.** Once when the command is accepted, and again at the last moment before it takes effect. A command that was already queued when you took over is stopped there.

**3. Every command leaves a receipt.** A retry returns the recorded result instead of acting again. If the outcome cannot be known, the answer is an honest `unknown`, and the command is not blindly repeated.

**4. A command can name what the agent saw.** `host.observe` returns a reference to the current view. A command that carries it is refused once control has changed hands or the screen has changed, even though the agent's generation is current. It is the optional `observation` capability; `requireObservation` makes agents send the reference. See [the protocol](PROTOCOL.md#the-view-a-command-was-computed-from).

## Use it

```ts
import { ComputerHost, MemorySessionStore, ReferenceEnvironment } from "./src/index.ts";

const host = new ComputerHost({
  store: new MemorySessionStore(),
  adapter: new ReferenceEnvironment(), // your environment goes here
  digestKey: "demo-only",
});
const session = { tenantId: "demo", sessionId: "s1" };
const versions = { min: { major: 1, minor: 0 }, max: { major: 1, minor: 0 } };

await host.create({ ...session, profileId: "p1" });
await host.attach({ ...session, clientId: "agent", versions });
await host.attach({ ...session, clientId: "person", versions });

const agent = await host.acquireInput({ ...session, clientId: "agent", kind: "agent" });
if (!agent.ok) throw new Error(agent.reason);
await host.acquireInput({ ...session, clientId: "person", kind: "human" }); // takeover

const late = await host.submit({
  ...session, clientId: "agent", generation: agent.generation, seq: 1,
  action: { type: "text", text: "too late" },
});
console.log(late); // rejected: stale_generation
```

**Bring your own environment.** Implement [`EnvironmentAdapter`](src/adapter.ts) for a browser, a container, a VM or a desktop, then run `runConformance` against it: 25 scenarios covering late commands, stale views, duplicates, lost executors, restores and tenant isolation. The suite is itself tested against 10 deliberately broken adapters. Look at every skipped scenario, too.

**Bring your own language.** The rules are in [PROTOCOL.md](PROTOCOL.md), and [handoff.json](handoff.json) is a portable test vector. A port in Python, Go or Rust can check itself against it.

## What happens if you switch apps?

You give an agent control of an editor and then switch to a viewer. Even if
both apps have permission, the editor's input lease stays with the editor.
The viewer can supply a fresh observation without inheriting that lease.

Try `bun test src/attended.test.ts` for the two-app case and a working
example of a local text field with a stop control. The optional
[attended extension](PROTOCOL.md#attended-device-input-draft-11) exposes
`attachDevice` and `localControls` for a cooperating view. It also provides
desktop launcher discovery and callbacks for paired mobile inventories.
Your integration supplies trusted permissions, focus changes and local
takeover events. No global input driver is installed.

## Where it stands

This is a **draft**, published early to get the rules challenged.

| Works today | Not here yet |
| --- | --- |
| Takeover, transfer, leases, stale-view refusal | Drivers for a real mouse and keyboard |
| Receipts, retries, `unknown` outcomes | Durable storage (the included store is in memory) |
| Adapter conformance suite | Authentication and network transport |
| [Browser probe](REMOTE.md) with three scripted clients | Screen video |

Two things to know before building on it. A takeover cannot undo what already happened. And the stale-view rule protects only a command that names its view, on an environment that can test the view in the same step as the input; the reference environment does, a real driver has to earn it.

Do not use it to protect a real desktop yet.

## Try to break it

The most valuable contribution is a sequence of events that gets a stale or duplicate input through. [Open an issue](https://github.com/iGordienko/computer-handoff/issues) with it, or with an adapter or port you want to build.

If you have ever wrestled an agent for your own mouse, a ⭐ helps others find this.

Apache-2.0 · by [Igor Gordienko](https://github.com/iGordienko)
