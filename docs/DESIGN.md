# Design

A business application for daily office work: quiet, dense enough to work in, and the same on every screen. Name, colours and logo stay in `config/brand.json`; sizes and shared parts are in `packages/web/src/styles.css`.

- **The one idea: the roll call.** An attendance register is a row of marks. Home and Attendance, Day draw one upright mark per person (in proportion above 160 people): navy present, gold late, red to check, outline absent, grey leave. The same mark shows the current menu item and the state of a step. The numbers are always given in text too; colour never carries the meaning alone.
- **Colour:** navy `#0B1E3F` for the menu, text and main buttons; gold `#C9A227` only for the mark; white pages; `#F7F8FA` for toolbars and table headings. Edges of boxes to fill in are `#858FA3` (3:1 on white).
- **Type:** Anek Tamil for both languages. 24 px semibold headings, 15 px text, 13 px details (14 px in Tamil).
- **Layout:** menu, top bar (company, language, help, user), then heading, toolbar, table. Long tables scroll inside their frame so the headings stay in sight.
- **Panels:** records and forms open at the right, full height, so the list stays in view.
- **Small screens (900 px and below):** menu behind a button, settings as a drop-down, controls 44 px high, tables as stacked rows.
- **Not used:** gradients, shadows, rounded cards, decorative icons.
