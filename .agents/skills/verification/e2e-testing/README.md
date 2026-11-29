# Verify the Muse service

Run `npm ci`, `npm run build`, and `npm exec -- playwright-core install chromium`
with Node.js 24. Run `npm run e2e:built`. The
[Muse smoke test](../../../../tests/e2e/muse.spec.ts) serves mock pages in a
temporary profile. It checks that first sync imports existing messages without
sending a reply. It then checks a new request, a reply in its source side chat,
and confirmation without a second send after restart. A fake Codex command
checks dispatch and the result in the same chat.

## Authenticated Muse check

Use a dedicated signed-in test account and an isolated directory. Use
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
`ps -axo pid,ppid,comm` to identify the Node process and its Chromium
descendants. Pass those PIDs to macOS `footprint --noCategories`.
Sample across a sync interval. Report the range and machine, and exclude
the browser that sends the test message.
