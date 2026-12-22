// Author: Igor Gordienko
import { rig, R, text } from "./src/harness.ts";
import trace from "./handoff.json";
const session = await rig();
if (await session.join("agent", "agent") !== 1) throw Error("Unexpected initial generation");
const views = new Map<string, string>();
for (const step of trace) {
  if (step.takeover !== undefined) {
    const generation = await session.join(step.takeover, "human");
    if (generation !== step.expectGeneration) throw Error("Takeover failed");
    console.log("Human took control", generation);
    continue;
  }
  if (step.release !== undefined) {
    const released = await session.host.releaseInput({ ...R, clientId: step.release, generation: step.generation });
    if (!released.ok) throw Error("Release failed");
    console.log("Human released control");
    continue;
  }
  if (step.grant !== undefined) {
    const generation = await session.join(step.grant, "agent");
    if (generation !== step.expectGeneration) throw Error("Grant failed");
    console.log("Agent has control again", generation);
    continue;
  }
  if (step.observe !== undefined) {
    const seen = await session.host.observe({ ...R, clientId: step.client, generation: step.generation });
    if (!seen.ok) throw Error(seen.reason);
    views.set(step.observe, seen.observation);
    continue;
  }
  const reply = await session.host.submit({ ...R, clientId: step.client, generation: step.generation, seq: step.seq, action: text(step.text), ...(step.on === undefined ? {} : { observation: views.get(step.on) }) });
  const result = reply.status === "rejected" ? reply.reason :
    reply.status === "applied" && reply.replayed ? "replayed" : reply.status;
  const document = session.env.document(R);
  console.log(step.client, step.seq, result, document);
  if (result !== step.expect || document !== step.document) throw Error(JSON.stringify(step));
}
