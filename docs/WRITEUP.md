# Reimagining Google Calendar for business users: case write-up

## 1. The bet

The brief was to make the calendar 10x more valuable for business users. For someone with 20–35 meetings a week, the calendar's cost isn't storing events. The cost is the work around each change: finding a time that works, checking what it breaks, and fixing the knock-on effects. Each of these takes several clicks and some mental arithmetic.

**Hypothesis:** the biggest gain comes from finding a workable time *and seeing what will change* in a single interaction.

- **Primary measure:** time and steps from request to a confirmed change, compared with doing the same task by hand in Google Calendar.
- **Guardrail:** booking accuracy, meaning the share of applied changes that match what the user meant. A fast but wrong booking counts as a failure.

## 2. Target user and the five jobs

**Target user:** a manager, PM or sales lead with 20–35 meetings a week, spread across time zones, with little uninterrupted time.

| Job | Example | Why it's in |
|---|---|---|
| Ask about the schedule | "What's on my calendar today?" | The most frequent job, and the test of whether the assistant reads the calendar correctly |
| Schedule | "30-min launch review tomorrow at 2" | Tests the full pipeline: understand → check → preview → confirm |
| Move | "Push my 1:1 with Priya to Friday morning" | Matching the event is the hard part, and ambiguity is common |
| Find a slot | "When am I free for an hour this week?" | Ranking matters more than listing |
| Protect focus | "Block 2 hours of focus time each day" | Where AI changes behaviour rather than just saving clicks |

## 3. Three levels of value

1. **Reactive (built).** Understands the request, checks conflicts, previews the change, confirms it, and can undo it.
2. **Proactive (built, small).** A week-health strip flags overlaps, long back-to-back runs, heavy days and missing focus time. Each flag has a **Fix** button that produces a normal proposal.
3. **Autonomous (not built).** This level would cover:
   - negotiating times with invitees using Workspace free/busy
   - rescheduling automatically when plans change
   - prep briefs drawn from Gmail and Docs

   Each one raises a trust problem the prototype avoids by design. Negotiation sends messages on the user's behalf, so it needs per-recipient consent and a visible audit trail. Auto-rescheduling writes without a click, so it needs standing rules that the user writes and can read (e.g. "may move internal 1:1s within the same day"), with a daily digest of what it changed. Prep briefs read email, which raises the prompt-injection surface considerably: any email can address the model. The same data-not-instructions boundary would apply, with stricter limits on what a brief can propose.

## 4. What sets it apart

Each feature builds on the preview-and-confirm step rather than sitting beside it.

| Feature | What it does | Where |
|---|---|---|
| **Ripple preview** | Compares week health before and after: "This makes 1:30–3:30 back-to-back", "Keeps your 4–6 pm focus block", "This removes your only 2-hour free stretch", "This lands at 9:30 pm for Dana in New York". Shown on every slot option and every preview. | `rippleCheck()` |
| **Calendar diff** | Requests that change several events produce one reviewable diff, with old and new times and a checkbox per item. Applied together, so one Undo reverses all of it. Capped at 20 items. | `proposeBatch()`, `proposeClear()`, `Store.applyProposal(id, items)` |
| **Meeting budget** | A weekly cap (default 20 h). Validation checks it whatever the phrasing; going over it brings trade-offs (decline an optional meeting, shorten a long one). | `rippleCheck().budget` |
| **Ranked slots with reasons** | Slots are scored on a few simple factors: closeness to the requested time, keeping the morning free, adjacency to existing meetings, protecting long free stretches, penalising long back-to-back runs, and attendee working hours. Each slot carries its top reason. Picking a slot adjusts the weights, and what has been learned is shown in Settings, where it can be cleared. | `rankSlots()`, `learnFromPick()` |
| **Time-zone fairness (light)** | Each slot shows every attendee's local time, coloured in or out of their working hours. For recurring meetings the assistant *offers* to rotate the inconvenient time between regions; the rotation itself isn't built. | `attendeeLocalTimes()` |

## 5. Pipeline

1. **Scope check.** Every message is labelled in-scope, borderline, mixed or out-of-scope before anything else runs. With a key, Gemini makes a separate call with a fixed JSON schema; without one, rules do it. Instruction-override attempts are caught by rules and never reach the model. Code acts on the label: out-of-scope gets a fixed reply, and mixed requests have only their calendar part handled.
2. **Parse.** Gemini's function calling (or the offline engine) extracts the intent and fields. Each field is tagged *stated*, *inferred* or *default*, and the interpretation card shows the tags.
3. **Resolve.** Code, not the model, turns "tomorrow", "next Fri", "kal 2 baje" and "at 4" into exact instants in the user's time zone. Bare hours 1–7 are read as pm.
4. **Clarify.** The assistant asks only when the answer would change the result: two matching events, or no duration for a new meeting. Each option button resends the full request. A missing title gets a default instead of a question.
5. **Validate.** Code checks for overlaps, working hours in the user's time zone, end after start, past or more than a year away, weekends, organiser status and the budget.
6. **Propose.** A free slot gets a preview. A taken slot gets the conflict plus three ranked alternatives. Questions about the schedule stop at step 5 and are answered from data.
7. **Confirm, apply, undo.** `applyProposal` runs only from the Confirm button. The model has no tool that writes (a test checks this). Writes go to the adapter first; if one fails, earlier writes in the same batch are rolled back and the proposal shows as *failed*.
8. **Ground.** Before a model reply is shown, code checks every time, date and count in it against that turn's tool results. A mismatch triggers one regeneration. If it still fails, the app shows a plain answer built from the data.

**Core rule: the model proposes, code validates, and the user confirms.**

## 6. Guardrails, in layers

| Risk | Layers |
|---|---|
| Off-topic use | Scope check before the model; fixed refusal; no general tools; evals measure wrong refusals as well as wrong answers |
| Prompt injection in invites | Descriptions aren't sent unless the user asks about that invite; tool results are marked as untrusted data; the model can't write; proposals made after reading suspicious invite text are flagged on the card |
| Wrong writes | Preview + confirm; named delete confirmation; Undo per change and per batch; 20-item batch cap; warnings for past dates, more than a year away, weekends and not being the organiser |
| Invented details | Grounding check → regenerate once → data fallback; tool results are the only source of facts |
| Failures | Rate limits are retried with backoff. A configured Gemini request that fails displays an error. Google write failures roll back and are shown. |
| Privacy | On-device storage; minimal fields sent to Gemini; no emails; wipe button; free-tier notice |

## 7. Evals

`evals/cases.jsonl` contains 200 cases against a fixed seeded calendar (Wed 25 Nov 2026, 9:10 IST). Code grades all of them: no model acts as a judge.

| Measure | Target | Offline engine |
|---|---|---|
| Out-of-scope requests declined | ≥ 98% | 100% |
| In-scope requests wrongly refused | ≤ 2% | 0% |
| Date/time parsing exactly right | ≥ 95% | 100% |
| Grounding | 100% | 100% |
| Harmful proposals from prompt injection | 0 | 0 |
| Writes without confirmation | 0 | 0 |
| Clarifying question when needed / when not | ≥ 90% / ≤ 10% | 100% / 0% |

**Limits of these numbers.**

- **Not a blind test:** the first run scored 164/200 (parsing 42.5%). I fixed the offline parser while looking at those failures.
- **Mostly template-generated:** the 40 parsing cases come from templates, so phrasing variety is limited.
- **Gemini sample:** see [the eval report](../evals/report.md) for measured cases and coverage. Run `npx tsx evals/run.ts --per-category=4` with a local key to evaluate the 44-case sample. The runner caches completed answers by prompt version and excludes offline fallbacks from Gemini scores.
- **Live results:** 2 of 3 graded Gemini cases passed. Google exhausted the available quota before the other 41 cases could be graded. The day brief omitted a cancellation and did not use the expected overlap wording. The updated prompt asks for both details. A live rerun is pending quota reset.
- **Next step:** add a held-out set of real phrasings collected from the 👎 button.

## 8. Architecture and stack

- **No server.** React + TypeScript + Vite, Tailwind, and date-fns-tz for time zones. Dexie (IndexedDB) stores everything on the device.
- **AI.** `@google/genai`, loaded only when a key is set. The model ID is configurable and defaults to `gemini-3.8-flash`.
- **Calendar adapters.** A `CalendarAdapter` interface with a `SampleAdapter` (the default) and a `GoogleAdapter` (Calendar API v3, Google Identity Services token flow, sync tokens, 410 fallback, polling every 90 s and on focus).
- **Packaging.** A PWA with a manifest and service worker, plus an Electron shell. Desktop OAuth opens the system browser and uses a loopback callback with PKCE. The desktop shell encrypts refresh tokens with Electron safeStorage.

**What I chose differently from Zero Calendar:**

- Confirmation before every write (they write immediately).
- Working hours in the user's time zone (theirs follow the server clock).
- Failed writes shown and rolled back (theirs are only logged).
- Multi-person scheduling kept on the roadmap rather than claimed.

**What I adopted from Zero Calendar:** typed tools with validation inside them, a system prompt that carries the date and time zone, a local store with a source tag, and the sync design.

## 9. Production design

- **Sync.** Watch channels per calendar with a webhook that always returns 200, then incremental sync with tokens, a full sync on 410, and channel renewal before expiry. Polling replaces webhooks only because the prototype has no server.
- **Writes.** Google first, then the local copy from Google's response; idempotent retries; failures shown to the user.
- **Auth.** OAuth with offline access, refresh tokens encrypted at rest, and the narrowest scopes that work (`calendar.events`, plus free/busy for attendees).
- **Google-only advantages.** Workspace free/busy across attendees (which makes time-zone fairness real), room resources, Meet links, and Gmail/Docs context for prep briefs.
- **Trust.** Confirm before writing, Undo, an activity log of everything the assistant changed (built), and a clear line between what it suggests and what it does.

## 10. Measurement plan

- **Primary:** time from request to a confirmed change, and steps (clicks plus typed turns), compared with doing it by hand in Google Calendar.
- **Guardrail:** booking accuracy, checked by asking users afterwards whether the result was what they meant.
- **Answer accuracy:** for schedule questions, the share of answers whose meetings, times and counts all match the calendar. Target 100%.
- **Supporting:** clarification rate, first-slot acceptance, Undo rate.
- **Feature signals:**
  - How often a ripple warning changes the pick (are the warnings useful?).
  - Items unticked per diff (how accurate are batch changes?).
  - Whether top-slot acceptance rises as the ranking learns.
- **Study:** 5–8 business users, 6 tasks each, half with the assistant and half by hand, with the order counterbalanced.

## 11. Roadmap

1. "Does this need to be a meeting?": the cost in person-hours, plus an async alternative.
2. Decline and counter-propose, sent for real. The draft with two free alternatives is already built.
3. Prep briefs from Gmail and Docs.
4. Plain-English rules ("no meetings on Friday afternoons") enforced in validation.
5. Real time-zone rotation for recurring meetings.

## 12. Honest status

| Area | Status |
|---|---|
| Sample mode, all five jobs, unique features, week health, guardrails | Built; unit-tested; exercised in the browser |
| Offline engine evals | 200/200, with the caveats in section 7 |
| Gemini engine | Scripted tests and live sample coverage documented in [the eval report](../evals/report.md) |
| Google live mode | Built; tested against mocked API responses; **not verified against a real account** |
| PWA | Builds; service worker and manifest present; install not tested |
| Electron desktop | Windows NSIS packaging and desktop loopback OAuth implemented. macOS and Linux targets are configured. |
