# Changelog

## 0.1.0-alpha.4

- `/queueadmin` now uses its own dashboard in the shared R theme and no longer needs `hmp-ui`.
- Live-updating Waiting, Online and History views with search, inline actions, modal confirmations and Esc to close.

## 0.1.0-alpha.3

- Staff can boost a waiting player for one join or undo the boost in `/queueadmin`. Both actions require a reason and appear in staff history.
- `rqueue status` and `rqueue list` exclude disconnected requests immediately. Stopped queue exports reject calls.
- Added a separate Foundations resource with `/queueadmin`, staff permissions and MySQL history.
- Added a server-side `control` export for the menu. The standalone queue still runs without Foundations.

## 0.1.0-alpha.1

First standalone distribution. The version label reflects local testing coverage. All functionality ships together.

- Public, Discord membership, role-restricted and supporter configurations.
- Priority turns, reserved seats, reconnect grace, bounded overflow and Discord verification.
- Timed grants, subscription revisions and refund handling through a trusted resource export.
- Startup protection, read-only diagnostics, session statistics, player details and console activity records.
- Reproducible installation archive, SHA-256 checksum and third-party notices.
