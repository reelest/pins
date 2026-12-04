# Roadmap

Pins is a V1. These are possible follow-on areas; timing and final scope are open.

## Editing

- Add translation and scale edits, with the same review-thread and replay behavior as text, color, and font size.
- Expand edit actions based on real review needs while keeping edits reversible and scoped to the selected element.

## Plugins

- Grow the plugin hooks for custom live edits and UI-state capture/restore.
- Document a stable plugin API and examples before adding framework-specific integrations.

## Delivery

- Minify the browser bundle at build time and track its compressed size.
- Keep the CLI and browser SDK versioned together until there is a reason to split packages.

## Accounts and rooms

- Add OAuth login and a public signup site for hosted room providers.
- Support provider-specific signup, identity, and room-creation policies while keeping the core server contract portable.
