# Visual redesign spec: soft "tactile glass" style

The user shared a reference dashboard: an HR absence planner with a soft, light, rounded style. Adopt its **visual language** for Sora Calendy. Don't copy its content (employees, leave types), its layout one-to-one, or its people imagery. Keep all behaviour, the confirm-before-write flow and the accessibility of the current UI.

## 1. Look and feel

- Quiet, light and tactile: everything sits on soft rounded tiles with gentle shadows and a faint white top-edge highlight, as if slightly raised.
- Colour is reserved for **events and state**. The chrome is all neutral greys and white.
- One accent blue marks "now" and the selected item.
- Generous spacing, large rounded radii, pill-shaped controls everywhere.

## 2. Tokens (replace those in `src/index.css`)

| Token | Light | Dark (keep the existing dark-mode mechanism) |
|---|---|---|
| `--page` (outside the app shell) | `#AEB3BB` | `#0D0F12` |
| `--shell` (app container) | `#ECEEF1` | `#16191E` |
| `--tile` (cards, cells) | `#F6F7F9` | `#1D2127` |
| `--tile-raised` (buttons, chips) | `#FFFFFF` | `#252A31` |
| `--ink` | `#1C1F24` | `#E8EAED` |
| `--muted` | `#6B7280` | `#9AA3AE` |
| `--line` | `#E3E6EA` | `#2C323A` |
| `--accent` (now / selected) | `#3D8BFF` | `#6AA6FF` |
| `--ev-meeting` | `linear-gradient(135deg,#5B9BFF,#3D7BFF)` | same, 85% opacity |
| `--ev-external` | `linear-gradient(135deg,#8B5CF6,#A78BFA)` | same |
| `--ev-focus` | `linear-gradient(135deg,#22C55E,#34D399)` | same |
| `--ev-optional` | `#F7D54A` (dark text) | `#C9A92E` |
| `--warn` / `--bad` / `--ok` | keep existing, used only for status text and badges | keep |

**Shadows:**
- Raised tile: `0 1px 0 rgba(255,255,255,.9) inset, 0 6px 16px rgba(30,40,60,.08)`
- Pressed/active pill: `inset 0 2px 6px rgba(30,40,60,.12)`
- Floating card (popover, dragging ghost): `0 18px 40px rgba(30,60,120,.22)`

**Radii:**
- Shell: 36px
- Panels: 28px
- Tiles and cells: 14px
- Event bars: 14px
- Buttons and chips: 999px

**Type:**
- Font: Inter, from Google Fonts. Weights 400/500/600 only.
- Page titles: 32px / 400, letter-spacing −0.01em.
- Panel titles: 20px / 500.
- Body: 14px. Meta: 12px, muted.

## 3. Layout mapping

```
┌ page (--page) ───────────────────────────────────────────────────────┐
│ ┌ shell (--shell, radius 36) ──────────────────────────────────────┐ │
│ │ ┌rail┐ ┌ top bar: pill tabs · week nav · mode chip · avatar ──┐  │ │
│ │ │ ◎  │ └──────────────────────────────────────────────────────┘  │ │
│ │ │ ◎  │ ┌ Week panel (radius 28) ────────────┐ ┌ Assistant ─────┐ │ │
│ │ │ ◎  │ │ "This week"  [date] [Filter] [Today]│ │  glossy orb     │ │ │
│ │ │    │ │ day chips · time grid · events      │ │  greeting       │ │ │
│ │ │ ⚙  │ └─────────────────────────────────────┘ │  chat + cards   │ │ │
│ │ └────┘ ┌ Week health cards (horizontal) ─────┐ │  quick chips    │ │ │
│ │        └─────────────────────────────────────┘ │  input          │ │ │
│ │                                                └─────────────────┘ │ │
│ └────────────────────────────────────────────────────────────────────┘ │
└────────────────────────────────────────────────────────────────────────┘
```

On screens narrower than 1024px:
- The rail collapses to a bottom tab bar.
- The assistant moves below the grid.
- The shell loses its outer margin.

## 4. Components

**Left rail (new).**
- A vertical white pill holding round 44px icon buttons: Calendar, Assistant, Activity, Health, plus Settings at the bottom.
- The active button gets the pressed shadow and an accent-tinted icon.
- Use inline SVG icons, not emoji.

**Top bar.**
- Pill tabs (Week / Activity / Settings); the active tab uses the pressed shadow.
- Then: round prev/next buttons, a date pill ("Mon 23 – Sun 29 Nov 2026 ▾"), and a mode chip (● Sample / ● Live: Google).

**Week grid** (`WeekGrid.tsx`):
- **Day headers** are rounded chips (weekday on top, date below). Today is a solid `--accent` chip with white text. Weekend chips use a grey fill.
- **Empty hour cells** become faint `--tile` rounded tiles with a 4px gap, so the grid reads as tiles rather than lines.
- **Weekend columns** get a diagonal hatch (`repeating-linear-gradient(135deg, …)`) on grey tiles.
- **The now-line** is a **dashed** accent line, with a small accent dot at the left edge.
- **Event bars** are gradient pills by kind (meeting, external, focus, optional). They have white text, a 28px translucent white circle on the left holding a kind icon, and the time beneath the title.
- **Status badges:** a small white pill at the top right of an event, e.g. "• Optional" or "• Not organiser".
- **Pending proposal ghost:** this is the reference's tilted "Pending" sick-leave card, and it maps directly onto our preview.
  - Styling: a translucent blue glass bar (`backdrop-filter: blur(8px)`, `rgba(91,155,255,.35)`), a 1px white border, the floating shadow, a 1.5° rotation, and a white "• Pending" badge.
  - The old position of a moved event shows at 35% opacity.
  - Respect `prefers-reduced-motion`: no rotation there.
- **Applied highlight:** a soft accent glow ring that fades out after about 2 seconds, replacing the current pulse.

**Week health strip** becomes horizontal cards in the style of the reference's "Future Events":
- The most severe flag is a yellow `--ev-optional` card. Others are white tiles.
- Each card has a title, one muted line, and pill meta chips (day, hours) with a **Fix** pill button.
- The budget meter is its own card: big number "19.3 / 20 h", with a thin progress track below.

**Assistant panel** (`AssistantPanel.tsx`):
- **Empty state:**
  - A glossy blue orb at the top: CSS radial gradients, about 120px, with a subtle float animation that's off under reduced motion.
  - Below it, centred: "What can I help with today?" at 24px / 400.
  - The current suggestions become a row of quick-action chips ("Today's brief", "Find time", "Protect focus", "Clear an afternoon").
- **Input:**
  - A white raised card with a placeholder ("Ask about or change your calendar").
  - Below the text: pill chips (Suggestions ▾, Mic placeholder disabled unless implemented), a character counter `0/300` at the right, and a send icon button.
- **Messages:**
  - User bubbles are accent-filled pills.
  - Assistant text has no bubble.
  - Cards (interpretation, slots, preview, diff) become raised white tiles with 20px radius.
  - Primary buttons are accent pills.
  - **Delete** stays red.

**Cards:**
- The **slot options** become mini tiles: time in 16px / 500, reason muted, ripple line with a ↯ icon in amber, attendee chips coloured green or red. The best slot gets an accent outline.
- **Calendar diff rows** show old and new times as two chips with an arrow between them. Checkboxes become round toggles.

## 5. Must not regress

- Every interactive element stays a real `<button>`/`<input>` with a visible focus ring (`outline: 2px solid var(--accent)`).
- Contrast: white text on the green and yellow event gradients must meet 4.5:1, so use dark text on yellow and darken the green stop if needed.
- Phone width, 375px: no horizontal page scroll. The grid scrolls inside its panel.
- Ghost/pending previews, Undo, the failed state, grounding/engine badges and 👎 feedback all stay visible.
- Dark mode works for every new token.

## 6. Done when

- The demo script in `README.md` runs end to end in the new style, in light and dark, at desktop width and at 375px.
- Screenshots of the week view with a pending proposal, the slots card and the calendar diff look consistent with this spec.
- `npm test` still passes and the production build succeeds.
