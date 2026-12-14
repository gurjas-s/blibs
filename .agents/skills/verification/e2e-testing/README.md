# Verify the Muse service

Run `npm ci`, `npm run build`, and `npm exec -- playwright-core install chromium`
with Node.js 24. Run `npm run e2e:built`. The
[Muse smoke test](../../../../tests/e2e/muse.spec.ts) serves mock pages in a
temporary profile. It uses the Muse layout with the side-chat list already
open. The mock list uses a stream writer before it displays the chats. It checks that first sync imports existing messages without
sending a reply. It then checks a new request, a reply in its source side chat,
and a fresh-page receipt without a second send after restart. The fixture
checks that the worker closes the browser after a sweep and opens it again
when a harness result becomes available before the next sweep. The delivery
unit tests cover offline receipt checks, delayed confirmation, and failure
of one conversation while another reply is delivered. A fake Codex command
checks dispatch and the result in the same chat. On macOS or Linux, set
`BLIBS_TEST_LIGHTPANDA=1` to run the worker test against Lightpanda. A second
fixture checks the state handoff, composer actions, and restore of updated
local storage across a Lightpanda restart. The worker fixture also checks that the main
chat receives its reply while the side-chat list stays on its loading screen.

## Authenticated Muse check

Use the [authenticated provider workflow](../SKILL.md#authenticated-provider-checks).
Run `npm run build` in the worktree under test. On the agent Mac,
`blibs-agent` runs that checkout's built CLI with the shared test profile
in `~/Library/Application Support/blibs-agents`. The profile keeps sign-in,
settings, and history across builds. Restart your worker after each build.
Check `blibs-agent status` first. If another agent owns the worker, wait
for it to finish. Do not stop another agent's process.

If sign-in expires, run `blibs-agent login`. Agents may read `EMAIL_MUSE`,
`PASSWORD_MUSE`, and `PROTON_URL` from the ignored local `.env`. If the
worktree lacks this file, check the main checkout. Use the dedicated
account for Muse and an isolated browser for Proton Mail. Enter the latest
Muse login code in Muse. Close the mail session. Read values in memory.
Never print the file, pass secrets as command arguments, or capture the
login screens. Do not reset the password or change account settings.

On other machines, set `BLIBS_HOME` to a dedicated test directory, install
Chrome or Edge, and run `npm run setup -- --no-start`. Use
`node build/src/service/cli.js` in place of `blibs-agent`.

1. Check `blibs-agent config show`. Use an isolated project. For harness
   changes, enable the real affected CLI with restricted permissions.
   Remove test command overrides from the worker environment. For example,
   unset `BLIBS_CODEX_COMMAND` and check `codex login status` for Codex.
2. Run `blibs-agent run`. Wait for `blibs-agent status` to report `ready`.
   In a new Muse side chat, send `/device agentcheck @blibs` with a unique
   suffix. Use the configured device name. Omit the prefix for an unnamed
   device. Check that the introduction appears once.
3. For a harness change, put a unique test value in a project file. Ask
   Muse to use the harness to copy the file and report its contents.
   Keep the value out of the request. Check the command Muse sends,
   compare both files, and confirm the value appears in the same chat.
   For delegation changes, check that Muse preserves the request and
   adds no implementation steps. Exercise the affected follow-up paths.
4. Check `blibs-agent replies` for one attempt and a sent status per reply.
   Restart your worker. Check that it returns to `ready` without another
   sign-in and that the reply count stays the same. Stop your worker and
   restore the prior settings. Remove only your test files.

Report which real components ran, the observed result, and any blocked
steps. Keep private chats and credentials out of evidence. The
[relay tests](../../../../tests/relay.test.ts) and mock browser tests
supplement the live check.

## Check harness permissions

Run `npm run check`. The [service tests](../../../../tests/service.test.ts)
check the default and saved modes and inspect the launch arguments for all
three harnesses. Run `npm run e2e:built`. The mock worker changes the Codex
mode to `restricted` after startup. The fake Codex command checks for the
workspace-write sandbox and rejects the approval bypass flag.

## Check model suggestions

Run `npm run check`. The Codex relay test sends `--model astra-6.3` to a
mock catalog. Check that the first choice is `gpt-6.3-astra`, followed by
`gpt-6.2-astra` and `gpt-6-astra`. The request must leave the session list
empty. The test then sends an exact model ID to start a session.

## Check computer selection

The mock composer delays the Send button after input. Check that the worker
waits for it and submits once. The worker uses regular Lightpanda settings for sync and delivery.

The mock worker test sets the device to `desk` during sync. It checks that
only the assistant task for `desk` runs and that the introduction includes
the device prefix. The [service tests](../../../../tests/service.test.ts)
check name validation, user labels and unnamed installations.

For a signed-in check, use the isolated setup above on two computers.
Set the names with `blibs config set device desk` and
`blibs config set device laptop`. Send `/device desk @blibs` in the test
chat. Check that only the desk outbox has a new reply. Repeat for laptop.
Send `@blibs /devices` and check for one reply per computer. Check each
name and its enabled harnesses. Ask Muse to list projects on one computer.
Check that only the selected computer replies.

## Measure service memory on macOS

Leave all harnesses disabled. Run the service with the default sync interval
and wait for `ready`. Use the service PID from `blibs status` and
`ps -axo pid,ppid,comm` to find the Lightpanda child during a sync.
Pass the worker PID and any active Lightpanda PID to macOS
`footprint --noCategories`. Sample during and between syncs. Between syncs,
only the worker should remain. Report the range and machine. Exclude the
browser that sends the test message.

## Measure a harness and live reply on macOS

Build blibs with Node.js 24. Sign in to Muse with `blibs login`. Install
and sign in to Codex, Claude Code, and OpenCode. Use a dedicated, saved Muse
side chat with at least one user message. Copy its `https://muse.ai/thread/…`
URL after you reopen the chat from the side-chat list.

Set `BLIBS_PERF_THREAD` to that URL. Set `BLIBS_HOME` if the signed-in profile
is in a separate directory. Check the target before sending:

```sh
npm run perf:muse -- --check
```

Run all three harnesses, or pass one or more harness IDs:

```sh
npm run perf:muse -- --send
npm run perf:muse -- --send codex
```

This test runs each real adapter in a temporary project. It uses the saved
model setting for each harness. Each successful run posts one synthetic
reply to the test chat and checks for its receipt after a fresh page load.
The messages remain in the chat. If a run reports an unconfirmed reply,
check the chat before you run it again.

Each output line gives the sample count, median total, and peak breakdown
for three phases. The phases are the harness run, live reply delivery, and
idle after Lightpanda exits. The peak groups all processes from the same
sample. Values are in MiB. The output excludes other services, chat text,
and login data. A failed run reports an error and keeps any measurements it
collected. Compare runs on the same machine with the same models and test
chat.

### Measure sync without sending a reply

Run `npm run perf:muse -- --sync` on macOS with a saved Muse session.
The benchmark uses a temporary profile. It measures the initial main and
side chat sync and then measures idle with the worker still running. The
initial sync imports history without dispatching commands or sending replies.
No test chat URL is required. Check that the result has `"ok":true` and
compare `phases.sync.peak.total` across runs. The peak is the largest
combined sample of Node and Lightpanda, in MiB. Add `--max-sync-mib 100`
to make the command fail when the sampled peak reaches or exceeds 100 MiB.

Check that `browserMode` is `regular`. The worker closes Lightpanda between
syncs. The mock test also checks recovery after a browser disconnect and service restart.

Use `--stress 8` to repeat the live sync with eight fresh profiles copied
from the same signed-in session. Add `--max-sync-mib` with a limit to check
the peak of each run.

```sh
npm run perf:muse -- --sync --stress 8
```

## Check effort on each harness

Run `npm run check`. The [relay tests](../../../../tests/relay.test.ts) use
fake commands. Check omitted effort, `--effort default`, low, medium, and
high on both `/new` and `/resume`. Resume each session with a different
level. Check that the session ID stays the same and the prompt excludes
the option. Invalid and repeated levels must start no task.

- OpenCode removes the saved `#medium` suffix for default effort and
  replaces it for an override.
- Codex uses `model_reasoning_effort` for overrides. Check that a local
  preference does not replace the default from the model catalog.
- Claude Code uses `--effort` for overrides. The default uses
  `CLAUDE_CODE_EFFORT_LEVEL=auto`.

For the [authenticated Muse check](#authenticated-muse-check), ask Muse
to put the option after any `--model` value and before the file task.
Check both the new session and a follow-up. Use a model that supports
all three overrides. Check the recorded effort in the harness turn or
the provider request when available. A correct reply alone does not
show which effort the harness used.
