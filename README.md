# TIMS

Offline attendance, timesheet and salary for Windows. Specification: [docs/SPEC.md](docs/SPEC.md). Decisions: [docs/DECISIONS.md](docs/DECISIONS.md).

## Development

Requires Node 26, pnpm 10, Inno Setup 7 (for the installer only).

```powershell
pnpm install
node packages/installer/scripts/fetch-vendor.mjs   # PostgreSQL, Node, WinSW (hash-checked, git-ignored)
pnpm dev:db                                       # private PostgreSQL in .dev/ (user process)
pnpm build
pnpm test
pnpm dev:api                                      # http://127.0.0.1:55480 (serves packages/web/dist)
pnpm dev:web                                      # Vite on :5173 with /api proxied
pnpm installer                                    # packages/installer/output/dist/tims-setup.exe
```

Never put client data in this repository: `*.mdb`, `*.accdb`, `*.bak`, `*.sql` (outside migrations) are git-ignored.
