// Author: Igor Gordienko
import { rig, R, text } from "./src/harness.ts";
import trace from "./handoff.json";
const session = await rig();
if (await session.join("agent", "agent") !== 1) throw Error("Unexpected initial generation");
for (const step of trace) {
  if (step.takeover !== undefined) {
    const generation = await session.join(step.takeover, "human");
    if (generation !== step.expectGeneration) throw Error("Takeover failed");
    console.log("Human took control", generation);
    continue;
  }
  const reply = await session.send(step.client, step.generation, step.seq, text(step.text));
  const result = reply.status === "rejected" ? reply.reason :
    reply.status === "applied" && reply.replayed ? "replayed" : reply.status;
  const document = session.env.document(R);
  console.log(step.client, step.seq, result, document);
  if (result !== step.expect || document !== step.document) throw Error(JSON.stringify(step));
}
