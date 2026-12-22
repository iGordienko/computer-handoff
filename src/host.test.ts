// Author: Igor Gordienko
import { defineHostScenarios } from "./host-scenarios.ts";
import { MemorySessionStore } from "./store.ts";
defineHostScenarios("memory", ledgerLimit => new MemorySessionStore({ledgerLimit}));
