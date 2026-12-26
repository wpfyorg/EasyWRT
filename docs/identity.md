# Client identity and marks

Public sources checked 2026-12-20. No user reports or router data are needed to refresh marks.

## What ships

- Based on lookout by Rohit Meshram (https://github.com/TheRohit/lookout). The pinned [PR 76](https://github.com/TheRohit/lookout/pull/76) head `263a6019d347a45df17fbcd8a24f34e06e2f554d` supplies 455 app entries and 71 device-brand entries. The latest release, v2.1.0 (main `2c32da6`), has 119 and 71 respectively. Every release entry matched the PR entry; the PR also has more specific model rules. It is not a newer numbered release. Lookout's `report.lua` describes a diagnostic archive, not a logo feed.
- The source credits Simple Icons **16.39.0** (CC0), local favicons and Home Assistant brand images. Of the Simple Icons SVG paths, 138 matched the source verbatim and all 138 were unchanged in npm **16.41.0**. This does not relicense the other artwork or trademarks. No new image pack is included. Keep `lookout-license.txt` and the attribution with redistributions.
- Regenerate with `node packaging/import-lookout.cjs /path/to/pinned/lookout`. The importer verifies the three JS files and license against the reviewed commit. Update hashes and provenance only after reviewing new inputs. Google uses the four original paths in an inline SVG, not an HTML SVG fragment decoded as an XML image. Other marks use local paths or embedded images; unknown clients use the EasyWRT sprite, unknown apps use initials.

## Evidence

Manual names, vendor/model aliases and icon choices take precedence. Locally administered addresses cannot contribute an OUI guess. The collector can still identify a private client from DHCP or advertised models. A catalog family guess isn't an advertised model. Unnamed clients can display local model names without enabling downloads. Recent Apple identifiers were checked against [IPSW device metadata](https://api.ipsw.me/v4/devices); only identifier-to-label facts are used offline.

[MiBeeSteward's matcher](https://github.com/Mi-Bee-Studio/MiBeeSteward/tree/main/agent-rs/crates/mibee-fingerprints/src) compiles gated service rules and extractors, with literal or fused confidence. EasyWRT does not import its code, rules or probes. It uses Cortex's local evidence and Lookout's ranked source votes, not service confidence as proof of a specific device. App rankings do not determine the owner or brand.

### Local resolution

- The collector reads Apple model IDs only on device-info, AirPlay, RAOP or Companion Link, Cast models only on Cast, and printer USB manufacturer/model pairs only on printing services. A shared playback service is not a speaker brand. A Cast receiver is not necessarily Google hardware.
- Each source can reinforce a candidate once. Equal top scores leave the disputed field unresolved rather than choosing the first packet. The browser respects conflicts, ignores stale snapshots and does not classify a device as a phone just because it uses Wi-Fi. Saved choices take precedence.
- The [brand catalog](../catalog/brands.md) contains 212 offline brand and platform marks, not a popularity ranking. MiBeeSteward's tree at 0e18f18d064d42bb142a634be46cbf63a0551606 contains project artwork and screenshots rather than a device-logo pack. No screenshots or proprietary rules were copied.
- Regenerate 2,507 curated Android model facts with `python3 catalog/android_models.py /path/to/supported_devices.csv`. The generator selects specific phone/tablet families, skips conflicting identifiers, and does not ship the original CSV. The count can change as products are added.
- Checked against [Google Play's supported devices CSV](https://storage.googleapis.com/play_public/supported_devices.csv): V2321 is vivo T2 Pro 5G; LM-G850 and 901LG are LG G8X ThinQ; MiTV-AXSO0, AXSO1 and AXSO2 are Xiaomi Mi TV. The shortened MiTV-AXS label identifies only the family, not a size or SKU. Raw hostnames remain searchable. Umbrel identifies server software, not hardware. JMSC200A alone stays as reported without inferring a manufacturer or device type.
- Hostnames that are only a factory model code (vivo V2xxx, Samsung SM-Xxxx, OPPO/OnePlus CPHnnnn, realme RMXnnnn, Xiaomi/Redmi/POCO YYMMxxxxX) are recognised by shape when the exact model table has no entry, with optional `.lan`/`.local` suffix and maker prefix. They get brand, Android and phone (Samsung SM-T/X/P tablet) at moderate confidence; the display name stays the code because no marketing name is guessed.
- An unnamed phone or tablet can show its OS, type and address. Private MACs never supply a vendor prefix. Locally recognized products use the bundled brand marks; user-selected glyphs and unknown devices retain the existing sprite.

Offline checks: `node --test tests/recognition.test.cjs tests/brands.test.cjs` and `ucode -L "$PWD/overlay/usr/share/ucode/*.uc" tests/identity.uc`.

## Optional Cortex catalog

The local Cortex reference `30b5980` and [upstream](https://github.com/dtechterminal/luci-cortex) `adc0423` use the same source-0 paths. At review, `fingerprint.uc` and the pre-extension `classify.uc` matched upstream byte-for-byte. **0 is a source ID, not a release number.** The live [devicelist.json](https://static.ui.com/fingerprint/0/devicelist.json) has no version field; the checked response contained 6,188 device and 1,384 vendor records, SHA-256 `16f834bb4e70f7a80925a4ec0de3e3d8e3382834e9595821f2c22d3f08574139`.

Verified PNG examples: [device 1](https://static.ui.com/fingerprint/0/1_51x51.png), [Samsung 96](https://static.ui.com/fingerprint/0/vendors/96_51x51.png), [Apple 320](https://static.ui.com/fingerprint/0/vendors/320_51x51.png). Not every ID has an image: vendor 1 (Others) redirected to HTML. Check content type, not just HTTP success. Neither the catalog nor remote images are bundled. The router does not download the catalog. With device icons enabled, the browser may request matched images from `static.ui.com`.

With `easywrt-addon-clientid` running, copy a trusted source-0 list (up to 16 MiB) to `/tmp/cortex-clientid/devicelist.json` on the router. Finish the copy under a temporary name before renaming it into place. To opt in, run `ubus call cortex.clientid set_settings '{"device_icons":true}'`. The collector checks for a newer list every 30 seconds and builds `fp.idx` locally. Reopen the panel after indexing. The list and index are in RAM: supply the list again after each reboot. Without a matching entry, the panel uses its built-in glyphs. To opt out, set `device_icons` to `false` with the same command.
