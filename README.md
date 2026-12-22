# Computer Handoff · experimental Computer SDK

What happens if a human takes control while an agent is retrying a lost reply?

Run `bun demo.ts` with Bun 1.4 or compatible. No installation, account, model, display or network needed. Run `bun test` to exercise the host and adapter suite. The example uses a virtual text document. It never controls your desktop.

The agent types A and loses its reply. A person takes over. A delayed B must fail, requesting the receipt for A must not type it twice, and changing its payload must fail. The person types D. The final document must be AD.

Start with [the semantic protocol](PROTOCOL.md) and [the portable example](handoff.json). A port can check its own observable output against this example. The example is a test vector, not a network encoding.

The TypeScript entry point is src/index.ts. Implement EnvironmentAdapter, then run runConformance with a fresh subject and a document reader. Inspect every skipped case. Test the final write boundary under delay and disconnection. A passing simulation does not establish hardware support.

Scope: draft 1.0 core, reference environment and in-memory store only. No authentication, screen stream, device agents, persistent database or remote transport. Use trusted callers and synthetic inputs only. Do not rely on process memory for recovery after a crash.
