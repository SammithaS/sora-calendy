# Sora Calendly AI

A calendar for people who spend their week in meetings. You type what you want: "Schedule a 30-minute launch review tomorrow at 2", "Clear my Friday afternoon", "What's on today?". The assistant checks your calendar and shows a preview of the change, including its knock-on effects. **Nothing changes until you click Confirm**, and every change can be undone.

## Run it

```powershell
npm install
```

```powershell
npm run dev
```

Open http://localhost:5173. The app starts in **sample mode**, with a seeded week generated relative to today. Gemini always runs through a server route that holds the key, so browsers never see it. Locally, the Vite dev server reads `GEMINI_API_KEY` (and optional `GEMINI_MODEL`) from `.env.local`. On Vercel, set them as environment variables (see *Gemini on Vercel* below). Settings shows which engine is active; there is no key field. Without a server key, the app uses the offline engine.

| Command | What it does |
|---|---|
| `npm run dev` | Dev server |
| `npm test` | Vitest suite covering calendar tools, assistant guardrails, Google sync and invitations, and signed webhook notifications |
| `npm run eval` | 200-case eval against the seeded fixture → `evals/report.md`. Exits non-zero if a threshold is missed. Set `GEMINI_API_KEY` to evaluate Gemini instead of the offline engine. |
| `npm run build` | Production build into `dist/` (installable PWA) |

## Architecture

Sora is a React app that runs in the browser, plus four small server routes on Vercel. All secrets (the Gemini key, the Google client secret, refresh tokens) stay on the server. The browser only gets short-lived Google access tokens, kept in memory.

```mermaid
flowchart TB
  subgraph Browser["Browser: React app"]
    direction LR
    UI["Chat · week grid<br/>preview cards · Settings"]
    Assistant["Assistant<br/>scope check → engine<br/>→ grounding check"]
    Store["Calendar tools + event store<br/>proposals · Confirm · Undo"]
    Adapter["Calendar adapter<br/>sample week or Google"]
    UI --> Assistant --> Store --> Adapter
  end

  subgraph Vercel["Vercel server routes: hold all secrets"]
    direction LR
    GeminiAPI["/api/gemini<br/>adds Gemini key"]
    AuthAPI["/api/google-auth<br/>sign-in · silent token refresh"]
    ClientAPI["/api/google-client<br/>admin saves OAuth pair"]
    PushAPI["/api/calendar-push<br/>change notifications"]
  end

  Redis[("Upstash Redis<br/>encrypted OAuth pair and refresh tokens<br/>change markers · rate limits")]

  subgraph Google["Google"]
    direction LR
    GeminiModel["Gemini API"]
    OAuth["OAuth sign-in"]
    CalendarAPI["Calendar API v3"]
    MeetAPI["Meet API"]
  end

  Assistant -- "prompts" --> GeminiAPI --> GeminiModel
  UI -- "Connect / Admin setup" --> AuthAPI
  UI -.-> ClientAPI
  AuthAPI <--> OAuth
  Adapter -- "short-lived token" --> AuthAPI
  Adapter == "read and write events" ==> CalendarAPI
  Assistant -. "transcripts" .-> MeetAPI
  CalendarAPI -- "event changed" --> PushAPI
  Vercel <--> Redis
```

### From a request to a calendar change

The model can read the calendar and suggest changes, but it has no way to write. Only the **Confirm** button applies a change.

```mermaid
flowchart TD
  A["You type a request"] --> B{"Scope check:<br/>is it about your calendar?"}
  B -- "No" --> X["Fixed reply:<br/>I can only help with your calendar"]
  B -- "Yes" --> C["Gemini, through /api/gemini<br/>(offline engine if Gemini isn't set up)"]
  C --> D["Calendar tools read events<br/>and check conflicts, working hours, budget"]
  D --> E["Proposal + preview<br/>ripple effects, ghost on the grid"]
  E --> F{"Grounding check:<br/>every time and count matches the data?"}
  F -- "No" --> G["Regenerate once,<br/>else show plain facts"]
  F -- "Yes" --> H["Reply with preview card"]
  G --> H
  H --> I{"You click Confirm?"}
  I -- "No" --> J["Nothing changes"]
  I -- "Yes" --> K["Write to Google Calendar first"]
  K -- "Google accepts" --> L["Update the app, offer Undo"]
  K -- "Google rejects" --> M["Show as failed,<br/>app left unchanged"]
```

## Live mode (Google Calendar)

1. In Google Cloud Console, create a project and enable the **Google Calendar API**. In Google Auth Platform, set the audience to **External**, keep publishing status at **Testing**, add your account as a test user, and add the `https://www.googleapis.com/auth/calendar.events` scope under **Data Access**.
2. Create a **Web application** OAuth client. Add `https://sora-calendy.vercel.app` under **Authorized JavaScript origins** and `https://sora-calendy.vercel.app/api/google-auth?action=callback` under **Authorized redirect URIs**. For local popup testing, also add the exact local origin you use. The admin enters the public client ID under **Settings → Admin setup** after connecting Redis.
3. In Vercel, set the Production variables listed below and redeploy. Testers click **Connect Google Calendar** and approve access in Google’s prompt. While the Google Cloud app is in **Testing**, add each tester’s account under **Test users**.

The app requests the `calendar.events` scope and calls Calendar API v3 directly from the browser. On connection it loads the current week, from Monday at midnight through the next Monday at midnight in the app's time zone. The week controls load the selected week on demand. The current week refreshes every five minutes while visible and when the window regains focus after a minute. Week navigation doesn't call Gemini. Calendar chat and Meet transcript lookup can load their wider calendar context on demand. Each write goes to Google first, and the local copy is replaced with Google's version. A rejected write shows as **failed** and the local copy is left untouched.

Live mode syncs your primary calendar. The week grid shows all-day entries above timed events and excludes them from meeting hours and availability calculations. Move all-day entries in Google Calendar. To invite people, enter comma-separated addresses in the new meeting's preview and click **Confirm & send invites**. Google Calendar sends the invitations. Undo sends the cancellation. Moves currently suppress attendee updates.

### Hosted sign-in and silent sync

In Vercel → Project → Settings → Environment Variables, add these server-only values to **Production** and redeploy.

- `SESSION_SECRET` is at least 32 random bytes encoded in base64. It protects the saved Google credentials and browser sessions. Changing it expires sessions and requires removing and re-adding the saved pair.
- `GOOGLE_SETUP_KEY` is a separate value of exactly 32 random bytes encoded in base64. Give it only to the admin who should be able to add credentials.

Generate each value privately by running `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"` separately. Enter the matching Google client ID and secret in **Settings → Calendar → Admin** on the live site.

The server requires the Upstash Redis credentials from **Storage**. The hosted app uses authorization code OAuth with PKCE. The server stores encrypted refresh tokens and uses a scoped HttpOnly cookie to recognize the browser session. The browser receives short-lived access tokens in memory. **Disconnect Google** revokes the grant and clears the session. Local testing still uses the Google popup, and Google Meet transcript consent remains separate.

The hosted prototype’s browser session lasts up to seven days. Google also expires refresh tokens after seven days for External apps in Testing that request Calendar access. Testers reconnect when the session expires. See [Google’s OAuth token lifetime guidance](https://developers.google.com/identity/protocols/oauth2#expiration).

Each browser profile uses one connected Google account. **Switch Google account** replaces the active connection after successful consent and clears the previous account’s events, chat and activity from Sora. Live calendar data stays in memory, and scheduling preferences are saved in the browser.

| Live test with a real Google account | Status |
|---|---|
| Connect and confirm the first full sync | Not verified |
| Reload and confirm sync resumes without another popup | Not verified |
| Leave the session for more than an hour and confirm silent sync | Not verified |
| Disconnect and confirm the next visit asks to connect | Not verified |
| Create, move, delete, and Undo a test change in Google Calendar | Not verified |
| Edit an event in Google Calendar and confirm it appears on focus or within five minutes while the tab is visible | Not verified |
| Ask calendar questions and confirm the live reply says Gemini and passes grounding | Not verified |

### Gemini on Vercel

1. In Vercel → Project → Settings → Environment Variables (Production), add `GEMINI_API_KEY` with your Google AI Studio key. Optionally add `GEMINI_MODEL` (default `gemini-3.5-flash-lite`).
2. Redeploy. Settings → AI engine should then show **Gemini · <model> (key kept on the server)**.

`api/gemini.ts` forwards only `generateContent` calls for that model, only from the site's own pages, with a size limit. When Upstash Redis is connected it also limits each address to 30 requests per minute. Keys saved in the old Settings field are wiped from browsers on their next visit.

### Admin setup on Vercel

The shared Google OAuth pair is encrypted in Upstash Redis.

1. In Vercel → Project → **Storage**, connect Upstash Redis. Sora supports the Vercel integration’s `KV_REST_API_URL` and `KV_REST_API_TOKEN` as well as `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. Add the two server values above and deploy.
2. In the live site’s **Settings → Calendar → Admin** tab, enter the setup key and the ID and secret from the same Google Cloud Web OAuth client. Click **Save credentials**.
3. After saving, both fields are masked and disabled. The **User** tab unlocks and users can click **Connect Google Calendar**.
4. The admin or anyone with a current Google Calendar connection can remove the pair from the **Admin** tab. Removal locks the **User** tab and invalidates Sora’s shared Google sessions. An admin can then add another pair and users can reconnect.

Google OAuth uses the public client ID in the sign-in request. The client secret is sent to Sora when saved and is never returned by an API.

### Google Calendar push on Vercel

Deploy the project root so Vercel includes `api/calendar-push.ts` alongside the static build. Set these server environment variables in Vercel:

- `GOOGLE_CALENDAR_WEBHOOK_ORIGIN` is the public HTTPS origin, such as `https://your-project.vercel.app`.
- `GOOGLE_CALENDAR_WEBHOOK_SECRET` is a randomly generated secret used to sign notification and browser tokens.
- Use the Redis REST credentials supplied by the integration or set the `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` pair.

Google must be able to reach `/api/calendar-push?action=notify` without a Vercel login. After connecting Google in the hosted app, **Settings → Google Calendar webhook** shows the callback URL and channel status. The server stores only a change marker per channel in Redis. While the page is visible, Sora checks that marker every five seconds and fetches changed events directly from Google. Channels renew while the browser has a valid Google access token. Regular sync continues when push is unavailable.

Mocked tests cover the Calendar adapter. Real-account consent, initial sync, create/move/delete, external edits, and Undo still need verification with a test account.

### Summarize a Google Meet transcript

Enable the **Google Meet API** in the same Google Cloud project and add `https://www.googleapis.com/auth/meetings.space.readonly` under **Data Access**. Connect Google Calendar, configure Gemini, and ask **Summarize the transcript for Design Sync on 2026-11-25**. If the title matches several meetings, choose the occurrence. Approve **Authorize Google Meet** when prompted, using an account that can access the transcript. The web app opens Google’s separate Meet consent popup.

Sora fetches the available transcript entries from Google Meet, sends them to the configured Gemini model, and shows the summary with the original Google Docs link when Google provides it. Sora keeps the summary only in the current chat view and does not store the transcript or summary in a database or reuse them in later prompts. Google’s API offers transcript entries for 30 days after the conference.

See [the evaluation report](evals/report.md) for the latest Gemini sample and its coverage.
