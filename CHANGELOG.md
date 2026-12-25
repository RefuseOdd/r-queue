# Changelog

## 0.1.0-alpha.3 (unreleased)

- Staff can boost a waiting player for one join or undo the boost in `/queueadmin`. Both actions require a reason and appear in staff history.

## 0.1.0-alpha.2 (unreleased)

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
