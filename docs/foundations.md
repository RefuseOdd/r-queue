# R Queue for Foundations

Type `/queueadmin` in chat to open the staff menu. It uses Foundations' existing dialogs. The built-in `/admin` menu has no extension point in Foundations 0.13.0.

## Install

1. Start with a working Foundations server. Check that `hmp-core`, `hmp-admin`, `hmp-mysql` and `hmp-ui` work.
2. Stop the server. If upgrading, back up `data/r-queue/`, any custom grades in `data/r-queue-foundations.json` and the MySQL table `r_queue_admin_audit` if it exists. Restarting clears the waiting list and one-join boosts.
3. Extract both matching alpha.3 ZIPs into `resources/`. When upgrading, replace the entire `r-queue/` and `r-queue-foundations/` folders there. Leave `data/` in place. Check for `package.json` in each resource folder.
4. Follow the base queue README. With default settings, set `pending-connections` to at least `maxplayers` plus 258 in `server.json`. Start the server and run `rqueue doctor` in its console.
5. Sign in with a verified host account that has `admin.view` and the Foundations `admin` group. Run `/queueadmin`. Open **Staff history** as grade 2 or higher to check database access.

**Ticketed joins are unsupported with Foundations 0.13.0.** Foundations can redeem a ticket before admission. After rejection, a later connection can inherit the earlier result. Results also expire after 15 minutes in the queue. Use this integration only on servers without join tickets.

## Staff access

The default minimum admin grades are below. To change them, save any of these keys in `data/r-queue-foundations.json` next to the `r-queue` data folder and restart. Use positive whole numbers. Everyone must meet the view grade as well as the grade for the action.

```json
{ "view": 1, "history": 2, "control": 3, "boost": 3, "grant": 3, "unlink": 3 }
```

- **View** shows counts, diagnostics and settings. Search waiting or online players by name or account ID. Waiting names are unverified. Check the account ID before making changes. Positions are within each lane.
- **History** shows changes made through this menu. Console and store activity are separate.
- **Control** pauses new admissions for 1 to 60 minutes or resumes them. R Queue runs the timer even if the menu stops. A console pause can override it indefinitely. Use `rqueue resume` to reopen.
- **Boost** moves a waiting player to the front for this join. If you omit `boost`, it uses the `grant` grade.
- **Grant** sets a manual rank from 1 to 100 for up to 525600 minutes or permanently. Revoking removes only the manual grant. Other sources can still give priority.
- **Unlink** removes the Discord link. Verify ownership first. Players may lose access or their queue place.

Staff cannot edit their own account. Changes require a reason and confirmation. If a player reconnects, changes lists or another admin changes the same grant, reopen `/queueadmin` and select the account again.

## Boost a player

Open `/queueadmin`, choose **Waiting players**, select the account and choose **Boost to front**. Enter a reason and confirm. Select **Remove boost** to undo it while the player is still waiting. Both actions appear in Staff history.

Boosted players get the next eligible slots in the order staff boosted them, ahead of reconnects and regular priority. Pauses, admission intervals, Discord checks, capacity and reserved slots still apply. A boost never raises rank or grants access to a reserved slot. Removing it restores the player's original arrival time and current rank. Admission, disconnect or restart clears it.

## Audit and recovery

The first history lookup or change uses `hmp-mysql` migrations to create `r_queue_admin_audit`. Allow table creation, reads, inserts and updates. Restrict access to account IDs, reasons and snapshots. Keep private details out of reasons and set a retention policy for the table.

If the initial audit insert fails, the menu refuses the change. A pending row can also mean the change succeeded but the final database update failed. Pending snapshots are provisional. If the final update fails after a change, the server console records the audit ID and the before and after values. Compare these with the current account or pause status before retrying.

Only install trusted server resources. The server-side `control` export can change the queue directly. Staff checks and MySQL logging apply to the menu.

To remove the menu, stop the server and remove only `resources/r-queue-foundations/`. The standalone queue, grants and database records remain.

## Local checks

With the R Queue source, run `npm ci`, then `npm run release`. To test the built scripts against a separate Foundations checkout, run `node --require tsx/cjs scripts/foundations.cjs PATH_TO_FOUNDATIONS` from the R Queue project. This uses Foundations 0.13.0 menu and permission code with simulated players, groups and database responses. Check real staff grades, MySQL writes and two-player joins on a private server before deployment.
