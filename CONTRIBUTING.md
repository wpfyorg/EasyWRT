# Contributing to EasyWRT

## Test your router

A [router report](https://github.com/wpfyorg/EasyWRT/issues/new?template=router-test.yml) helps even if everything worked. Include your router model and hardware revision, OpenWrt build, EasyWRT version and whether you used APK or OPKG. For an upgrade, include the previous EasyWRT version.

If something broke, tell us what you clicked or ran, what you expected and what happened. For a display issue, include your browser and screen size. If the page is blank, say whether you can still open LuCI after switching back to [Bootstrap](README.md#help-and-recovery).

Reports are public. Remove IP and MAC addresses, device names, SSIDs, serial numbers, DNS history and credentials from screenshots and logs. Don’t attach router backups, keys, cookies or tokens.

## Send a change

Submit original EasyWRT code under [GPL-2.0-only](LICENSE.md#original-easywrt-code). For changes to an upstream component, follow its existing license.

1. Follow [the measure-twice steps](.agents/skills/measure-twice/SKILL.md), from finding the cause to checking the edge cases. They apply to everyone, with or without a coding agent. Read [AGENTS.md](AGENTS.md) too. For interface changes, read the [UI checklist](docs/ui-smells.md) and [UI patterns](docs/ui-patterns.md) too.
2. Keep the pull request to one problem. If you need a new dependency or a change to stored settings, discuss it first.
3. Work in `overlay/` for files that ship on the router. Keep the existing LuCI login and permission checks. Check for the feature you need rather than assuming a router model supports it.
4. Reproduce the problem and add a small regression test where practical. Run the relevant [tests](docs/testing.md). Rebuild the overlay before testing package contents:

   ```sh
   python3 build.py
   python3 -m unittest discover -s tests -p 'test_*.py' -v
   NODE_PATH=.work/tests/node_modules node --test tests/*.test.cjs cloudflare/worker.test.mjs
   ```

5. Commit and open the pull request using the rules below.

### Commits

Use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/): `type(scope): what changed`.

- Types: `feat`, `fix`, `docs`, `test`, `refactor`, `perf`, `build`, `ci`, `chore`, `revert`, `release`.
- The scope is the part of EasyWRT you changed, such as `wifi`, `dashboard` or `cloud`. Leave it out if the change has no single area.
- Write the subject as an instruction: `fix(clients): keep the last known uplink`, not `fixed stuff`.
- Make one logical change per commit. Use the body to explain why if the subject isn't enough.
- Mark a breaking change with `!`, such as `feat(storage)!: ...`, and explain what people must do in a `BREAKING CHANGE:` footer.

### Pull requests

Open every pull request as a draft. You mark it ready for review yourself once CI is green, every review comment is answered and all conditions on this page are met, not before. Maintainers merge and release.

Give the pull request a title in the same format and fill in the [template](.github/pull_request_template.md). Explain why the change is needed and how the logic works; don't just list files.

If anything visible changed, add before and after screenshots:

- Use the same page, sample data and window size for both. For a new page, add only the after image.
- Include desktop and 390 px phone width. Add dark mode if you changed colours or added a new page.
- Mark the changed area with a box or arrow, and say in one line what it shows. Don't cover the change with the mark.
- Show each changed state, such as an error, an empty list or an open menu. Use a short recording for motion or a multi-step flow.
- Upload images to the pull request; don't commit them just for review. If you can't upload them, say so in the pull request.

List the tests you ran and their results. Mention skipped tests and distinguish a fixture or VM run from a physical router test.

If you change installation or removal, check both APK and OPKG, including upgrades and recovery. Use a spare router and keep wired SSH access for changes that could disconnect you.

Leave local builds, firmware, private test data and backups out of the pull request. Don’t replace published packages. Keep [licenses and attribution](LICENSE.md) with any code or assets you adapt.
