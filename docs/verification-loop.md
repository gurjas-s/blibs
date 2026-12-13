# Verification loop

Build and run the unit and relay tests with `npm run check`. Run
`npm run e2e:built` for changes to setup, browser sync, or delivery.
For changes to the build, run `npm run verify:clean-build`.

Use the [Muse service guide](../.agents/skills/verification/e2e-testing/README.md)
for signed-in checks. Use the [relay model guide](../tests/specs/README.md)
for applicable formal checks. Verify both Linux and Windows jobs for a
pull request.
