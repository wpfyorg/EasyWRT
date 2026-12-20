# EasyWRT licensing

## Original EasyWRT code

Unless a file or component specifies otherwise, original EasyWRT source code is licensed under the [GNU General Public License, version 2 only](overlay/usr/share/easywrt/GPL-2.0.txt) (`GPL-2.0-only`). You may redistribute and modify it under those terms. It comes without warranty, to the extent permitted by law.

## Third-party components

This grant does not relicense third-party code, adaptations covered by upstream licenses, data, fonts or artwork. Check the file headers and [third-party notices](THIRD-PARTY.txt) for the terms that apply.

| Component | License and notices |
| --- | --- |
| LuCI theme and application adapted from Cortex | [Apache License 2.0](overlay/www/luci-static/easywrt-license.txt), with [separate terms for some assets](overlay/usr/share/easywrt/theme-notices.txt) |
| Cortex common services, client identification, speed tests, latency and Channel AI | [GPL-2.0-only](overlay/usr/share/easywrt/GPL-2.0.txt). The modified source is in `overlay/`. |
| Device recognition rules and marks adapted from Lookout | [MIT License with Attribution](overlay/usr/share/easywrt/lookout-license.txt). See the credit requirements below. |
| Public Suffix List | [MPL 2.0](https://www.mozilla.org/MPL/2.0/). See the [activity notices](overlay/usr/share/easywrt/activity-notices.txt). |
| Fonts, icons and brand marks | [Google Sans license](overlay/www/luci-static/easywrt/fonts/OFL.txt), [brand notices](overlay/usr/share/easywrt/brand-notices.txt) and [icon notices](THIRD-PARTY.txt) |

## Redistributing EasyWRT

Keep the applicable copyright notices, license texts and modification notices. If you distribute packages or firmware, check the source distribution requirements for the GPL components too.

EasyWRT adapts code from [Arnab’s PR #76](https://github.com/TheRohit/lookout/pull/76), based on [lookout by Rohit Meshram](https://github.com/TheRohit/lookout). The [import script](packaging/import-lookout.cjs) includes the upstream files as well as the changes in the PR. Lookout’s license requires visible credit in the README or main documentation and on pages, listings and release notes that describe the distribution. A license file alone doesn’t meet that requirement.

Product names and trademarks belong to their respective owners.
