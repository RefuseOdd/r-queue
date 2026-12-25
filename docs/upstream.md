# Proposal for Foundations maintainers

## Allow resources to add a section to /admin

Could hmp-admin expose `ui.registerSection` for optional server resources? A queue resource could open its existing hmp-ui dialogs from the staff menu without patching the menu dispatcher.

- Accept a resource-scoped ID, label, async visibility check and async open callback. Reject duplicate IDs. Return an unregister function and remove entries when the owning resource stops.
- Require admin.view and a valid session before listing sections. Check again on selection, including the resource's visibility check. Use server-side dispatch and reject missing or stale selections.
- Keep existing menu limits by paging additional entries. Isolate failures so a stopped resource or rejected promise cannot break the main menu. Restore the menu when the callback completes.
- Leave action permissions and audit records with the resource. Older installations can keep using /queueadmin.

## Keep join tickets valid while waiting

Could hmp-core reserve a ticket during playerConnecting and consume it on successful connection? Release the reservation on rejection or cancellation. Bind it to one connection, prevent duplicate redemption and retain it while the host reports that connection pending. Clean up abandoned reservations on disconnect or resource stop.

A regression test should cover a wait beyond 15 minutes, a rejected join followed by a retry, and two simultaneous attempts with one ticket.
