# Validation script and report

How a session proves that an issue works, from the first draft to the final report. Part of the [specification](spec.md).

## 1. Lifecycle

The validation script is **one comment on the issue**. It starts as a script and is edited, item by item, until it becomes the report. GitHub's edit history keeps every version.

| Stage | What happens to the comment |
|---|---|
| **planning** | Draft from the acceptance criteria: only *what must be proven*. |
| **review** | Detailed from the diff: steps, expected results, what to observe. **The script is reviewed together with the pull request; review only ends when both are approved.** |
| **validation** | The validation session checks the environment, runs the AI items, then guides the person through the manual items while watching the system. Each item gets a result and evidence. |
| **done** | The filled script is the report. The stage moves to done only when the rules in §5 are met. |

## 2. Sections

1. **Environment** — build/version, firmware, connected hardware, configuration. The AI checks the real environment against it and only starts the tests when it matches.
2. **AI items (🤖)** — run by the AI alone, before calling the person.
3. **Guided items (👤🤖 and 👤)** — run by the person, one at a time, guided in the chat.
4. **Regression around the change** — two or three items from the affected area that are not in the acceptance criteria but could have broken.
5. **Out of reach** — what cannot be validated here (missing hardware, a customer's scenario, a product decision) and who has to be called.
6. **Anomalies** — what the companion saw during the session, even outside the item under test (§4).
7. **Summary** — counts per result, accepted skips, issues opened.

## 3. Item format

```
V3 — Device reconnects after unplugging USB          (criterion 2)
Who:       👤🤖 person runs, AI observes
Requires:  build ≥ 1.4.2, device plugged in, app open
Steps:     1. Unplug the device  2. Wait 5 s  3. Plug it back
Expected:  device shows "Connected" again within 3 s
AI watches: "Device connected" log line; device state through the API; exceptions in the period
Result:    ✅ proven · 2.1 s · log 14:32:07
```

**Who runs it**

| Mark | Meaning |
|---|---|
| 🤖 | The AI runs and checks it alone (API calls, logs, tests, device reads). |
| 👤🤖 | The person runs it; the AI observes and collects evidence. |
| 👤 | Only the person can see the result (screen, lights, feel). |

**Result**

| Mark | Meaning |
|---|---|
| ✅ **proven** | The AI saw the evidence (log line, state, number). |
| ✅ **declared** | The person says it works; the AI had no way to check. Counts as validated, but is shown apart in the report. |
| ❌ **failed** | Expected result not reached. Links to the fix or to a new issue. |
| ⏭️ **skipped** | Not run, with the reason. |

When the AI *could* collect evidence for an item, it does: "declared" is for what the AI cannot observe, not a shortcut.

## 4. The companion

During the whole validation session the AI watches the system, not only the current item: logs, errors, reconnections, memory and CPU, device events.

- **Observe and warn:** anything unexpected is reported in the chat right away, even if the item under test passed, and recorded under Anomalies.
- **Act with the person's ok:** the AI may propose an action (collect a dump, restart a service, read a device, rerun an item) and only runs it after the person agrees.
- **Check that the test happened:** for 👤🤖 items the AI confirms the step from its side effects (e.g. the unplug shows up in the log). If nothing shows up, it says so before accepting the result.

## 5. Rules for done

- Any ❌ blocks done.
- A ⏭️ passes only if the person explicitly accepts it; the comment records the reason and who accepted (e.g. "no device of this model available — accepted by @user").
- ✅ declared counts as validated.
- Items under Out of reach follow the same rule as ⏭️.

## 6. What the project provides

This document defines the format and the protocol. Each project says **how** to observe and act: which logs to read, which API to call, which device tools to use, which performance checks apply. In practice that lives in the project's own agent instructions or skills.
