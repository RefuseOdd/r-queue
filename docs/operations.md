# Operating R Queue

This guide covers alpha.3. The staff menu and one-join boosts require the matching Foundations add-on. If you installed alpha.1, use the operations guide in that ZIP.

## Configuration example

This example assumes 100 seats. Omit capacity to follow server.json automatically. Replace all example IDs before use.

```json
{
  "capacity": 100,
  "queueName": "R Queue",
  "startPaused": false,
  "reserved": 2,
  "reservePriority": 90,
  "priorityTurns": 2,
  "intervalMs": 3000,
  "reconnectSeconds": 180,
  "maxWaiting": 250,
  "overflow": 8,
  "discord": {
    "guildId": "100000000000000001",
    "requireLink": false,
    "requireMember": false,
    "allowedRoles": [],
    "roles": {
      "100000000000000002": 20,
      "100000000000000003": 50,
      "100000000000000004": 90
    }
  }
}
```

An explicit capacity must match maxplayers. By default there are zero reserved seats. In this example at most 98 ordinary occupants can join. Players at rank 90 or higher count toward the two reserved seats first, even if they join early. Eligibility is recorded at admission and recalculated from available ranks on resource startup. Nobody is displaced. Use one queue per host.

Set `pending-connections` in server.json to cover maxWaiting, overflow and in-flight admissions. For this example use 358 to cover even 100 simultaneous admissions. A smaller host pool can reject players before the resource sees them. The host's per-address limit still applies. Once maxWaiting is reached, eight extra waiting places are available to ranked players, reconnects and linked accounts awaiting a potential priority role. A linked player without confirmed priority has up to ten seconds to qualify for overflow. If verification fails or times out, they can stay only if a regular waiting place has opened. A player who loses priority and has no remaining reconnect grace must leave overflow unless a regular waiting place has opened. Set overflow to zero for a hard cap. Even paid players can be refused when those places fill.

## Owner settings

Existing configurations keep open admission. Set `queueName` to a single line of up to 64 UTF-8 bytes for the waiting screen. Set `startPaused` to true for maintenance. Players can queue while paused. Use `rqueue resume` to begin admitting them. The next startup uses the configured value again.

Choose the access rules inside `discord`. The bot and guild setup below are required for new links.

| Setting                                | Effect                                                                                                                                                           |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requireLink: true`                    | Unlinked players receive a private /link code on rejection. Run it in the configured Discord server and reconnect. Existing links work while the bot is offline. |
| `requireMember: true`                  | Requires a link and verified membership in the configured Discord server.                                                                                        |
| `allowedRoles: ["100000000000000002"]` | Requires membership and at least one listed role. An empty list disables the role restriction. The everyone role cannot be used.                                 |
| `inviteCode: "example"`                | Adds discord.gg/example to access denials. Use the invite code only. Omit it for private servers.                                                                |
| `roles`                                | Maps roles to priority. Omit this map for a membership-only server.                                                                                              |

For example, to require linking without selling priority, set `requireLink` to true and remove the priority map. To restrict entry to verified members, put the verification role ID in `allowedRoles`. Paid ranks, reserved seats and reconnects never bypass these checks.

If you only require a link and have no Discord role priorities, R Queue skips member lookups. A saved link identifies a Discord account even after it leaves a guild. Enable membership checks if leaving should block entry. Membership and role checks accept cached results for up to 60 seconds. The 15-second verification timeout starts when the lookup begins or Discord becomes unavailable. Waiting for a free lookup slot while Discord is available does not count toward it. When Discord returns HTTP 429 for member requests or applies a global rate limit, the retry interval counts as unavailable time for everyone awaiting verification. Routine pacing between successful requests still counts as healthy waiting. A rate limit alone does not end the ten-second overflow window. If the system clock jumps backward by more than a second between scans, R Queue resets Discord request scheduling on the next scan with a ready client and ignores results from the previous scheduler. R Queue lets the Discord client wait for the requested retry interval. Discord member lookups run one at a time per guild. Measure the time to check a full queue before opening. If a pass takes longer than 60 seconds, earlier results can expire before the next refresh. Reduce maxWaiting if needed. After joining Discord or receiving a role, allow one minute for a cached denial to expire. Transient lookup failures retry after three seconds. This delay counts toward verification time.

Overflow checks have a ten-second limit including backlog. When a cached priority role expires, an overflow player gets a fresh ten-second check if the bot can still query the guild. A confirmed loss of priority, an unavailable bot or a failed recheck can cost them their overflow place. When both groups need checks, two of every three lookups go to provisional players. Test all eight default overflow places with a full queue on your server. Slower responses, retries or larger overflow settings can still cause refusals. Changes apply while waiting and on the next join. Players already admitted stay online. Verify the resource is running and test with an unlinked account before opening a restricted server.

## Admission rules

- One pending request per proven ArcaneMP account. Waiting clients get a lane position and total waiting count every ten seconds. Positions can change as roles arrive or expire.
- With the alpha.3 [Foundations add-on](foundations.md#boost-a-player), staff can use `/queueadmin` to move a waiting player into the `boosted` lane for one join. Boosts cannot bypass Discord checks, pauses or reserved slots. Eligible boosts go first in the order staff applied them. They leave the next regular turn unchanged. Removing a boost restores the player's original arrival order within their current rank.
- When both regular lanes have players, the default order is two priority admissions followed by one standard admission. If only one regular lane has players, it gets every regular public turn. Highest rank wins within priority, with arrival order breaking ties. Lower paid tiers can wait indefinitely under sustained higher-tier demand. Use one paid rank to guarantee FIFO among supporters.
- After disconnecting from an established session, a returning player gets precedence within the priority lane for three minutes, once per ten minutes. This never reserves an empty seat. Cancelled or rejected attempts earn no reconnect boost.
- The scheduler checks every 500 ms. A released request keeps its seat while the host is deciding, even beyond 30 seconds. Once the request stops being pending, the queue allows one second for playerConnected before recycling an unclaimed seat. ArcaneMP makes the final capacity decision. Check interactions with slow allowlists and other [admission handlers](https://docs.arcane.mp/guides/players/join-and-spawn/).
- Queue order, reconnects, pause state and role caches are in memory. Persistent links and grants live in `data/r-queue/access.json`. Keep it private, use a single writer and back it up while stopped. Restarting clears the waiting list and all one-join boosts. This is a small single-server store. Its snapshot includes revocations and is rewritten for every change.

Back up `data/r-queue/`. If you use Foundations, also back up `data/r-queue-foundations.json` (custom staff grades) and the MySQL table `r_queue_admin_audit` (staff history) if they exist.

First startup creates an empty store if necessary and writes an `initialized` marker after validating the store. Older installations with an existing store keep their records. Confirm the store is present before starting an older installation for the first time with this version. Without both files, the resource cannot distinguish data loss from a new install.

If the marker exists and the store is missing, startup closes admissions. Duplicate grant keys also prevent startup. Stop the host, restore the latest valid backup and reconcile renewals and refunds with your store before reopening. Never delete the marker to bypass recovery.

The [connecting screen](https://docs.arcane.mp/reference/server/interfaces/pendingconnection/) displays one line of up to 256 bytes. ArcaneMP [sends no resource files before admission](https://docs.arcane.mp/reference/server/interfaces/eventmap/#playerconnecting). Use a separate [web view](https://docs.arcane.mp/guides/user-interface/web-views/) after admission for welcome banners.

## Discord memberships

Use a dedicated Discord application with a bot invited to your guild and application commands enabled. Set `R_QUEUE_DISCORD_TOKEN` in the server environment or in `.env` beside `server.json`. If the environment variable is missing or blank, R Queue reads that key from the file at startup. Other keys stay private to the file. Restrict file access to the server account. Restart after changing the token. Set the guild and membership role IDs as strings. Omit discord entirely for manual or API grants.

For [Ko-fi memberships](https://help.ko-fi.com/hc/en-us/articles/360020363857-Setting-up-Discord-rewards-with-Ko-fi), assign a dedicated Discord role and put its ID in the map. Verify assignment and removal with a test membership. A one-time donation role may never expire. If a refund leaves the role in place, remove it in Discord. Use expiring grants instead where a hard cutoff is required.

Players type `/link CODE` in that Discord guild using a private code from the waiting screen, a full-queue rejection or the in-game `/rqueue` command. Each code lasts two minutes from first issue, including across admission. Requesting it again shows the remaining time. After expiry, retry the connection or use `/rqueue` for a fresh code. A resource restart clears outstanding codes. Never share a code or submit someone else's. Only one Discord account can link to each game account and vice versa. Staff should verify ownership before unlinking. R Queue ignores the client-supplied Discord ID.

Roles refresh while waiting, typically every 30 seconds. Results expire after 60 seconds. On open or link-only servers, a linked player without a usable role result stays eligible for standard admission and any independent grants. When a slot opens, outstanding initial checks get up to two seconds before scheduling proceeds. Discord outages and large backlogs can delay priority. Transient login and /link registration failures retry with backoff up to one minute. If Discord rate-limits the gateway during login, R Queue waits at least as long as Discord requests, then retries with a fresh client. Before each /link registration attempt, R Queue checks for newer global rate limits and uses the current Discord request scheduler. Moving the system clock backward does not extend either delay. Fix invalid tokens and restart. No admission time is guaranteed.

## Console

Run **rqueue doctor** for the current access policy, storage checks, slot requirements and cached Discord readiness. It makes no Discord requests or file changes. Permissions alone cannot guarantee a successful write. Restart after editing configuration. If startup reports CLOSED, the command repeats the startup error until restart. A stopped resource cannot answer commands or restrict admission.

Status shows current online, admitting, waiting and paused values. Session totals include confirmed connections since startup (admitted), refused requests (rejected) and the largest waiting count (peakWaiting). Inherited players and released requests awaiting confirmation do not count as new admissions. Cancellations are not refusals.

The list command prints full account IDs to the console. Treat nicknames as unverified. Confirm identity before changing grants. Limit log access to staff. Console events record pause changes, successful links, unlinks, grant changes and boosts. The `boost` and `unboost` events include the queue entry number and the last eight characters of the account ID. For changes made through `/queueadmin`, **Staff history** shows the operator and reason. It does not record console commands. Manual events use the last eight account ID characters. Provider events omit order and account IDs. Console events do not identify the operator. Duplicate and stale provider events produce no change log.

| Command                           | Effect                                                                                                          |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `rqueue status` or `rqueue list`  | Session counters or waiting accounts in arrival order, with unverified nickname, lane, rank and seconds waited  |
| `rqueue pause` or `rqueue resume` | Hold or resume admissions                                                                                       |
| `rqueue why ID`                   | Current effective rank and winning source, using cached roles                                                   |
| `rqueue grant ID 50 1440`         | Set rank 50 for one day from now. Repeating the command resets the duration. Omit minutes for permanent access. |
| `rqueue revoke ID`                | Remove the manual grant only                                                                                    |
| `rqueue unlink ID`                | Remove the Discord association                                                                                  |

ID is the verified 32-digit hexadecimal ArcaneMP account ID. Rank values are 1 to 100. Independent grants do not stack. The highest active value wins.

## Store integration

A trusted server-side adapter can declare a dependency on `r-queue` and use the queue export. Verify provider signatures, payment state, product mapping and account ownership in that adapter. Never forward untrusted client requests. Do not expose the export as a public endpoint.

```js
const { queue } = Imports.get("r-queue");
queue.apply({
  source: "store",
  id: "membership_782",
  revision: 1,
  accountId: "0123456789abcdef0123456789abcdef",
  priority: 50,
  active: true,
  expiresAt: Date.now() + 30 * 86400000,
});
```

Use the actual provider period end in Unix milliseconds, or null for permanent grants. While the resource runs, moving the server clock backward cannot extend an existing grant. A forward clock jump can shorten a grant or expire it early. Correcting the clock does not restore lost time during that run. On restart R Queue recalculates remaining time from the saved expiry and the server clock. Check the clock before restarting. Provide either accountId or a linked discordId. Use a stable source and ID (1 to 96 letters, digits, dashes or underscores). The source manual is reserved. Increment the revision for each change. Retry with the original payload including expiry. Identical retries return duplicate, older revisions return stale, and changed ownership or conflicting revisions throw. Successful changes return applied. Renew by updating expiry. Revoke by sending the complete record with a higher revision and active false. Reconcile missed events against the store. No one is kicked on expiry. The export also provides `queue.status()` and `queue.rank(accountId)`.

## Before opening sales

Run a two-slot full-server trial with three or more clients. With intervalMs set to zero, compare the first observed isPending() false with playerConnected for the same account. Verify that no seat is reassigned before the event arrives, especially under load. Test cancellation, duplicate joins, role removal, failed renewals, refunds, Discord outages, reconnect during mod installation, server restart and simultaneous last-slot admission. Check that a standard player still gets a turn under sustained paid demand. Review [ArcaneMP terms](https://arcane.mp/terms) and the rules of your storefront. This project does not certify paid access or grant rights to game content.
