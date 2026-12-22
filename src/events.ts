// Author: Igor Gordienko
// The event log of one session: what a client that lost its connection reads to catch up, and the only way it learns that it cannot.
// Bounded (nature: memory) and never silent about it: a client that asks for something already dropped, or from another incarnation of the host,
// is told `gap` and rebuilds from the state in the attach answer (test coverage: «shown N of M» — truncation is stated, not hidden).
import type { SessionEvent, SessionEventBody } from "./contract.ts";

export type Replay = { kind: "events"; events: SessionEvent[] } | { kind: "gap"; reason: "dropped" | "other_incarnation" | "ahead_of_head"; oldestSeq: number };

export class EventLog {
  private events: SessionEvent[] = [];
  private next = 1;
  /** Identifies this incarnation of the log. After a host restart the numbers begin again, and a stale cursor must not match them by accident. */
  readonly logId: string;

  constructor(private readonly maxEvents: number, private readonly now: () => number, logId: string) {
    this.logId = logId;
  }

  append(body: SessionEventBody): SessionEvent {
    const ev = { ...body, seq: this.next++, at: this.now() } as SessionEvent;
    this.events.push(ev);
    if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents);
    return ev;
  }

  get head(): number {
    return this.next - 1;
  }

  /** Events after `lastSeq`, each exactly once and in order, or an explicit gap. `cursor` null = a first attach: nothing to replay. */
  since(cursor: { logId: string; lastSeq: number } | null): Replay {
    if (!cursor) return { kind: "events", events: [] };
    if (cursor.logId !== this.logId) return { kind: "gap", reason: "other_incarnation", oldestSeq: this.events[0]?.seq ?? this.next };
    if (cursor.lastSeq > this.head) return { kind: "gap", reason: "ahead_of_head", oldestSeq: this.events[0]?.seq ?? this.next };
    const oldest = this.events[0]?.seq ?? this.next;
    if (cursor.lastSeq + 1 < oldest) return { kind: "gap", reason: "dropped", oldestSeq: oldest };
    return { kind: "events", events: this.events.filter((e) => e.seq > cursor.lastSeq) };
  }
}
