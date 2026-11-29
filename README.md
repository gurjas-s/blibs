# blibs

blibs connects Muse to Codex, Claude Code, and OpenCode on your computer.
Chat on the Muse website or phone app. The blibs service reads Muse messages
and posts harness replies in the same chat. It runs locally with a dedicated
Chromium profile. Setup and settings use the CLI.

## Set up blibs

Use Node.js 24 and install and sign in to the harnesses you want to use.
Put their commands on your PATH.

From this checkout:

```sh
npm ci
npm run build
npm run setup
```

Setup asks for a projects directory and the harnesses to enable. Each
immediate subfolder of the directory is a project. Setup downloads Chromium
if needed and opens a window for Muse sign-in. Complete sign-in in that
window. blibs saves the session in its local browser profile and closes the
window. On macOS, setup starts a login service. On Linux and Windows, run
`npm start` or use your OS service manager to run the CLI.

To install the CLI from a local package, run `npm pack` and
`npm install -g ./blibs-0.1.0.tgz`, then run `blibs setup`. From a checkout,
use `node build/src/service/cli.js` in place of `blibs`.

### Change settings

```sh
blibs config show
blibs config set projects-dir ~/Projects
blibs harness enable codex
blibs harness disable opencode
blibs harness model codex MODEL_ID
blibs harness model codex default
blibs status
blibs logs
```

Changes apply on the next sync. Use `blibs login` when Muse needs a new sign-in.
Stop a foreground run before signing in again. On macOS, `blibs login` pauses
and resumes the login service for you. Use `blibs stop` to stop the service
and remove it from login, or `blibs start` to enable it again. To use a custom
harness command or model-server environment, run `blibs run` with those
variables set.

On macOS, blibs uses `~/Library/Application Support/blibs`. On Linux it uses
`$XDG_CONFIG_HOME/blibs` or `~/.config/blibs`. On Windows it uses
`%APPDATA%\blibs`. Set `BLIBS_HOME` to use an isolated directory.
`config.json` stores the preferences, `history/` stores relay and delivery
state, and `muse-browser/` stores the Muse session. If you used the Electron
app, close it before setup. blibs reads the saved project and harness
settings and reuses saved sessions. Sign in once in the new Chromium profile.

## Use blibs from Muse

Ask Muse to use a harness on a project. The existing command syntax still
works. For examples and enabled harnesses, send `@blibs` in a Muse chat.
blibs sets a baseline on first sync before it accepts new commands.

- Muse can send `@codex` to list projects or
  `@codex /sessions $alpha` to list sessions in the current chat.
- To start work, Muse sends `@codex /new $alpha first <task>`. To continue
  the session, it sends `@codex /resume $alpha first <task>`.
- Muse can add `--model MODEL_ID` before the task for a single run. Use
  `@opencode` or `@claude-code` to use another enabled harness.
- Muse can send `@codex /new-project <name>` to create an empty project in
  the configured directory. If a project name is unclear, blibs returns a
  request ID. Muse can select it with `@codex /select <request-id> $alpha`.

The service checks the main chat and side chats about once a minute. It
leaves the browser tab blank between syncs to free page memory. Keep the computer awake and online to receive requests. If blibs cannot
confirm that Muse posted a reply after a send attempt, `blibs status`
counts it as unconfirmed. Check the chat before asking for the task again.

## Verify a change

Use the [verification guide](.agents/skills/verification/e2e-testing/README.md)
for the mock and live Muse workflows.

| Command | Check |
| --- | --- |
| `npm run check` | Build, lint, unit and relay tests |
| `npm run e2e:built` | Mock Muse sync and delivery in Chromium |
| `npm run verify:clean-build` | Rebuild the CLI and service with the incremental cache |
| `npm run test:specs` | Check the [relay model](tests/specs/README.md) with TLC |

Install Chromium before the mock check with
`npm exec -- playwright-core install chromium`. On Linux, add
`--with-deps` if the browser needs system packages.
