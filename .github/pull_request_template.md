<!--
Thanks for contributing! Two notes so the review goes quickly:
- On a first pull request GitHub waits for a maintainer to approve the CI run,
  so a missing CI result at the start is expected.
- What Venice does depends on the account's plan and changes over time, so say
  what you measured, on which plan, and when.
-->

## What and why

<!-- The problem, with a repro if there is one. Link the issue if there is one. -->

## Change

<!-- What the change does, and anything you chose not to do. -->

## How it was checked

- [ ] `VENICE_WEB_PORT=9 npm test` passes (the port keeps the live smoke test away from a proxy you may have running)
- [ ] Checked live through the proxy, or the reason it could not be

<!--
If checked live: the model(s), the route (agent or classic), the Venice plan
(Pro or free), and the log lines that show it working.
-->

## Checklist

- [ ] No runtime dependency added, no new host contacted, no new cookie sent upstream (CLAUDE.md, "Invariants")
- [ ] `src/lib/emulate.mjs` stays pure, and any new broken reply shape is added to `test/fixtures/real-replies.mjs`
- [ ] `docs/PROTOCOL.md` updated if upstream behaviour changed, `docs/TROUBLESHOOTING.md` if an error users see changed
- [ ] A line in `CHANGELOG.md` under Unreleased
