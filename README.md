# R Queue

R Queue manages joins when an ArcaneMP server is full. Players see their lane position and the total number waiting on the connecting screen. They don't need to install anything.

The queue runs on its own. You can give supporters priority through Discord roles or a store, reserve slots for staff and let disconnected players rejoin sooner. When both regular lanes are busy, two priority players get in for every standard player by default.

## Choose a version

**Alpha.3 (current source)** - [Build the ZIPs](#build-from-source) or skip to [installation](#install) if you already have them. Install just the base queue for standalone use. For `/queueadmin` and one-join boosts, install the matching Foundations add-on too.

**Alpha.1 (prebuilt)** - [Download the standalone ZIP](https://github.com/RefuseOdd/r-queue/releases/download/v0.1.0-alpha.1/r-queue-0.1.0-alpha.1.zip) and use the guide inside it. This older build lacks the staff menu and can briefly show disconnected players in `rqueue status` and `rqueue list`. [Release notes and checksum](https://github.com/RefuseOdd/r-queue/releases/tag/v0.1.0-alpha.1)

## Install

1. Stop the server. Extract the queue ZIP into `resources/`. Check for `resources/r-queue/dist/server.js`. For [Foundations](#foundations-staff-menu), extract the matching add-on there too.
2. In `server.json`, set `pending-connections` to at least `maxplayers` plus 258. That covers the default 250 waiting places and 8 overflow places. A 100-player server needs 358.
3. **Anyone can join by default.** For membership restrictions or role priority, [set up Discord](#discord) before starting the server.
4. Start the server from the folder containing `server.json`. Run `rqueue doctor` in the server console.

If you see `CLOSED`, the queue is blocking joins. Fix the reported problem and restart. If you see `FAIL Discord disconnected` just after startup, give the bot a moment and run `rqueue doctor` again. Resolve any remaining `FAIL` messages and check each `WARN` before opening.

**Updating?** Stop the server first. Restarting clears the waiting list and all one-join boosts. Back up `data/r-queue/`. If you use Foundations, also back up `data/r-queue-foundations.json` (custom staff grades) and the MySQL table `r_queue_admin_audit` (staff history) if they exist. Replace `resources/r-queue/` and, if installed, `resources/r-queue-foundations/`. Leave `data/` in place.

## Foundations staff menu

On a Foundations server, type `/queueadmin` in game. Staff can search waiting and online players, grant or revoke manual priority, unlink Discord accounts, pause admissions and review staff history.

**To boost someone for one join**, open **Waiting players**, select the player, check the account ID and choose **Boost to front**. Enter a reason and confirm. Choose **Remove boost** to undo it while the player is waiting.

Boosted players get the next eligible slots in the order staff boosted them. A boost leaves the player's usual rank alone. It can't bypass Discord checks, a pause or reserved slots. Joining, disconnecting or restarting clears it.

By default, admins with grade 3 or higher can boost players. The [Foundations setup guide](docs/foundations.md) covers dependencies, staff permissions and MySQL audit history. **Ticketed joins are unsupported on Foundations 0.13.0.**

## Discord

Stop the server. Copy your chosen preset from `resources/r-queue/presets/` to `data/r-queue/config.json`. Create the folder if needed.

| Who can join                               | Preset                 |
| ------------------------------------------ | ---------------------- |
| Only linked members of your Discord server | `members.json`         |
| Only linked members with a specific role   | `role-restricted.json` |
| Everyone, with priority for supporters     | `supporters.json`      |
| Everyone, without Discord                  | `public.json`          |

For the first three presets, replace each `REPLACE_...` value with the matching Discord ID. Keep the quotes. Invite your bot with application commands enabled.

Set `R_QUEUE_DISCORD_TOKEN` in your hosting panel or Docker environment. Alternatively, create a private `.env` file next to `server.json` with this line.

```dotenv
R_QUEUE_DISCORD_TOKEN=your_bot_token
```

A nonempty environment variable takes priority over the file. Keep the token out of Git and `resources/`. Restart after changing it.

The members and role-restricted presets require players to link their ArcaneMP and Discord accounts before joining. With the supporters preset, anyone can join, but supporters must link to get role priority.

Players enter `/link CODE` in your Discord server using the private code from the connecting screen or the in-game `/rqueue` command. If the server denied entry, reconnect after linking. If you're already waiting, stay connected to keep your place.

**Running a private server?** Test with an account that should be denied access before opening. ArcaneMP may let players in if R Queue stops or fails to load.

## Server console

| Command                          | What it does                                         |
| -------------------------------- | ---------------------------------------------------- |
| `rqueue doctor`                  | Check setup and access rules                         |
| `rqueue status`                  | Show player counts and whether admissions are paused |
| `rqueue list`                    | List waiting players, account IDs, lanes and ranks   |
| `rqueue why ID`                  | Explain a player's priority using their account ID   |
| `rqueue pause` / `rqueue resume` | Stop or resume admissions without clearing the queue |

See the [console reference](docs/operations.md#console) for `rqueue grant`, `rqueue revoke` and `rqueue unlink`. The operations guide also covers [reserved slots](docs/operations.md#configuration-example) and [store integration](docs/operations.md#store-integration). Your store handles payments. Test Discord roles, renewals, refunds and full-server joins with real players before selling priority.

## Build from source

Use Git and Node.js 22.20 or newer. We tested the build on 22.20.0 and 24.14.1. If you already have the source, start with `npm ci` in the project folder.

```sh
git clone https://github.com/RefuseOdd/r-queue.git
cd r-queue
npm ci
npm run release
```

The build runs the tests and writes these files to `release/`.

- `r-queue-0.1.0-alpha.3.zip` - standalone queue, required on every server using R Queue
- `r-queue-foundations-0.1.0-alpha.3.zip` - optional staff menu
- `SHA256SUMS.txt` - checksums for both ZIPs

Follow the [install steps](#install) using the ZIPs you need. [Alpha.1](https://github.com/RefuseOdd/r-queue/releases/tag/v0.1.0-alpha.1) passed a startup check on ArcaneMP 1.19.3. We tested the alpha.3 staff menu with simulated players and database responses. Verify permissions, MySQL writes and multiplayer joins on a private server before opening it to players.

[MIT licence](LICENSE) | [Changelog](CHANGELOG.md)
