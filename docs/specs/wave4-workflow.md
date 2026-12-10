# Wave 4 — Workflow overhaul (spec)

Source: the product owner's spec, kept verbatim in content. Decisions taken with the owner are at the end.

# About
**This spec targets specifically the Workflow set of functions**:
- We need to add a bunch of functions to how the workflow works.
- This will be almost a 100% overhaul on how this works.
- This may also include some other small fixes to other parts of the system.

# General guidelines
- **Branching**: Every development effort regarding this spec must be done in `feature/wave4`.
- **Development**: You can commit, push and PR, but the owner is the gate to merge new code into the codebase.
- **General UI & UX**: What we have today is pretty good and very close to the end project, so don't need to change too much.
- **Skins & visuals**: We already put a lot of time in creating the visuals of the app, we must keep it, so everything new should work with our past efforts (all built-in themes, light and dark, custom themes).
- **Github project**: every task in this spec is one or more cards (GitHub Project "BRAIN2 – Wave 4", issues in brain2app/app-brain2).
- **Agents**: Project manager writes tasks and reviews; development agent for dev tasks; UI & UX agent for UI changes; test agent must pass every task. If testing fails, the task starts over.

# 1. General overview of the changes
- **Navigation**: Workflow editor keeps its layout: left = node palette, center = canvas, right = node options.
- **Node categories**: `TRIGGERS` and `STEPS` become `WHEN`, `OPERATORS` and `DO` (in that order). All nodes are distributed in these categories.
- **Timing & clocks**: use the OS clock, but also user-defined clocks (other timezones). See "Clocks".
- **Background work**: workflows can keep running in the background (see section 4).

## 1.1. Settings overhaul (this order; correct icons; never lose existing user configuration)

| Section | Setting | Explanation | Keep | Changes |
| --- | --- | --- | --- | --- |
| SYSTEM SETTINGS | Files & Links | Everything about files and links | Yes | Nothing |
| SYSTEM SETTINGS | Sync & Backup | Add a GitHub repo to sync user options/preferences | Keep, changed | Rename "Sync & data" → "Sync & Backup" |
| SYSTEM SETTINGS | Account connectors | Same menu as today, new place | Keep | Move section |
| SYSTEM SETTINGS | Vaults | All vault settings; list every vault; each vault can have a different repo to commit to | Keep, changed | Rename "Vault settings" → "Vaults" |
| SYSTEM SETTINGS | Repos | New: list the repos in the system, with sync and delete | New | |
| SYSTEM SETTINGS | Queues | New: no queues yet, "coming soon" message | New | |
| SYSTEM SETTINGS | Calendars | New: list all calendars; show clearly if it's a Google calendar; sync and delete | New | |
| SYSTEM SETTINGS | Boards | New: list all boards; show clearly if it's a GitHub project; sync and delete | New | |
| SYSTEM SETTINGS | Echoes | New: list all echoes, clearly showing the echo type; go to echo, chat with echo | New | |
| SYSTEM SETTINGS | Workflow | New: list all workflows; show in how many monitor schedules each one is present; go to workflow, go to monitor. Also holds the "run workflows in the background" option (section 4) | New | |
| SYSTEM SETTINGS | Clocks | New: shows the OS clock; create clocks in other timezones; clocks are used by the monitor / schedules | New | |
| VISUALS | Appearance | Same as today | | |
| VISUALS | Terminal | Same as today | | |
| VISUALS | Editor | Same as today | | |
| (bottom) | About Brain2 | Repo link and app site only; at the bottom of the settings list; replaces "About" | New | |

Remove the "System prompts" and "Agent prompts" placeholder sections.

# 2. Git sync behavior
Today vault sync saves everything on `main`. Many modules will sync to the same repo, so content goes to dedicated branches:
- Vaults: `brain2-vaults/<vault_name>/main` (multiple vaults in one repo). Merging changes may use new branches or squash-merge into that branch.
- System config: `brain2-configs/main`
- Markdown calendars: `brain2-calendars/main` (all calendars together)
- Markdown boards: `brain2-boards/main` (all boards together)
- Echoes: `brain2-echoes/main` (all echoes together)
- Workflows: `brain2-workflows/main` (all workflows together)
- Monitor schedules: `brain2-monitor/main`

What is saved:
- Vaults: all markdown and other files inside the vault folder.
- System configs: one JSON file, without passwords/secrets. The user can import and export it.
- Markdown calendars: each calendar is a JSON file.
- Echoes: each echo is a JSON file with all its options.
- Workflows: each workflow is a JSON file with everything inside.
- Monitor: JSON file(s); in general one monitor with multiple schedules.

# 3. Workflow nodes
Sections in order: `WHEN`, `OPERATORS`, `DO`. A node can have multiple outgoing connections (drag several exits from one node to trigger several nodes).

## 3.1. "When" nodes (in this order)
| Name | Small description | Full description | Options | Notes |
| --- | --- | --- | --- | --- |
| Run manually | You have to press to run. | The user clicks to run the workflow | Node name | |
| On Schedule | Runs every N moments | Runs on a schedule; attached to the monitor | Node name; Clock = OS or a user-created clock; Schedule widget mimicking Google Calendar/Meet's recurrence widget | Widget produces a CRON expression; toggle to type a CRON expression manually |
| Always on | Keep this workflow always working | Always runs, re-running from time to time | Adapt the other timing options to work non-stop | |
| File changed | Watch for a file change | User picks a file inside a vault; if it changes, the workflow triggers | Node name; File to watch (file search widget, vault files only); Watch time (default 60 s) | Watch time = how often to check; must be attached to a schedule to work; change detected by MD5 |
| Repo changed | Look if a repo has changed | User picks a repo and branch to monitor | Node name; Local or Remote; Repo (local: folder/repo picker; remote: URL); Branch; Watch time (default 60 s) | Validate that the repo exists in both cases |
| Calendar event | React to calendar | Fires for an event happening during the day of the trigger | Node name; Calendar; Event (pick an event, or a date + hour: anything happening then triggers); Time to execute = event time or custom | Custom = a custom schedule |
| Message | Everytime a message comes | Nothing to do now, leave as is | — | — |

## 3.2. "Operators" nodes
| Name | Small description | Full description |
| --- | --- | --- |
| IF | Test a condition. | Two exits: TRUE and FALSE |
| CASE | Test multiple conditions | Several conditions in one node; exits TRUE and FALSE |
| AGGREGATE TEXT | Aggregate multiple messages | Combine several messages into one bigger message |
| SET VARIABLE | Set a sys variable | Set a variable used by every terminal from then on |
Operators connect with WHEN and DO nodes (design how conditions read values from previous nodes' outputs).

## 3.3. "Do" nodes
All take WHEN and OPERATOR nodes as input. Owner: "make sure to do your best".
- Write a doc
- Update a doc
- Ask a echo
- Run in terminal
- Beep a sound
- Open a file

# 4. Background workflow & Monitor
- Monitor: keep today's UI, improve it: day, week and month views, Google Calendar style.
- Below: an execution log of all runs, clearly showing whether a run was manual or triggered by the workflow.
- Option (in Settings → Workflow) to run workflows silently in the background:
  - The user can use the app normally while the monitor keeps running.
  - Minimized: workflows keep running.
  - Works on macOS, Windows and Linux.

# 5. Other fixes
- In a `>` blockquote it's impossible to have a child bullet point; the editor misbehaves.
- Sometimes after typing `#` (tag autocomplete), Enter doesn't accept the highlighted suggestion.
- Google account sign-in may expire; auto-refresh every time the user opens the app.
- Review every user-facing word in the app for typos / wrong spelling.
- Markdown tables: more freedom to copy/paste, like Obsidian: select multiple rows/columns (cells) with the mouse, copy and paste them.

# Decisions taken with the owner
- Background: when the setting is ON and the window is closed, BRAIN2 stays in the tray / menu bar and keeps running workflows. No start at login. When OFF, closing behaves as each OS normally does (macOS keeps the app in the Dock; Windows/Linux quit).
- Vault branch migration: the first sync with the new scheme creates `brain2-vaults/<vault>/main` from the vault's current content; the old `main` is left untouched.
- Process: full team per card (PM, dev, UI, test); cards are issues in brain2app/app-brain2 on an org Project "BRAIN2 – Wave 4".
