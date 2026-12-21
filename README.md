<p align="center"><img src="build/icon.png" width="96" alt="Waypost"></p>

<h1 align="center">Waypost</h1>
<p align="center">A desktop hub that marks where you left off in every project, and what to do next.</p>

If you juggle a pile of repos, you lose time working out where each one stood: what was half-finished, what's
uncommitted, what changed on the remote, who is waiting on you. Waypost keeps one **next action** per project,
shows git and GitHub state at a glance, and nests related repos into groups. It runs locally, in your tray.

![Waypost demo](docs/demo.gif)

## Features

- **Projects and groups.** Add folders of repos; plain folders that hold repos become parent rows. Group by hand with
  Select mode, or use the "Part of" dropdown. Star the ones you care about and they appear on **Focus**, sub-rows included.
- **Next action per project**, plus status, deadline, tags, links and notes.
- **Git state at a glance:** branch, uncommitted changes, unpushed commits, no-remote and not-a-repo warnings.
- **Fetch on launch.** See repos that fell behind their remote and pull with a fast-forward-only button
  (refuses if you have uncommitted changes). Waypost never merges, rebases or resets for you.
- **GitHub Inbox** (via the `gh` CLI): review requests, mentions, assigned issues, your open PRs, and open PRs/issues
  per repo.
- **Notifications** for new review requests, mentions and assignments, repos that fell behind, and deadlines.
- **Ask Claude** about a project, using your own Claude Code login. Read-only (plan mode); runs inside the project folder.
- **Health** view: no git, no remote, uncommitted/unpushed work, stale "active" projects, and regenerable folders
  (`node_modules`, Unity `Library`...) weighing down your cloud-synced folders.
- **Optional folder sync**: keeps a small JSON file in a folder you choose (OneDrive, Dropbox, a git repo) so your
  stars, groups and notes survive a reinstall or follow you between machines. No accounts, no keys.
- Starts quietly in the tray at sign-in if you want it to. `Ctrl+Alt+P` shows or hides the window.

| All projects | Focus | Health |
|---|---|---|
| ![All projects](docs/screenshots/all-projects.png) | ![Focus](docs/screenshots/focus.png) | ![Health](docs/screenshots/health.png) |

## Install

Download the installer from the Releases page, or build it yourself (below). The installer asks whether to start
Waypost when you sign in to Windows; you can change that later in Settings.

> The installer is currently unsigned, so Windows SmartScreen shows a "Windows protected your PC" warning.
> Choose **More info > Run anyway**.

### Requirements

- Windows 10/11 (macOS and Linux are not supported yet)
- `git` on your PATH
- Optional: [`gh`](https://cli.github.com/) signed in (`gh auth login`) for the Inbox, PRs and issues
- Optional: [`claude`](https://claude.com/claude-code) signed in for the Ask Claude panel

Waypost works without the optional pieces; the features that need them simply stay empty.

## Run from source

```
npm install
npm start
```

If Electron's binary is missing after `npm install` (some npm versions block its post-install step), run
`node node_modules/electron/install.js`.

Build the Windows installer into `dist/`:

```
npm run dist
```

## Privacy and data

- Everything lives on your machine in `%APPDATA%\Waypost` (project list and settings).
- Waypost talks to GitHub only through your own `gh` login, and to Claude only through your own `claude` login.
  It has no servers, no telemetry and no accounts.
- Folder sync copies only metadata (name, status, next action, deadline, tags, links, notes, stars, groups).
  Folder paths and Claude chats never leave your machine. Projects are matched between machines by their GitHub
  remote and folder name, and the most recent edit wins. Anything read back from the sync file is validated first.

## Tests

An end-to-end suite drives the real app with Playwright against throwaway git repos and a throwaway data folder
(your real data is never touched):

```
npm run test:e2e              # needs git
E2E_CHAT=1 npm run test:e2e   # also exercises the Ask Claude panel (needs a signed-in claude CLI)
```

## Known limits

- Windows only for now. Opening a terminal and VS Code uses Windows Terminal / `code`.
- Deleting a project on one machine does not delete it on another (folder sync has no tombstones yet).
- Notifications are checked every 10 minutes while the app runs; GitHub has no push channel for desktop apps.

## License

[MIT](LICENSE)
