# Decisions

Each entry: date, decision, reason.

| # | Date | Decision | Reason |
|---|---|---|---|
| 1 | 2026-12-22 | pnpm workspaces monorepo | Approved by owner; fast, strict dependency isolation. |
| 2 | 2026-12-22 | Installer: Inno Setup; services via WinSW | Both free for commercial use; Inno handles services and bundled PostgreSQL more simply than electron-builder NSIS. |
| 3 | 2026-12-22 | Access files read with `mdb-reader` 4.x (MIT) | Verified on the real eSSL file: opens without a password or Microsoft driver. |
| 4 | 2026-12-22 | Access dates read via UTC getters as local wall-clock time | `mdb-reader` labels Access dates as UTC; Access stores no zone. Converting would shift punches by 5 h 30 min (IST). |
| 5 | 2026-12-22 | Two shifts in one day under first-and-last pairing go to exceptions unless shifts are assigned | Owner approved; first-and-last pairing cannot separate two shifts from one long day. |
| 6 | 2026-12-22 | Client data folder outside repository; `*.mdb`, `*.accdb`, `*.bak`, `*.sql` git-ignored | Spec: never commit real client data. |
