# blibs

blibs connects Muse to Codex, Claude Code, and OpenCode on your computer.
Chat on the Muse website or phone app. The blibs service reads Muse messages
and posts harness replies in the same chat. It runs Lightpanda locally
on macOS and Linux. Setup and settings use the CLI.

## Set up blibs

Use Node.js 24 and install Google Chrome or Microsoft Edge. Install and sign
in to the harnesses you want to use.
Put their commands on your PATH.

From this checkout:

```sh
npm ci
npm run build
npm run setup
```

Setup asks for a projects directory and the harnesses to enable. Each
immediate subfolder of the directory is a project. Setup opens Chrome, or
Edge if Chrome is unavailable. To choose Edge when both are installed, set
`BLIBS_BROWSER_CHANNEL=msedge` when you run setup or sign in again. Complete
Muse sign-in in the browser window. blibs saves the Muse session locally
and closes the window. On macOS, setup starts a login service. On Linux,
run `npm start` or use your OS service manager. The first run downloads a
verified Lightpanda binary. On Windows, run blibs in WSL with a Linux
Chrome or Edge installation for sign-in.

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
blibs harness permissions codex restricted
blibs harness permissions codex full
blibs status
blibs logs
blibs replies
```

Each harness defaults to `full`, including after an upgrade if you have no
saved permission setting. Muse tasks can run commands and change files
outside the project without approval. Enable only harnesses you trust.
Use `blibs config show` to check the mode for each harness.

| Harness ID | Full | Restricted |
| --- | --- | --- |
| `codex` | Skip approvals and disable the sandbox (YOLO) | Use the workspace-write sandbox without approval prompts |
| `claude-code` | Skip permission checks | Use restricted mode with automatic edits and strict MCP configuration |
| `opencode` | Use `--auto` to approve requests unless a rule denies them | Use OpenCode's configured permissions |

Changes apply to new and resumed tasks after the next sync. They do not
change a running task. Use `blibs login` when Muse needs a new sign-in.
Stop a foreground run before signing in again. On macOS, `blibs login` pauses
and resumes the login service for you. Use `blibs stop` to stop the service
and remove it from login, or `blibs start` to enable it again. To use a custom
harness command or model-server environment, run `blibs run` with those
variables set.

On macOS, blibs uses `~/Library/Application Support/blibs`. On Linux it uses
`$XDG_CONFIG_HOME/blibs` or `~/.config/blibs`. On Windows it uses
`%APPDATA%\blibs`. Set `BLIBS_HOME` to use an isolated directory.
`config.json` stores preferences. `history/` stores relay and delivery
state. The interactive profile lives in `muse-browser/` or
`muse-browser-edge/`. Lightpanda reads the local `muse-session.json` file.

If you used the Electron app, close it before setup. blibs reads the saved
project and harness settings and reuses saved harness sessions. If you
already use a browser-based version of blibs, run `blibs login` once after
upgrading to initialize the Lightpanda session.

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
- On OpenCode, Codex, and Claude Code, put `--effort low`, `--effort medium`,
  or `--effort high` after the session name and any `--model` option.
  For example, send `@codex /new $alpha first --effort high review the changes`.
  Omit effort or use `--effort default` on `/new` or `/resume` to use the
  model default for that run. The saved model stays the same.
  OpenCode needs a model ID for overrides. Set it in blibs or include
  `--model provider/model`. Default effort removes any `#variant`.
- Muse can send `@codex /new-project <name>` to create an empty project in
  the configured directory. If a project name is unclear, blibs returns a
  request ID. Muse can select it with `@codex /select <request-id> $alpha`.

The service checks the main chat and side chats about every ten seconds.
A queued reply wakes delivery between syncs. Blibs checks the reply in a
fresh Muse page and records the message ID once Muse shows it. The service saves the Muse session and closes
Lightpanda while it waits. It opens Lightpanda for the next sync or pending
reply. Keep the computer awake and online to receive requests. If blibs cannot
confirm that Muse posted a reply after a send attempt, `blibs status`
counts it as unconfirmed. Use `blibs replies` to find its ID. If the
reply is absent from the chat, stop blibs, run `blibs retry-reply ID`, then
start blibs. It checks the chat again and delivers the saved result without
running the harness again.

### Use several computers with one Muse account

Install the current version on each computer. Give each computer a unique
name with `blibs config set device desk` or `blibs config set device laptop`.
Use 1 to 32 letters, digits, underscores or hyphens. Start with a letter or
digit. Names ignore case. Check each name with `blibs config show`.
Computers with the same name can both run the same task.

Send `@blibs` or ask Muse to send `@blibs /devices`. Each named computer
replies with its name and enabled harnesses when it syncs. Muse can check
projects with `/device desk @codex`, choose a computer, and send the task
only there. For example, Muse can send
`/device desk @codex /new $alpha first Run tests`. It must use the same
computer to select a project or resume a session. Each computer keeps its
own projects and sessions. A computer that was offline can reply later.

Named computers ignore harness commands without a target. A plain `/clear` still
clears pending choices on all computers. An unnamed computer ignores
targeted commands and accepts the original syntax. Use
`blibs config unset device` to restore that behavior.

## Verify a change

Use the [verification guide](.agents/skills/verification/e2e-testing/README.md)
for the mock and live Muse workflows.

| Command | Check |
| --- | --- |
| `npm run check` | Build, lint, unit and relay tests |
| `npm run e2e:built` | Mock Muse sync and delivery. Set `BLIBS_TEST_LIGHTPANDA=1` to check the Lightpanda handoff. |
| `npm run perf:muse -- --help` | Opt-in live harness and reply memory benchmark on macOS. |
| `npm run verify:clean-build` | Rebuild the CLI and service with the incremental cache |
| `npm run test:specs` | Check the [relay model](tests/specs/README.md) with TLC |

For development, install the Chromium test browser with
`npm exec -- playwright-core install chromium`. On Linux, add
`--with-deps` if the browser needs system packages.
