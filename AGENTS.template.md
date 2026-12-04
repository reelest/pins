# Agent Instructions for Review Pins

## Checking Pins

For an on-demand check in an interactive agent session, run `pins list --sync --as "$PINS_AUTH_ID"` and read the returned threads before changing code. This marks delivered comments as read for that member. A background agent with task notifications should instead run `pins next "$PINS_AUTH_ID"`, which waits indefinitely for the next eligible pin and returns it to the task when new activity arrives. Use `pins check <pin_id>` when the target may have moved. If the match is stale, ask the reviewer where the target is before editing.

## Resolving Pins

**Project owner:** replace this line with the person or role responsible for resolving pins. Resolve a pin only after the requested change is complete and reviewed, or after the reviewer confirms it can be closed. Add a short resolution note when useful.

## Shared Elements

An edit applies to the selected element. If the code change would affect every similar element or a shared component, explain that scope and ask the reviewer before making the change.

## Responsive Edits

Treat edits as applying at every screen width. If a requested change was made at a narrow viewport, check its effect at wider widths and ask before making a change that could alter shared responsive behavior.

## Replies and Follow-Ups

Reply in the existing thread when asking a question or describing a limitation. Re-check the pin after page changes so follow-up comments refer to the current element. Keep the pin open when work still needs reviewer input.
