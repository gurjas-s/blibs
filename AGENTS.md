# Working on blibs

blibs runs a local Muse browser worker and sends tasks to local harnesses.
Read [README.md](README.md) before making changes.

## Architecture

- `src/service/` owns the CLI, settings, browser profile, sync, and reply
  delivery. Use typed interfaces between the browser worker and relay.
- `server/` owns history, the outbox, relay state, and harness adapters.
  The service calls these modules in the same process.
- `tests/` contains unit and relay tests. `tests/e2e/` exercises the worker
  in Chromium. CI uses an isolated profile and mock conversations.

## Development rules

- Use Node.js 24 and the committed lockfile. Keep changes typed and focused
  on one issue per branch and commit. Explain the behavior and validation in
  the PR.
- Add or extend automated tests for each new feature. Cover the main flow
  and branches with distinct outcomes. Test changes to delivery, storage,
  and session state.
- Validate Muse origins, conversation targets, and payloads before relay
  intake or reply delivery. Keep Muse credentials in the dedicated local
  browser profile. Keep credentials, cookies, session data, and real chats
  out of the repository, logs, and artifacts. Leave generated output to the
  build scripts.
- Keep `--force` in the TypeScript build so it regenerates missing output
  with the incremental cache present.

## Live verification

Test user-facing changes in signed-in Muse with the build from your
worktree. For a harness change, send a task through Muse to the real
affected harness. Check the project output and the reply in Muse. Mock
tests alone do not complete this check. Report any blocked step.

On the agent Mac, use `blibs-agent` from the current checkout. If sign-in
expires, agents may use the dedicated account in the ignored `.env` and
retrieve its login code from Proton Mail. Follow the
[live check](.agents/skills/verification/e2e-testing/README.md#authenticated-muse-check).
Keep secrets out of prompts, command arguments, logs, and artifacts.

## Skills

Follow the [validate skill](.agents/skills/validate/SKILL.md) before handing
off a change. It covers local checks, guide updates, review, and PR CI.

| Task | Skill |
| --- | --- |
| Set up a checkout or fix startup | [onboarding](.agents/skills/onboarding/SKILL.md) |
| Write or update a TLA+ spec | User-level `statechart` |
| Verify user-facing or modeled behavior | [verification](.agents/skills/verification/SKILL.md) |
| Maintain E2E and formal verification guides | [write-verification-guide](.agents/skills/write-verification-guide/SKILL.md) |

When you write or change a TLA+ spec, use the user-level statechart skill to
generate or update its Mermaid diagram in `tests/specs/`. See the
[spec guide](tests/specs/README.md) for the chart workflow.

## Review

Check behavior through the normal entry point and preserve caller contracts.
For delivery and session changes, check failures, retries, and restarts for
duplicate sends or inconsistent state. For storage changes, check existing
data and recovery from partial failure. Confirm that applicable checks and
evidence are in the PR. Require both Linux and Windows `Build, lint, and test`
checks on the default branch.

Write project text in English. Use ASD-STE100 Simplified Technical English
in PRs, reviews, commits, comments, and docs. Use short, active sentences.
Use comments to explain behavior the code does not make clear.
