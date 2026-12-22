# Browser handoff probe

Install Bun, playwright-core and its matching Chromium. Run bun remote.mjs with PLAYWRIGHT_CORE pointing at the installed Playwright Core index.mjs and PLAYWRIGHT_BROWSERS_PATH set to its browser cache if needed.

Three scripted clients send HTTP requests over loopback. The target is a synthetic textarea in Chromium. A delayed write is held at the executor until the human has taken control. The output must be AHB after takeover, replay, return and local stop. A viewer can read the field and cannot write.

This is an isolated test. Never expose the listener. It uses a simulated clock, in-memory state, ephemeral capabilities and a cooperative page. It does not provide OS input, screen video, network pairing, real model inference or voice.

## Proposed comparison
Run matched tasks from identical initial conditions on the same Mac and Windows hardware, alternating order. Use synthetic data. Include editing a document, changing a spreadsheet, correcting a spoken instruction mid-task and guiding a person without taking control. Verify final files independently. Record product versions, mode, success, elapsed time including retries, first useful action, interventions, and cost per success. Report failures and unsupported tasks separately. Never reward a shortcut that skips confirmation.

Test remote handoff separately with two physical devices. Disconnect during an input, reconnect, interrupt locally, revoke access, and try to resume an old session. A stale effect after confirmed takeover or disclosure during private input fails safety regardless of speed.
