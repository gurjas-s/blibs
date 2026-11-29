# Verify the Muse service

Run `npm ci`, `npm run build`, and `npm exec -- playwright-core install chromium`
with Node.js 24. Run `npm run e2e:built`. The
[Muse smoke test](../../../../tests/e2e/muse.spec.ts) serves mock pages in a
temporary profile. It uses the Muse layout with the side-chat list already
open. The mock list uses a stream writer before it displays the chats. It checks that first sync imports existing messages without
sending a reply. It then checks a new request, a reply in its source side chat,
and a fresh-page receipt without a second send after restart. The delivery
unit tests cover offline receipt checks, delayed confirmation, and failure
of one conversation while another reply is delivered. A fake Codex command
checks dispatch and the result in the same chat. On macOS or Linux, set
`BLIBS_TEST_LIGHTPANDA=1` to run the worker test against Lightpanda. A second
fixture checks the state handoff, composer actions, and session restore
across a Lightpanda restart. The worker fixture also checks that the main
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

## Measure service memory on macOS

Leave all harnesses disabled. Run the service with the default sync interval
and wait for `ready`. Use the service PID from `blibs status` and
`ps -axo pid,ppid,comm` to identify the Node process and its Lightpanda child. Pass those PIDs to macOS `footprint --noCategories`.
Sample across a sync interval. Report the range and machine, and exclude
the browser that sends the test message.
