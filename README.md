# R Queue

A server-side queue for ArcaneMP with reserved slots, reconnect priority and optional Discord roles. Players see their position on the connecting screen.

When both groups are waiting, the default queue admits two priority players for every standard player.

## Install

1. Stop the server and extract the release ZIP into `resources/`. You should see `resources/r-queue/dist/server.js`.
2. In `server.json`, set `pending-connections` to at least `maxplayers + 258` for the default queue. For 100 players, use `358`. Keep `maxplayers` within your host's limit.
3. **Anyone can join by default.** For Discord access or supporter priority, [choose a preset](#discord-setup) before the first start.
4. Start the server from its own directory. Look for `R Queue ready`, then run `rqueue doctor` in the server console.

Keep restricted servers private until you've tested a join without the required role or membership. If the resource stops or fails to load, ArcaneMP may let players in without checking access.

## Discord setup

Copy a preset from `resources/r-queue/presets/` to `data/r-queue/config.json` while the server is stopped. Create the folder if needed.

| Preset                 | Who can join                                                      |
| ---------------------- | ----------------------------------------------------------------- |
| `public.json`          | Anyone. Discord is off.                                           |
| `members.json`         | Players who link their account and belong to your Discord server. |
| `role-restricted.json` | Linked members with the role you choose.                          |
| `supporters.json`      | Anyone. Members with the supporter role get priority rank 50.     |

Replace each `REPLACE_...` value with a quoted Discord ID. Invite your bot with application commands enabled.

- In **Docker or a hosting panel**, set `R_QUEUE_DISCORD_TOKEN` in the server environment.
- On a **local server**, create `.env` next to `server.json`. Replace the example value below with your bot token.

```dotenv
R_QUEUE_DISCORD_TOKEN=your_bot_token
```

A nonempty environment variable takes priority over `.env`. Keep the token private and out of `resources/` and Git. Restart the server after changing it, then run `rqueue doctor`.

Players type `/link CODE` in Discord using the private code shown when they connect or run `/rqueue` in game.

## Server console

- `rqueue status` shows how many players are online, joining and waiting.
- `rqueue list` shows who's waiting. Use `rqueue why ID` to check a player's priority.
- `rqueue pause` stops players from joining but keeps their places. Use `rqueue resume` to let them in again.
- If you see `CLOSED`, run `rqueue doctor`, fix the reported problem and restart.

## Updates and backups

Stop the server. Back up `data/r-queue/` to keep your settings, links and grants. Replace only `resources/r-queue/`.

See the [operations guide](docs/operations.md) for settings, staff commands and store integration. Your store handles payments and refunds. Before selling priority, test Discord roles, renewals, refunds and a full server with real players.

## Build from source

We tested startup on ArcaneMP 1.19.3. The build uses `@hogwartsmp/types` 1.20.0.

With Node.js 22.20 or newer, run `npm ci` followed by `npm run release`. This runs the tests and writes the ZIP and checksum to `release/`.

[MIT licence](LICENSE) · [Changelog](CHANGELOG.md)
