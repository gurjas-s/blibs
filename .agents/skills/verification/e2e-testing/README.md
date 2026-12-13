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

Install Chrome or Edge for the live check. Use a dedicated signed-in test
account and an isolated directory. Use
`BLIBS_HOME` on each CLI command. Run `npm run setup -- --no-start` and
sign in. Use a temporary projects directory and leave harnesses disabled for
a chat-only check.

1. Close the setup window and run `npm start`. Wait for `blibs status` to
   report `ready`. In a checkout, run `node build/src/service/cli.js status`.
2. Open Muse in another browser session or on a phone. Send `@blibs` with a
   unique suffix in a test conversation.
3. Check that the introduction appears once in that conversation. Check
   that the outbox record has status `sent` and one attempt.
4. Restart the service. Check that it returns to `ready` without signing
   in again and leaves the reply count unchanged.

Use the [relay tests](../../../../tests/relay.test.ts) for named sessions and
the project, model, and harness selection cases. Use an isolated project
if you test with an actual harness. Do not capture real chats or credentials
in screenshots, logs, or committed files.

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

## Check OpenCode effort

Run `npm run check`. The OpenCode effort tests in the [relay suite](../../../../tests/relay.test.ts)
use a saved model of `provider/model#medium`. For both `/new` and `/resume`,
check that omitted effort and `--effort default` pass `provider/model`.
Low, medium, and high must replace the suffix for one task. Check that
invalid or repeated options start no session.
