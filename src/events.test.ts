// Author: Igor Gordienko
// The event log is bounded and says so (test coverage: truncation is stated, never silent).
import { expect, test } from "bun:test";
import { EventLog } from "./events.ts";

const frame = (wanted: boolean) => ({ type: "frame_demand", wanted }) as const;

test("a bounded log drops the oldest and reports it as a gap", () => {
  const log = new EventLog(2, () => 0, "L");
  for (let i = 0; i < 5; i++) log.append(frame(i % 2 === 0));
  expect(log.head).toBe(5);
  expect(log.since({ logId: "L", lastSeq: 1 })).toEqual({ kind: "gap", reason: "dropped", oldestSeq: 4 });
  const ok = log.since({ logId: "L", lastSeq: 3 });
  expect(ok.kind === "events" && ok.events.map((e) => e.seq)).toEqual([4, 5]);
});

test("a first attach has nothing to replay", () => {
  expect(new EventLog(2, () => 0, "L").since(null)).toEqual({ kind: "events", events: [] });
});
