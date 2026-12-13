---
name: onboarding
description: Set up a fresh blibs checkout and test startup with an isolated Muse profile.
---

# Start blibs

1. Use Node.js 24. Run `npm ci` and `npm run build`.
2. Run `npm exec -- playwright-core install chromium` to install the test browser.
3. Run `npm run e2e:built` for an isolated startup and sync check.
4. For a live check, use a separate `BLIBS_HOME`. Follow the
   [Muse service guide](../verification/e2e-testing/README.md).

See the [README](../../../README.md) for personal setup and commands.
