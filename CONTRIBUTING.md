# Contributing to EasyWRT

## Test your router

A [router report](https://github.com/wpfyorg/EasyWRT/issues/new?template=router-test.yml) helps even if everything worked. Include your router model and hardware revision, OpenWrt build, EasyWRT version and whether you used APK or OPKG. For an upgrade, include the previous EasyWRT version.

If something broke, tell us what you clicked or ran, what you expected and what happened. For a display issue, include your browser and screen size. If the page is blank, say whether you can still open LuCI after switching back to [Bootstrap](README.md#help-and-recovery).

Reports are public. Remove IP and MAC addresses, device names, SSIDs, serial numbers, DNS history and credentials from screenshots and logs. Don’t attach router backups, keys, cookies or tokens.

## Send a change

Submit original EasyWRT code under [GPL-2.0-only](LICENSE.md#original-easywrt-code). For changes to an upstream component, follow its existing license.

1. Read [AGENTS.md](AGENTS.md). For interface changes, read the [UI checklist](docs/ui-smells.md) too.
2. Keep the pull request to one problem. If you need a new dependency or a change to stored settings, discuss it first.
3. Work in `overlay/` for files that ship on the router. Keep the existing LuCI login and permission checks. Check for the feature you need rather than assuming a router model supports it.
4. Reproduce the problem and add a small regression test where practical. Run the relevant [tests](docs/testing.md). Rebuild the overlay before testing package contents:

   ```sh
   python3 build.py
   python3 -m unittest discover -s tests -p 'test_*.py' -v
   NODE_PATH=.work/tests/node_modules node --test tests/*.test.cjs cloudflare/worker.test.mjs
   ```

5. Describe the fix and how you checked it. Mention skipped tests and distinguish a fixture or VM run from a physical router test. For UI changes, include a screenshot with sample data.

If you change installation or removal, check both APK and OPKG, including upgrades and recovery. Use a spare router and keep wired SSH access for changes that could disconnect you.

Leave local builds, firmware, private test data and backups out of the pull request. Don’t replace published packages. Keep [licenses and attribution](LICENSE.md) with any code or assets you adapt.
