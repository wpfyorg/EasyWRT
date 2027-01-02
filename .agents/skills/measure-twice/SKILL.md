---
name: measure-twice
description: How to diagnose, fix, test, cross-check and submit a change to EasyWRT. Use for every bug report, fix, feature and pull request review or takeover in this repository.
---

# Measure twice, cut once

EasyWRT runs on the box that gives a home its internet. Green tests have missed real bugs here many times, so every step below asks for proof from the thing itself.

Follow the steps in order. A docs-only change needs steps 3, 5 and 6. Skip another step only if it can't apply, and say so in the pull request.

## Safety first

- **Pick the router by risk.** You can test on a router in daily use if its owner agrees, you have a backup and the test can't cut the internet or lock anyone out. Use a spare router for anything that can: WAN, LAN, VLAN, firewall, Wi-Fi, SSH, login, upgrade and recovery tests.
- **Ask the owner before** you install, restart networking or the firewall, or change a setting on a router in use. A yes covers that one action, not the next one.
- **Keep private data out** of commits, pull requests, screenshots and logs: addresses, MACs, device names, SSIDs, tokens, passwords. Read a password inside a command; never print it.
- **Give risky tests an automatic undo.** Before a WAN, LAN, firewall or SSH test, start a script on the router that restores the old config after a few minutes and reloads the services that use it. Start it with `setsid`, or from cron or procd: a job started over SSH can die with the connection.
- **Don't overwrite work.** Check `git status` first, use your own branch or worktree, and never force-push.

## 1. Reproduce and measure

1. Write down what the person saw, on which page, and since when.
2. Check the state of the router: EasyWRT and OpenWrt versions, target, and the settings in the [edge case list](#edge-cases).
3. If it worked before, find what changed. Compare config files and their dates with an older backup. Don't assume the last release did it, and don't rule it out.
4. Compare the page with an independent source. For a wrong number, create a known amount of traffic and read every counter on the way.

   Example: a 50 MB download moved the kernel's WAN counter by 0.6 MB and the switch port's counter by 57 MB. That showed the cause in one test.
5. For a slow or stuck page, find the limit that is full before you blame the last merge. Three hung helper calls once held all the web server's script slots, so every page waited, and the newest change had nothing to do with it.
6. State the cause only when a measurement shows it. Until then call it a guess.

## 2. Decide on the smallest fix

- Read the code from the page to the backend to the system file. Fix the layer that is wrong.
- Leave shared code alone if a local fix does it. Before you change a shared function, find everything that calls it.
- Look for the same fault elsewhere. A wrong counter in the live graph can also be wrong in history, monthly usage and per-device rates.
- See how similar projects solve it. Copy code only under its license, with credit.
- Don't ask people to switch off a router feature so that our numbers fit. If a value can't be right, say so on the page instead of showing it as a fact.
- A new dependency, stored setting or service needs agreement first.

### Stop: is this over-engineered?

Be pragmatic. Answer these before you write code, and again before you open the pull request. If one answer is wrong, cut the change down first. This blocks the pull request like a failing test does.

- **Would a home user run into this?** If not, leave it out, even when a reviewer suggests it. Security, data loss and lockouts always count, and so do broken builds, tests and docs.
- **Does something already do it?** Look in the panel, OpenWrt and the installed packages first.
- **Is the size in proportion?** One counter, one label or one wrong message shouldn't need hundreds of lines. If it does, stop and ask.
- **Does every new layer, option, cache, lock, retry or helper fix a problem you have seen?** "Might be useful later" isn't a reason.
- **Can it fall back simply?** When something is unclear, keep today's behavior instead of handling every variant.

Example: reading one hardware counter took more than 400 lines in the first version, with maps of all devices and lists of bad ports. Following the default route down to one port, and using the old counter when anything is unclear, does the job in about a quarter of that.

Pragmatic doesn't mean careless. Never cut input checks, permissions, backups, error messages or the test that proves the fix.

## 3. Build it

- One problem per pull request, one logical change per commit.
- Write a test that fails without the fix. Run it once against the old code to be sure.
- Never delete or weaken a test to get a green run. If a test is wrong, explain why in the commit.
- A test that fails now and then can be a real bug. Trace how it fails before you call it flaky or "test only".
- After you cut or simplify code, test the feature again. A cleanup here once stopped events from being recorded.
- For visible changes, follow the UI rules in AGENTS.md and look at the page yourself at 1280 and 390 px: normal, empty, loading, error and read-only.

## 4. Test it

- Run the [tests](../../../docs/testing.md) for what you touched. Run independent parts side by side.
- **A skipped test is not a pass.** Without `ucode` many Python tests skip themselves. Read the count. A checker that looked at 0 files has proved nothing either.
- CI must be green on the exact commit you submit. It also runs more than one ucode version.
- Test on a real router if the change touches the network, firewall, DNS, counters, packages, services, boot, or timing. Do the real action: save the rule, then try to open the blocked site from a device. "The config was written" proves nothing.
- Do the person's whole sequence, not each step alone. Clear worked and restore worked, but restoring after a clear could never work.
- Restart the router for real and check again.
- If you changed stored settings or packaging, upgrade from the version people run now, with real old settings on it. Then go back and forward again.
- Write down what you didn't test.

## 5. Cross-check

- Someone other than the author reviews the diff. If a coding agent wrote it, use a model from a **different lab** for the review, not the one that runs the main or the working thread. Models from one lab tend to miss the same things. Give the reviewer the diff, the goal, the edge cases and the [reviewer instructions](#instructions-for-the-reviewer), not your conclusion.
- Check every finding against the code. Fix what a home user can hit. Answer the rest with a reason.
- Check reports of success too, including your own: read the diff, count the tests, look at the picture, repeat the key measurement. Don't pass on a claim you didn't check.
- After fixes, read the new diff. Fixes bring new bugs, so go back to step 4 for what changed.

### Instructions for the reviewer

Paste this into the task of a reviewing agent. It applies to people too.

> Be pragmatic. Look for problems a home user can really hit: wrong results, lost data, lockouts, security holes, broken upgrades, slow or stuck pages.
>
> - For each finding give the file and line, the steps that trigger it, what the user sees, and the smallest fix. If you can't name the steps, leave it out or mark it as a question.
> - Don't ask for new layers, options, caches, locks, retries or helpers unless a problem you can show needs them. Don't ask for handling of cases that can't happen.
> - Report over-engineering as a finding: code that can be deleted, a feature nobody asked for, something the panel or OpenWrt already does, a change too big for its problem.
> - Don't trade safety for size. Input checks, permissions, backups, error messages and regression tests stay.
> - Skip style, naming and refactoring wishes, and anything outside this change.
> - Check that the tests fail without the fix, and that none were removed or weakened.
> - Put the worst problem first. "No problems found" is a good answer. Don't fill the list.

## 6. Open the pull request

Contributors can't merge or release. Your work ends with a pull request a maintainer can merge without guessing.

1. Open it **as a draft**: `gh pr create --draft`.
2. Meet every condition in [CONTRIBUTING.md](../../../CONTRIBUTING.md): one problem, commit and title format, filled-in template, screenshots for visible changes, test results with skipped tests named.
3. Get CI green on the current head, and merge `main` if there is a conflict.
4. Answer and resolve every review thread. Automatic reviews may skip drafts, so ask for one or run one yourself.
5. Say what you tested, where, and what you didn't test.
6. Once all of this is done, mark it ready yourself: `gh pr ready`. Don't wait for a maintainer to do it. If you push a larger change later or a check fails, set it back to draft with `gh pr ready --undo`.

When you take over someone's pull request, keep their commits, merge `main` into the branch, and check that nothing from `main` got lost: `git diff origin/main` should show only this feature.

## Edge cases

Go through this list for every change, and test the lines your change touches. [docs/edge-cases.md](../../../docs/edge-cases.md) explains each case, how to check it, and the gaps we know of.

**Traffic and counters**
- Test with offloading **off**, **software** and **hardware**. Hardware-offloaded traffic bypasses `/sys/class/net/*/statistics`, and connection tracking reports it late or wrongly.
- Counters restart at zero after a reboot and can wrap. A change of source must not draw a spike.
- The WAN can be a switch port, a VLAN, PPPoE on top of a port, Wi-Fi or a modem. Names differ on every model.
- Check that numbers are possible. Internet usage can't exceed what the WAN port moved, and an average of 1 or 2 bytes per packet means the counters are broken.

**DNS and blocking**
- AdGuard Home can answer clients directly or sit behind dnsmasq. Behind it, every query comes from the router, so per-device rules can't work.
- Use IDs from the real AdGuard Home catalog. An unknown ID blocks nothing and gives no error.
- Test IPv4 and IPv6 answers. Leave entries that the user made by hand alone.
- Never say "blocked" when the last update failed.

**Upgrades and stored data**
- Old settings, switched-off features, a setting for a network that no longer exists, a half-finished save, a downgrade and a second upgrade.
- A failed import must not lock the page or count as an empty config.
- After a reboot without a USB drive, local history is empty. Don't let it replace a fuller copy elsewhere.
- A newer, emptier or shorter list isn't always the right one. Check before you overwrite.

**Time and power**
- The clock is wrong right after boot and can jump. Schedules can pass midnight.
- Power can fail during any write: write to a temporary file, then rename. The rename prevents half a file, but the new data can still be lost until it is synced to flash.
- Two changes within one second leave the same file time. Don't rely on the time alone to notice a change.
- Flash wears out and RAM is small. Don't write every few seconds.

**Running on OpenWrt**
- Commands you know may be missing, for example `timeout`, `diff` or some `tar` options. Check with `command -v` on a release image.
- `rpcd` answers one call at a time and web server slots are few. One slow call freezes every page.
- A helper service can hang. The page must still open, without old numbers shown as live.
- In ucode, functions must be declared before use, and exported functions end with `};`.
- Support APK and OPKG. The base install must work when the package feed can't be reached.

**People and access**
- Read-only accounts see no active buttons, and the backend refuses them too.
- Read-only accounts must not get secrets through a side door: raw config files, Wi-Fi status, logs, exports. Hide them by value, because a password can appear in any format.
- If permissions or settings can't be read, lock the action. Don't treat it as allowed.
- Nobody may lock out themselves, the last admin or their own device.
- Apply can also switch on unfinished changes from another page.
- Two tabs open, a double click, a slow answer that arrives after a newer one.

If you find a new kind of bug, add it to docs/edge-cases.md in the same pull request, and a line here if everyone should think of it.

## Report

Keep it short and plain: what was wrong, what the measurement showed, what changed, what you tested with results, what you didn't test, and what the owner must decide. Don't call something done while a step is open.
