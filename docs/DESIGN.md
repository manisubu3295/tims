# Design

A business application for daily office work: quiet, dense enough to work in, and the same on every screen. Name, colours and logo stay in `config/brand.json`; sizes and shared parts are in `packages/web/src/styles.css`.

- **The one idea: the roll call.** An attendance register is a row of marks. Home and Attendance, Day draw one upright mark per person (in proportion above 160 people): blue present, gold late, dark red absent, violet to check, grey leave. The same mark shows the current menu item and the state of a step. The numbers are always given in text too; colour never carries the meaning alone.
- **Colour:** navy `#0B1E3F` for the menu, text and main buttons; gold `#C9A227` only for the mark; white panels on a `#F7F8FA` page. Attendance has its own colours, the same in the roll call, chart, register, calendar and status words: present `#2B5597`, late `#C9A227`, absent `#A8475B`, to check `#6B4FA0`, leave `#8B95A8`; `danger` red is only for errors. Edges of boxes to fill in are `#858FA3` (3:1 on white).
- **Type:** Anek Tamil for both languages. 24 px semibold headings, 15 px text, 13 px details (14 px in Tamil).
- **Layout:** menu, top bar (company, language, help, user), then heading, toolbar, table. Long tables scroll inside their frame so the headings stay in sight.
- **Filters** sit in one row above the list and live in the address, so Back works. Search finds as you type; headings sort.
- **The day line** (Attendance, Day): hours worked drawn against the shift, one scale for all rows; gold is lateness, light blue is overtime.
- **Find anything:** Ctrl+K finds an employee, page or report. Every employee name opens that person's page (`/people/:id`).
- **Reports:** catalogue at the left, report at the right. Preview, Excel, CSV and PDF use the same filters, order and columns (`arrange` in `Reports.tsx`).
- **Shared parts** are in `packages/web/src/components/kit.tsx`.
- **Panels:** records and forms open at the right, full height, so the list stays in view.
- **Small screens (900 px and below):** menu behind a button, settings as a drop-down, controls 44 px high, tables as stacked rows.
- **Not used:** gradients, shadows, rounded cards, decorative icons.
