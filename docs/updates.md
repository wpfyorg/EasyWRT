# EasyWRT updates

**Settings → Management → Updates** updates the EasyWRT web interface package (`luci-theme-easywrt`) without flashing OpenWrt firmware. Firmware updates remain separate under **Devices** and the router's OpenWrt pages.

## What you see

- **Installed** and **Latest** versions, with the latest changelog.
- **Check now** for a manual check.
- **Check for updates automatically** (on by default): the router checks every 6 hours. An error is retried after an hour. The check asks the EasyWRT release site for `update.json` and `update.json.sig`; it sends no router or network details.
- A header notification when a newer signed release is available. It links to **Settings → Management → Updates**.
- **Update now** only after an explicit confirmation. Nothing is installed automatically.

Checks and updates need OpenWrt's `usign` tool and the release public key at `/etc/easywrt/update.pub`. If the key is not installed, checks fail with a clear message and **Update now** is unavailable.

## How an update runs

1. The router downloads `update.json` and `update.json.sig` over HTTPS and verifies the signature with `usign` and `/etc/easywrt/update.pub`. The metadata is also checked for schema, version format, package filenames and SHA-256 digests.
2. It downloads **both** the running version's package and the new version's package, verifies their sizes and SHA-256 hashes against the signed metadata, and keeps them in a private temporary directory.
3. Only after both packages are verified does it install the new APK (with `apk --no-network add --force-non-repository --allow-untrusted`) or IPK (with `opkg install`). The package manager does not use remote scripts.
4. It checks health: the installed package version matches the new version, the EasyWRT assets and rpcd plugin exist, the EasyWRT theme is selected, and `ubus call easywrt dependencies` answers.
5. If the install or health check fails, it installs the staged running version again (`opkg --force-downgrade` when rolling back an OPKG install) and checks its health. The result is shown in the Updates section.

The install job runs as a separate procd service (`easywrt-update-job`), so reloading rpcd or closing the browser does not stop it. The page polls status and shows the current step.

## Release metadata and signing key

The release process publishes two files together under `packages/`:

- `update.json` — schema 1, `latest`, package entries for each listed release (APK and IPK filenames, SHA-256, size) and the changelog text.
- `update.json.sig` — an OpenWrt `usign` signature of `update.json`.

The router pins the public key. Before shipping a release that uses the in-app updater, the release owner must:

1. Generate a production key pair once on a trusted machine with OpenWrt `usign -G -p update.pub -s update.key` (or an existing approved OpenWrt key). Keep the private key offline and out of the repository, CI logs and routers.
2. Put the public key in the package at `/etc/easywrt/update.pub` (and keep the same key for future releases, or ship a deliberate key-rotation mechanism before changing it).
3. Build and sign metadata with the existing private key:

```sh
python3 packaging/release-update.py --version 1.1.0-r19 \
  --apk dist/luci-theme-easywrt-1.1.0-r19.apk \
  --ipk dist/luci-theme-easywrt_1.1.0-r19_all.ipk \
  --rollback-version 1.1.0-r18 \
  --key /secure/update.key --public-key /secure/update.pub
```

The tool never generates keys. It preserves earlier releases in an existing `packages/update.json`, hashes the packages, embeds `CHANGELOG.md`, signs `update.json`, and verifies the signature with the matching public key before finishing. Use a separate throwaway key for tests. The release version must have a heading in `CHANGELOG.md`, because the tool embeds that file in the signed metadata.

The public key shipped with r19 has `usign` fingerprint `eec189a3eaed1d82`. Keep using the matching signing key for subsequent releases. Never include the private key in a package or commit it to the repository.

## Pilot packages and the public channel

For an r24 → r25 pilot transition, include the **r24 set** and the complete r25 package directory when building signed metadata. The r24 updater rejects unknown module IDs, so the transition metadata omits the new Analytics entry. Existing packages still upgrade and roll back as a matching set; install Analytics separately from the r25 catalog. Do not use the transition feed for routers already running Analytics. A subsequent r25-only feed needs the complete r25 set for rollback. This does not change the public installer or publish a feed.

The public updater described above is unchanged: it updates the bundled `luci-theme-easywrt` package from the signed release metadata channel. The opt-in split pilot is **not publicly available** and has no public update channel. Its add-on install/remove actions use a separate signed pilot catalog (`easywrt-pilot-catalog`) verified with `usign` against `/etc/easywrt/addons.pub`; without the catalog or a valid signature, mutations stay disabled. The catalog and packages are staged locally on a disposable guest or test router, not downloaded from a public feed.

For split installations, the updater requires signed matching package sets for both the running and target releases, stages every artifact, records a recovery journal across interruption and rolls back the whole set on failure. A staged installer helper (`packaging/pilot/stage-install.sh`) preflights, stages and applies or rolls back a compatible set with a single package-manager command; preflight guards reject missing, duplicate, unsafe or low-space sets before mutation. For bundled migration it requires the full set, refuses the pre-cortex 1.0.0 layout, records the bundled rollback package, snapshots targeted managed EasyWRT configuration and pre-existing sidecars, preserves service enabled/running state for previously installed managed services, and journals the transaction so an interrupted apply or rollback recovers preserved state; ambiguous or conflicting sidecars are preserved for explicit recovery rather than deleted. Direct native downgrades are unguarded. These paths are host/unit tested and the split updater smoke passes for APK and OPKG, but real OpenWrt `procd`/`ubus` detached execution and real OPKG `lockf` contention remain pending guest validation. Public migration, public channel and public rollout remain gated.

On OpenWrt 25.12.6 AX6000, signed Speed Test removal and reinstall worked through authenticated LuCI on the r21 full APK set, alongside the r19 bundled → staged r20 → r21 upgrade. That r21 check did not include a reboot. In the later r22 check, all 16 packages persisted after reboot and AdGuard Home and externally managed uSteer were running. Public migration and default installer/updater changes remain gated.

## Limitations

- Packages remain unsigned by the APK/OPKG package manager; the updater trusts the package hash only after the signed metadata passes `usign` verification. Compromise of the release signing key would compromise updates.
- The signed metadata has no expiry or anti-replay counter; an older signed release is not offered because updates only move to a newer version.
- The rollback package must be listed in the signed metadata. If the running version is not listed, **Update now** is unavailable rather than installing without a rollback path.
- Health checks verify package version, local assets, theme selection and the EasyWRT rpcd object. They do not exercise every page or radio feature. The browser may need a reload after an update because the web assets changed.
- EasyWRT does not flash OpenWrt firmware. AP firmware updates remain separate under **Devices**.
- r18 and earlier have no in-app updater. Upgrade them with the installer or package manager; the r19 updater was tested with local signed fixtures in isolated OpenWrt APK and OPKG VMs.
- Pilot limitations: direct `apk del` ignores pre-deinstall hook failures (use the signed add-on action); direct native downgrades and unguarded native core-only installs bypass the guarded wrapper; cloud uploads and the initial managed installation, removal and reinstallation of AdGuard Home and uSteer on hardware remain unverified. The r22 reboot required manual mesh reconnection and did not remount USB log storage.
