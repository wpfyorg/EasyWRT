# EasyWRT: modular panel and guided first installation

**Status:** Opt-in pilot in progress. Wave 1 ownership/lifecycle hardening and Wave 2 integration (service RPC wiring, existing-screen fixes, independent review fixes) are implemented and host/guest tested. The default bundled build, public installer, updater channel, published packages and public rollout are unchanged. New-screen and redesign work is paused because the Pencil MCP is blocked by the pen.dev plan usage limit; existing-screen wiring and bug fixes remain allowed.

### Wave 3 P0–P2 expansion (implemented, opt-in pilot only)

The opt-in pilot now emits 16 native packages: core, `easywrt-wifi`, `easywrt-multiap`, the five earlier add-ons/catalog, and the new optional modules below. Exact file ownership and payload boundaries are in [modular-panel-ownership.md](modular-panel-ownership.md). Public `dist/`, installer defaults, release numbers/checksums/channel and publishing are unchanged. All new modules are opt-in; core/installer/first boot do not auto-activate them.

| Key | Package | Depends | Status / boundary |
|---|---|---|---|
| `traffic` | `easywrt-addon-traffic` | core | Implemented: `cortex/nlbw.js` + moved `easywrt-nlbwmon-watchdog` init/helper; nlbwmon/nlbwmon-action ACL grants moved out of core. Never configures/deletes external nlbwmon; bounded reads; side-loaded r21 `.apk-new` collision behavior documented. |
| `latency` | `easywrt-addon-latency` | core | Implemented: config/init/executable/RPC/library/helper + `cortex-latency` ACL. No core activation; preserves disabled/config/history; malformed status rejected. |
| `clientid` | `easywrt-addon-clientid` | core | Implemented: init/executable/RPC/ACL + `clientid/*.uc`; local-only fingerprinting (remote fetch removed); basic clients/naming remain core; optional modules degrade cleanly. |
| `chanai` | `easywrt-addon-chanai` | core, `easywrt-wifi` | Implemented: config/init/executable/RPC/library/engine/sys/helper/CSS/view + package menu route and ACL. Remote AP calls guarded when Multi AP is absent; no radio writes without explicit apply. |
| `dns-activity` | `easywrt-addon-dns-activity` | core | Implemented: init, dnsmasq/AdGuard collectors, storage helper, RPC/ACL, catalog/notices, helper/view + package menu route. Opt-in marker only; never changes external DNS/AdGuard; storage/cloud helpers guarded. |
| `history` | `easywrt-addon-history` | core | Implemented: `cortex/history.js` RRD fetch/parse + rrdtool ACL moved out of core; `chart.js` loads it dynamically and returns unavailable without calls when absent. No daemon/collectd takeover and no fabricated UI. |
| `cloud` | `easywrt-addon-cloud` | core, `easywrt-addon-storage` | Implemented: cloud/sync libraries, service/helper, `easywrt.cloud` RPC/ACL + `cortex/cloud.js`. Storage works without cloud/sync files; no cloud calls/credentials when absent; config preserved on migration/removal. |
| `storage` | `easywrt-addon-storage` | core | Implemented: storage/USB/prepare libraries, helper/RPC/ACL, `cortex/storage.js`/CSS + view/menu route. Mount/log guards preserved; activity collectors still use the storage helper when present. |
| `sqm` | `easywrt-addon-sqm` | core | Implemented: `cortex/sqm.js` extracted SQM read/apply/dashboard widget; `wanform.js` loads it dynamically; sqm UCI ACL grants moved out of core. Manual WAN remains core. |

**P2 deferrals with evidence:** Network Topology remains core: it has no independent service, daemon, RPC object or ACL and composes core device/client data, recognition, VLAN UI and optional Multi AP inventory; splitting would duplicate/move shared helpers and break Core/Devices topology without Multi AP. The advanced policy/firewall UI remains core for now because it shares `fw.js` and firewall/network UCI permissions with core routing/recovery; SQM is the meaningful independent advanced feature extracted.

**Multi AP deployment polling:** polling now runs only when the module is installed and at least one AP is enrolled. Successful first enrollment wakes polling; removing the last AP stops/disables polling without deleting trust/config. Explicit disable writes `/etc/easywrt-aps/poll-disabled` (admin init disable/enable); hooks use `EASYWRT_APS_AUTO=1` so automated stop/disable never creates the marker. Ambiguous r21 migration with enrolled trust and no explicit marker repairs the missing boot link instead of inferring disabled intent.

**New-module limitations:** real router/hardware checks and real daemon binaries (nlbwmon, collectd/RRD, AdGuard Home, uSteer, curl-backed cloud) remain unverified; offline pilot/updater/migration guests now install the full 16-package set (including all 9 new modules) on APK and OPKG, while real-router installs remain unverified. Historical Statistics only reads existing external collectd/RRD files. Cloud tests make no network calls.

### Wave 1/2 implementation status

- [x] **Ownership library** (`cortex.service_ownership`): durable per-service ownership metadata, transactions and root-only snapshots under `/etc/easywrt` (`service-ownership.json`, `transactions/`, `backups/`). State contains no credentials or config contents; existing services default to `external`/`unknown`; only explicit consent records `managed` or `connected`. Covered by `tests/test_service_ownership.py`.
- [x] **AdGuard Home lifecycle** (`cortex.adguard_lifecycle`): new installations become managed only after review and confirmation, with a local-only listener and EasyWRT-created administrator (no external `:3000` wizard for supported fresh cases). Existing services require **Import and manage** or **Connect only**; saved EasyWRT accounts and upgraded r21 services are never treated as proof of ownership. Disconnect, retain-by-default removal and separate explicit purge of EasyWRT-owned data are implemented. Covered by `tests/test_adguard_lifecycle.py`.
- [x] **DNS lifecycle** (`cortex.dns_lifecycle`, `easywrt-dns-probe`): snapshots prior `dhcp` DNS settings before change, verifies local and LAN resolution, rolls back on write/reload/verification failure, preserves external DNS edits, treats connect-only disconnect as a no-op, and blocks removal of imported setups without a verified fallback when no prior DNS is known. Covered by `tests/test_dns_lifecycle.py`.
- [x] **uSteer lifecycle** (`cortex.usteer_lifecycle`): managed-by-default after explicit consent for new installs; existing services require **Import and manage** or **Connect only**. Blocks install/configure on DAWN conflict, requires an eligible main-LAN network and explicit trusted-LAN coordination consent, preserves 802.11r and unrelated settings, and retains settings/history unless separately confirmed purge. Covered by `tests/test_usteer_lifecycle.py`.
- [x] **Detached add-on jobs** (`easywrt-addons-job`, `easywrt.addons.job_status`): validated install/remove and mode-transition jobs run detached with progress, terminal results, replay protection, stale-lock recovery and restricted permissions. Host/unit verified in `tests/test_addons_jobs.py`; real OpenWrt `procd`/`ubus` detached execution and real OPKG `lockf` behavior remain unverified pending guest validation.
- [x] **Updater hardening** (`cortex/update.uc`, `packaging/release-update.py`): when split modules are installed, requires signed matching sets for both running and target releases, stages all artifacts, journals split installs across interruption, and rolls back the whole set on failure. Covered by `tests/test_update_split.py`; `runtime/update-smoke.sh split-apk` and `split-opkg` pass.
- [x] **Staged installer** (`packaging/pilot/stage-install.sh`): preflight, stage, single-command set apply and rollback with signed-set, duplicate-ownership, path/URL, space and pre-deinstall guards. Covered by `tests/test_pilot_stage_set.py`.
- [x] **Service RPC and UI wiring**: `easywrt.addons.service_state/service_review/service_apply` lazily dispatch to the lifecycle modules with allowlisted options, detached jobs and strict confirmation/permission checks; Add-ons and Protection screens poll `job_status`, and the Profiles editor routes managed uSteer configuration (including allowlisted presets/tuning, 802.11k/v and coordination consent) through the lifecycle with no direct UCI write ACL. Existing-screen fixes cover mode partial feedback/menu invalidation, interrupted-update recovery UI, onboarding repair/race guards and Channel AI route gating. Covered by `tests/test_service_rpc.py`, `tests/test_addons_jobs.py`, `tests/test_usteer_lifecycle.py`, `tests/usteer-ui-ownership.test.cjs` and the Node suite.
- [x] **Independent review fixes**: DNS fallback rejects AdGuard-port paths and re-verifies after stopping before package removal; imported AdGuard removal preserves the pre-existing service/package and only restores owned DNS/account/ownership; non-managed saved-login disconnect removes only the saved login; stale DNS backups are not reused after release; AdGuard lifecycle lock has stale recovery; fresh-install verification uses a deterministic local rule; RPC add-on removal checks ownership/transactions; detached job launch failure recovers its lock; split-update journal and verified rollback artifacts persist under `/etc/easywrt/update-recovery`. Covered by updated AdGuard/DNS/uSteer/add-on/update tests.
- [x] **Final independent recheck fixes**: uSteer configure/restore now reload Wi-Fi to activate 802.11k/v changes and roll back/report failure if Wi-Fi or uSteer reload fails; AdGuard retained-config restore failure returns an error instead of success; add-on job directory/record permissions are validated. Covered by `tests/test_usteer_lifecycle.py`, `tests/test_adguard_lifecycle.py`, `tests/test_addons_jobs.py`.
- [x] **Verification and audit fixes**: fixture timeout safety (`tests/test_timeout_safety.py`), ownership/no-silent-adoption regressions, DNS rollback/fallback checks, pre-deinstall guards, older r1/r6/r15-r18 migration rehearsal with legacy 1.0.0-r3 explicitly refused, and honest migration findings reporting are in the suites/guests.
- [x] **Latest Hydrogen fixes**: AdGuard fresh installs now bootstrap a local-only admin before first start via the real helper (including offline userless configs and missing `users:` sections), managed disconnect is blocked, normal restored DNS uses resolution-only verification, remove/purge require a rollback snapshot, restore is ownership-gated with a safety snapshot and reload rollback, and offline account removal restores config on failure. RPCs are service-scoped (`adguard_service_*`/`usteer_service_*` plus scoped job polling) with server-side service forcing, cross-service job isolation and action/choice-specific validation; Protection/Profiles ACLs grant only their own service plus required reads (Management has specific addons mode methods, Profiles can read host hints). uSteer OPKG config-files detection, rollback cleanup reporting, purge/stop failure honesty, retained config after package removal, configure rollback and baseline-write checks are covered. uSteer and AdGuard UIs use scoped calls, ownership-based actions, explicit reset defaults, restore/purge/DNS fallback flows, and refresh/re-enable correctly; updater cleanup failures are reported and retried without rolling back an already-installed set. Lifecycle guest ACL checks cover scoped methods and cross-service denials. New screens remain paused under the Pencil gate. Covered by updated host suites and lifecycle guests.
- [x] **Round 2 fixes**: AdGuard/uSteer retained default removal now keeps a verifiable retained snapshot/transaction record so explicit **Reinstall** reuses only unchanged EasyWRT-retained settings/history, creates fresh access and rolls back on failure; changed/unknown configs stay blocked. AdGuard package removal restores config captured after EasyWRT account removal so stale admins are not resurrected. The AdGuard account helper fails closed before writing/restarting on online/wildcard/LAN final-admin removal and rejects legacy/IPv6 listener forms; lifecycle/ownership listener parsing and preflight match. Protection and uSteer existing screens distinguish fresh vs retained state, omit hidden 802.11k/v flags on tuning-only saves, preserve SSID scope and wire explicit reinstall; uSteer tuning-only saves skip wireless commit/reload and reload failures restore original service boot/running state. DNS probe handles UCI address lists, BusyBox exit-0 NODATA/server-header cases, proves upstream resolution and requires a working control lookup plus supported blocking evidence. Shared ownership/RPC/ACL hardening isolates add-on vs service jobs, rejects malformed ownership/transaction state, clears legacy connected ownership on unpair, removes generic lifecycle grants from the core add-on ACL and validates per-action choices including reinstall. Independent read-only recheck fixes: snapshot restore preserves original file ownership for AdGuard configs, bracketed IPv6 `[::1]#port` DNS parsing cannot bypass fallback/loopback gates, and userless imported managed AdGuard setup uses the offline bootstrap path. Two updater-owned findings (cleanup failure UI label/visibility after successful install and partial cleanup_recovery deletion ordering) remain open for the separately-owned updater track. Covered by updated host suites, Node UI tests, lifecycle and updater guests; real daemon binaries/schema, retained reinstall in a real guest/daemon and physical router checks remain open.

Gated or not yet verified:

- [ ] Pencil design and new native service screens/redesigns are paused by the pen.dev plan usage limit. Do not substitute another tool or code new screens first; existing-screen wiring and bug fixes are allowed.
- [ ] Physical router checks, real AdGuard Home/uSteer daemon binaries and states, real reboot persistence and public rollout remain open. No physical reboot-persistence claim is made.
- [ ] Real OpenWrt `procd`/`ubus` detached job execution is exercised through the offline lifecycle guest's real rpcd/ubus polling; contention against a live native package-manager process and physical-router behavior remain open.
- [ ] Direct `apk del` ignores pre-deinstall hook failure; the signed RPC guard blocks removal first, but direct package-manager removal remains a limitation.
- [x] Guarded bundled migration/rollback safeguards in `packaging/pilot/stage-install.sh`: full-set migration required from bundled installs, pre-cortex r3 refused, only targeted managed EasyWRT configuration and pre-existing sidecars snapshotted/restored, ambiguous or conflicting sidecars preserved for explicit recovery, service enabled/running state preserved for previously installed managed services (procd exact running preferred, unrelated AdGuard/uSteer untouched), OPKG obsolete-conffile sidecars recovered safely, and transaction journal recovers interrupted applies/rollbacks. Direct native downgrades remain explicitly unguarded. Covered by `tests/test_pilot_migration_safeguards.py` and APK/OPKG migration guests.
- [ ] Imported AdGuard Home setups with no known prior DNS must verify a fallback resolver before removal; this is a required safety gate, not an automatic bypass.
- [ ] Public installer/image defaults, public migration and public update channel remain gated.

## 1. What users should be able to do

Install EasyWRT once, choose how to manage the network, and add only the tools they need. A household with one router should never have to configure a controller. Adding a second AP later should not require a reinstall, a Wi-Fi reset or a new network.

| User | Initial selection | What appears in the panel |
|---|---|---|
| One wireless router | Single AP | Core and local Wi-Fi controls. No adoption or deployment screens. |
| Several access points | Multi AP | Core, Wi-Fi management and a controller for compatible APs. Local radios are optional. |
| Wired router | Router only | Core without Wi-Fi management. This is also the fallback when downloads are unavailable. |

These are **package selections, not separate editions or firmware images**. Add-ons are independent choices. Selecting Multi AP does not enable roaming, install uSteer or change any AP.

### First release scope

- One core, local Wi-Fi support, Multi AP management and a small add-on manager.
- Guided setup on fresh installations, including offline and interrupted setup.
- Pilot the package split with Speed Test. Then offer AdGuard Home and uSteer using the existing integrations.
- Preserve current installations and keep standard LuCI available for recovery.

Not in scope: a third-party plugin marketplace, a new JavaScript framework, automatic adoption, unattended package changes or firmware flashing. Keep other existing features bundled until they can be separated safely.

## 2. What belongs where

Package names below are proposed. Keep `luci-theme-easywrt` as the core package so the installer and updater retain a stable target.

| Package | Depends on | Owns |
|---|---|---|
| `luci-theme-easywrt` | Existing required LuCI/OpenWrt components | Login, shell, navigation, shared UI, dashboard, local clients and devices, WAN/LAN, DHCP, DNS, basic firewall, system management, backup, updates, onboarding and add-on management. |
| `easywrt-wifi` | Core | Wi-Fi forms, SSIDs, guest networks, local radio controls and reusable wireless settings. Hide local controls when there are no local radios. |
| `easywrt-multiap` | Wi-Fi | Discovery, trusted pairing, AP inventory and health, shared profiles, deployment, remote operations and AP data for clients and topology. |
| `easywrt-addon-speedtest` | Core | Test controls, results, scheduling, service and dashboard entry. |
| `easywrt-addon-adguard` | Core | AdGuard Home integration, connection management and filtering controls. Keep DNS history separate. |
| `easywrt-addon-usteer` | Wi-Fi | Steering settings, compatible network selection, coordination and status. Does not require Multi AP. |

**Later candidates:** traffic history, DNS activity, latency monitoring, channel optimization, persistent logs, cloud access and advanced topology. Assess each separately. A view with its own file is not necessarily independent.

### Keep three facts separate

1. **Installed:** the native package manager reports which EasyWRT packages are present.
2. **Available:** hardware, permissions, configuration and required services determine what the user can do.
3. **Enabled:** the router's actual configuration and running services determine what is active.

Derive the current mode from installed packages: Multi AP takes precedence over Wi-Fi, otherwise core only. Do not keep a second permanent mode switch that can drift from the installed packages. A pending onboarding selection is only a draft. Never infer that an existing wireless network should be disabled because the user chose Router only.

## 3. Guided onboarding

### When it runs

- Install core first. Start setup after the first authenticated administrator login, never before authentication. Do not intercept recovery pages, normal LuCI access or non-admin sessions.
- Explicitly mark a **known fresh install** as pending. An absent marker on an existing or ambiguous installation must not trigger setup. Cover the SSH installer, native package installation and first boot of an image separately.
- Keep small, non-secret progress fields in the existing EasyWRT UCI configuration (`/etc/config/easywrt`). Proposed states: `pending`, `in_progress`, `complete`, `skipped`. Save the last safe step, requested mode and selected package IDs. Clear the draft on completion or skip.
- Do not save passwords, tokens, AP pairing codes or private keys in wizard state, browser storage, URLs or logs. Ask again after interruption. Re-read live settings and installed packages on resume.
- **Skip setup** opens the panel as installed. **Settings → Management → Guided setup** lets an administrator return at any time. Reopening is not a reset.

### Screen sequence

| Step | User task | Behavior and guardrails |
|---|---|---|
| 1. Welcome | Check what EasyWRT found | Show router model, detected radios, available writable storage and whether packages can be downloaded. Check RAM, package manager, permissions and existing configuration in the background. Explain only problems that affect the next action. Offer skip. |
| 2. Network setup | Choose Single AP, Multi AP or Router only | Recommend Single AP when local radios are present. With no local radios, offer Router only and Multi AP controller if supported. Distinguish missing hardware from failed detection. Explain that mode changes the panel, not the network. |
| 3. Basic settings | Keep or edit existing settings | Read hostname, time zone and WAN status. Default to keeping them. Link to the existing network editor for advanced WAN changes. Use the existing secure password flow if the administrator needs a password. Never display stored credentials. |
| 4. Add-ons | Select optional features | Show compatible choices, existing installations, prerequisites and conflicts. Start with no new optional selections. Explain unavailable choices. Show combined download and storage requirements including shared dependencies once. Allow continuing offline. |
| 5. Review | Confirm the proposed installation | Separate package installs, settings changes and actions still required afterward. Show actual space estimates, uncertainty and any interruption. Changing a selection recalculates the plan. No package or network changes before explicit confirmation. |
| 6. Install | Follow progress | Install required packages first, then optional ones. Report each result. Retry only failed items or continue without failed add-ons. If the required mode cannot be installed, offer retry or explicitly continue with the installed subset. |
| 7. Configure Wi-Fi | Keep current Wi-Fi or make changes | Only after Wi-Fi controls are installed. Show local settings only when radios exist. Reuse existing forms for country, SSID, security and guest networks. Keep existing secrets unless replaced. Use confirmed apply for disruptive changes. |
| 8. Connect APs | Pair devices and assign networks | Multi AP only. Discover compatible APs on a trusted network. Require explicit device verification and pairing. Preview profile changes per AP before deployment. Allow finishing with no paired APs. |
| 9. Finish | Open the dashboard | Summarize installed features, failures and any setup still needed. Offer links to configure AdGuard Home or uSteer. Mark complete only when the user finishes. Show only relevant navigation and widgets. |

**Why Wi-Fi and pairing come after install:** the core should not ship duplicate Wi-Fi editors, discovery code or AP credentials just to run the wizard. A core-only installation can describe these choices before it can operate them.

### Recovery and interruptions

- **No internet:** if core is installed, allow setup to finish without downloads. Show what remains unavailable and offer manual retry later. Never start queued installs automatically when connectivity returns.
- **Low storage:** check both `/overlay` and `/tmp`, including downloads and recovery files. Block unsafe operations before changing packages. Offer to deselect optional items. Do not delete user data to make room.
- **Browser closed, reboot or session expired:** reconcile package and service state on the next authenticated visit. Do not repeat successful installs, pairing or deployments. Require fresh confirmation for remaining changes.
- **Network access lost:** use the existing confirmed-apply and rollback mechanism where supported. If a change cannot be safely rolled back, leave it to the existing editor. Package installation, local network changes and remote AP deployment are separate operations, not one transaction.
- **Pending LuCI changes:** stop before applying unrelated changes. Ask the user to apply or revert them first. Do not silently commit another session's edits.

### New screens: mandatory reference-first Pencil workflow

Every new screen or material redesign must follow this order before any live panel code:

1. **Import real references first.** In a new or existing `.pen` file in `docs/`, use Pencil tools to import multiple actual existing EasyWRT panel screenshots from `docs/screens/` (at least three relevant screens, such as `dashboard.png`, `management.png`, `internet.png`, `access-points.png`, `login.png`) into a separate, clearly labeled reference area or page. Keep references portable: use repository-relative assets or embedded data, never absolute host paths.
2. **Verify the references.** Render and visually inspect the reference area in Pencil to confirm every screenshot is actually visible and no asset is missing. Do not design from memory or from the screenshots' filenames.
3. **Design against them.** Compare and refine the screen frames in Pencil against those references to match EasyWRT's real typography, spacing, shell, controls, colors, hierarchy and mobile patterns. Design like a senior UniFi UI/UX engineer: clear network state, concise controls, progressive disclosure, safe changes and responsive layouts consistent with EasyWRT and [the UI checklist](ui-smells.md).
4. **Render and inspect both layouts.** Visually render and check the desktop and mobile designs, including error, offline, busy and interrupted states where relevant.
5. **Then implement and compare.** Implement the live screen only after the Pencil design is validated, then compare the result with the design.

If Pencil is unavailable, pause the design work and do not substitute another tool or code the screen first. This rule does not require new screens for existing dependency work. Every future screen follows this workflow; the existing `docs/addons.pen` and `docs/onboarding.pen` were refined with reference areas for the actual panel screenshots. **Current gate:** the Pencil MCP is blocked by the pen.dev plan usage limit, so new screens and redesigns are paused; existing-screen wiring and bug fixes are allowed.

## 4. Changing modes after setup

Put **Network setup** and **Add-ons** in Settings. Use the same package review and confirmation flow as onboarding.

| Transition | Action | Must preserve |
|---|---|---|
| Router only → Single AP | Verify local radio support and install Wi-Fi controls. | Existing wireless configuration; no new SSID by default. |
| Single AP → Multi AP | Add the controller package and offer pairing. | Current local networks, passwords and firewall rules. |
| Router only → Multi AP | Install Wi-Fi and controller packages. | Wired operation; no requirement to create a local SSID. |
| Multi AP → Single AP | Check for local radios, pending jobs and managed APs. Explain how management access will be retained or revoked before removing the controller. | Remote APs keep serving their last applied networks. Never factory-reset them. |
| Wi-Fi management → Router only | Review dependent add-ons and controller removal first. | Existing Wi-Fi service and network configuration unless separately changed by the user. |

Block removal during an active deployment, backup or update. Do not silently remove dependents. Distinguish retaining ordinary settings from leaving privileged accounts or pairing credentials behind. Require an explicit disconnect or a documented recovery path when managed devices are unreachable.

## 5. Add-on manager

### User experience

Use one list with Installed, Available and Updates filters. Each entry shows its purpose, installation state and the next relevant action: Install, Set up, Open, Update, Retry or Remove. Show dependencies, service changes, storage and conflicts in the review, not as permanent dashboard clutter.

### First integrations

| Add-on | Installation | Separate, explicit setup |
|---|---|---|
| Speed Test | Install the EasyWRT integration and required tools. | Run a test or opt into a schedule. Do not start a bandwidth-heavy test during setup. |
| AdGuard Home | Detect an existing service first. New installations can install and manage a local-only service with an EasyWRT-created account; existing services require **Import and manage** or **Connect only**. Show the integration and any missing service packages separately. | Review DNS changes and confirm before redirecting DNS. Installing the panel must not redirect DNS. Connect-only never changes DNS, and disconnect leaves external services unchanged. For managed access, use **Remove AdGuard Home** before removing the integration. Use **Disconnect EasyWRT** only for connect-only access. Default removal keeps settings/history, with a separate explicit purge only for EasyWRT-owned data. See [AdGuard Home](adguard.md). |
| uSteer | Detect existing `usteer` configuration and other steering services such as DAWN. New installations are managed after explicit consent; existing services require **Import and manage** or **Connect only**. | Check eligible main-LAN networks and bands, require explicit trusted-LAN coordination consent, review 802.11k/v changes and preserve 802.11r. Block DAWN conflicts. Retain settings/history unless purge is separately confirmed. See [Wi-Fi Optimization](profiles.md). |

The panel integration and the underlying OpenWrt daemon are different things. Removing the integration must not uninstall a pre-existing daemon, delete its settings or break a live DNS path. Stop and disable only services owned exclusively by the removed package. If ownership is unclear, leave the external service alone and explain what remains.

### Package and update rules

1. Reuse APK and OPKG for installed versions, package dependencies, conflicts and removal. Keep the native dependency declarations authoritative. Do not build a second dependency solver.
2. Extend the existing [signed update approach](updates.md) for first-party packages. Publish compatible core versions, package format, release, files, digests and sizes in verified release metadata. Keep upstream OpenWrt dependencies on trusted configured feeds. Do not trust a filename or download URL supplied by the browser.
3. Resolve requests on the router from known package IDs. Restrict mutations to authorized administrators. Reject unknown IDs, incompatible builds, invalid signatures, missing verification keys and digest mismatches before installation.
4. Recheck installed versions, disk space and conflicts immediately before execution. Serialize changes with existing update work and respect native package locks. Show a busy state instead of starting competing operations.
5. Verify installed files, LuCI routes, RPC permissions and required service health after each operation. Refresh LuCI caches and reload affected services only as necessary.
6. Keep the current recovery package available for upgrades. Test recovery of a compatible set, not just the core. If safe coordinated upgrades are unavailable, block incompatible updates and explain the required steps. Never promise atomic rollback across APK or OPKG operations.
7. Keep manual confirmation for updates. Continue to support local recovery through standard LuCI and SSH. Do not mix EasyWRT package updates with OpenWrt firmware upgrades.

## 6. Repository implementation map

Keep existing LuCI paths. Start with an explicit file ownership list for the pilot rather than moving the entire repository. Use the same package inputs for APK and IPK. Each deployed file must have a single owner.

| Current location | Planned work |
|---|---|
| `overlay/usr/share/luci/menu.d/easywrt.json` | Keep core routes here. Move optional routes into package-owned LuCI menu files with appropriate access checks. |
| `overlay/www/luci-static/resources/menu-easywrt.js` | Build navigation from accessible routes. Remove assumptions that optional pages always exist. Keep current labels and placement where possible. |
| `overlay/www/luci-static/resources/view/cortex/` | Remove unconditional optional imports and links. Start with `dashboard.js` and `set/internet.js` for Speed Test. Check `clients.js`, `devices.js` and topology before extracting AP management. |
| `overlay/www/luci-static/resources/cortex/` | Keep shared forms, data and UI helpers in core only when actually shared. Load optional helpers and styles only when their feature is present. Check `dashw.js` for transitive dependencies. |
| `overlay/usr/share/rpcd/acl.d/` | Ship each optional RPC permission with its feature. Audit shared permissions and backend handlers. Hiding a menu is not access control. |
| `overlay/etc/init.d/`, `overlay/etc/uci-defaults/99-easywrt` | Move feature-specific activation, stopping and cleanup to the owning package. Keep defaults idempotent and distinguish installation from service enablement. |
| `build.py`, `packaging/build-apk.sh`, `packaging/build-ipk.py`, `packaging/imagebuilder.sh` | Produce and verify matching package contents for both formats and offline images. Retain the existing full build until migration is proven. |
| `install.sh`, `packaging/activate.sh`, `packaging/deactivate.sh`, `packaging/removed.sh` | Separate fresh installation, upgrade and removal. Preserve the recovery theme, configuration, permissions and first-boot behavior. |
| `packaging/release-update.py`, `docs/updates.md` | Extend release verification and recovery to compatible module sets without breaking older clients. |

### Two rules for extracting a feature

- **Core must work with the module files physically absent.** Catching a failed RPC is not enough if a top-level LuCI `require` fails first. Check menus, dashboard tiles, search, cross-links, background polling and settings shortcuts.
- **Keep the failure visible when a module is installed but broken.** A missing optional package should disappear from normal navigation. An installed package with an unavailable service should show a relevant setup or retry action, not an empty page.

## 7. Rollout plan and release gates

### Phase 0 — Inventory and baseline

[Phase 0 inventory and baseline](modular-panel-baseline.md) — source audit and host tests complete. Router measurements and migration checks remain open.

- [x] Map every optional feature to its views, imports, styles, routes, RPC methods, ACLs, UCI files, init scripts, scheduled tasks and package dependencies.
- [ ] Record the current full package size, installed footprint, idle services, memory and dashboard requests on a representative router. Keep a backup and recovery instructions.
- [x] Record current fresh install, upgrade, removal and first-boot paths for APK and OPKG from source.
- [ ] Verify the proposed fresh-install detection rule on APK, OPKG and image builds before changing defaults. (APK and OPKG verified in the opt-in pilot guests; image builds remain open.)

**Gate:** Agree on ownership, the pilot package and the safe migration path. Do not start a broad directory restructure.

### Phase 1 — Prove the split with Speed Test

- [x] Trace `cortex/speedtest.js`, both consuming views, `cortex-speedtest` service, permissions, backend and scheduled jobs (see [Phase 0 inventory](modular-panel-baseline.md#speed-test-pilot-manifest)).
- [x] Build an opt-in isolated payload split with the seven-file pilot inventory (`packaging/build-pilot.py`, tested by `tests/test_pilot_split.py`). Dashboard and Internet settings load with the Speed Test helper physically absent and make no Speed Test RPC calls; bundled behavior is preserved (`tests/speedtest-optional.test.cjs`).
- [x] Build the isolated native IPK pair (`luci-theme-easywrt`, `easywrt-addon-speedtest`) with package-specific hooks and inspect its contents, control metadata, conffiles and lifecycle scripts (`packaging/build-pilot.py`, `tests/test_pilot_native.py`). The pilot core payload strips Speed Test start/stop/cron handling from `usr/libexec/easywrt-services`; the add-on hook owns activation, schedule synchronization and tagged cron cleanup, preserves config/history and cancels an active test on removal (`packaging/pilot/addon-hook.sh`, `tests/test_pilot_hooks.py`). The hook ignores offline `IPKG_INSTROOT` roots, uses locked tagged cron cleanup on a router, isolates test roots from host crontab/services/processes, and verifies the live Speed Test process identity before cancellation. Bundled overlay and public packaging scripts are unchanged.
- [x] Build and verify the native APK pair. The builder and artifact test are implemented, including `apk adbdump` root-ownership verification matching `packaging/build-apk.sh`; unsafe or failed inspection and missing/failing `apk` tooling fail without publishing partial output. Verified with a locally rebuilt cached apk-tools 3.0.5 binary (no network): native APK payloads, dependencies, lifecycle scripts and root ownership inspect correctly.
- [x] Install, remove, reinstall and upgrade the pilot on test guests. In offline OpenWrt 25.12.6 (APK) and 24.10.5 (OPKG) guests, core-only installed fresh with pending setup and no optional files; all optional packages installed, upgraded r19 → r20 preserving config and `complete` state, removed preserving add-on config/AP trust and core/theme, and core removal restored Bootstrap; reinstall preserved `complete`. OPKG `--force-downgrade` rollback restored the compatible r19 set. Speed Test hook tests cover active-test removal and unrelated cron preservation.

**Gate:** No missing-module errors, orphaned services, polls or broken links. Record actual storage savings. Keep the public installer unchanged.

### Phase 2 — Separate deployment modes

- [x] Extract local wireless management and shared wireless forms for the opt-in pilot: `easywrt-wifi` owns the Wi-Fi view, `cortex/radio.js`, `wifiwan*`, `repeater*`, its menu route (including the Channel AI child route) and a least-privilege wireless ACL, with a cache-only lifecycle hook that never touches wireless config. Core views load optional Wi-Fi helpers only when present and keep read-only client visibility and wired/Multi AP operation; covered by `tests/wifi-optional.test.cjs` and `tests/test_wifi_hook.py`. Full bundle still ships all files. Remaining: live-router visual/browser checks for the Wi-Fi view.
- [x] Extract AP management, including remote actions and AP-only client information. Preserve basic local device and topology views. Core dashboard, clients, devices, ports, topology and profiles no longer top-level require `cortex/accesspoints.js` or `cortex/chanai.js`, including the transitive helpers (`cortex/dashw.js`, `cortex/radio.js`, `cortex/wifiwanui.js`); optional loading hides AP links, filters, polling and actions when the module or its LuCI route permission is absent, unknown radio limits stay unknown instead of warning, and the group editor refuses destructive saves on unavailable or partial inventory (`tests/ap-optional.test.cjs`, `tests/radio-limits.test.cjs`). Progress: the opt-in pilot build emits seven native packages: core, `easywrt-multiap`, `easywrt-wifi`, `easywrt-addon-speedtest`, `easywrt-addon-adguard`, `easywrt-addon-usteer` and `easywrt-pilot-catalog`. Multi AP owns its backend, helpers, ACL, view and package-owned Access Points menu route (`packaging/pilot/multiap-hook.sh`, `tests/multiap-optional.test.cjs`); Wi-Fi owns its view/helpers/menu/ACL (`packaging/pilot/wifi-hook.sh`, `tests/wifi-optional.test.cjs`, `tests/test_wifi_hook.py`). Channel AI skips `easywrt.aps` inventory reads when the AP route is absent and its child route now ships in `easywrt-wifi` so core-only has no orphan route. Full bundle ships all menu/ACL files and passes overlay archive/routes checks. In disposable offline OpenWrt 24.10.5 (OPKG) and 25.12.6 (APK) guests the split installed core-only without optional files, installed and removed Wi-Fi, Multi AP, Speed Test, AdGuard Home, uSteer and the pilot catalog, upgraded and rolled back the compatible set with config preserved, and kept core activation/onboarding/AP trust intact. Remaining: live-router checks (the minimal guest lacks optional ucode modules, so Speed Test tools disable gracefully there).
- [x] Isolate uSteer live reads and Lookout roams from the AP controller for profiles: `profiles.js` reads `usteer` methods directly, `easywrt.uc` owns read-only `roams`, and `easywrt-profiles` grants only those reads plus its existing UCI access. Profiles loads with `accesspoints.js` absent (`tests/profiles-isolation.test.cjs`, `tests/test_profiles_rpc.py`). Existing AP controller behavior and ACLs remain unchanged.
- [x] Remove the profiles page's remaining Channel AI import and its Manage link to Access Points when the AP module is absent. Profiles keeps uSteer settings and reads without `chanai.js` (`tests/ap-optional.test.cjs`).
- [ ] Build and test core-only, Single AP and Multi AP combinations. Verify a wired controller can manage remote radios without local radio controls. Host/jsdom checks cover core-only, Single AP, wired Multi AP and restricted sessions; live hardware/browser combinations remain open.

**Gate:** All supported transitions preserve connectivity and existing network settings. No AP discovery or controller polling runs on Single AP.

### Phase 3 — Package operations and add-on manager

- [x] Design the Add-on manager and install review in Pencil (`docs/addons.pen`), covering desktop and mobile, Installed/Available/Updates filters, entry actions, AdGuard Home and uSteer reviews, offline, busy and failed states.
- [x] Implement the live Add-ons view (`view/cortex/set/addons.js`, Settings → Add-ons) from the Pencil design: Installed/Available/Updates filters with live counts, Open/Set up links for installed integrations, honest unavailable/offline states, read-only review and explicit confirm, signed Speed Test install and safe removal when the router reports `can_remove`. Backed by the ACL-restricted `easywrt.addons` object (`inventory`, `review`, `apply`, `onboarding`, `onboarding_save`); positional RPC parameters, read-only hiding of mutation actions, replacement focus after dialogs and broken-install detection are covered by `tests/addons-ui.test.cjs` and `tests/test_addons_rpc.py`. The router remains authoritative and gates all mutations.
- [x] Implement the minimal verified pilot catalog and signed install/remove path for the opt-in pilot: fixed-path signed catalog verified with `usign` against `/etc/easywrt/addons.pub` before review/mutation, exact allowlist (`speedtest`, `adguard`, `usteer`, plus `wifi`/`multiap` installs used by onboarding; removal remains limited to the three optional add-ons), native APK/IPK artifact SHA-256/size/arch checks, core-version/dependency/recovery/space/permission/offline/native-lock/update-job preconditions, explicit `confirm: true`, add-on operation lock, postcondition verification, DAWN conflict and unsafe-removal refusal. `review`/`apply` stay gated with no mutation when the catalog/key/verification or any precondition is unavailable. Backend in `easywrt-addons.uc`, tests in `tests/test_addons_ops.py`; catalog/key/artifact copies ship in the separate `easywrt-pilot-catalog` pilot package built by `build-pilot.py`. Verified end-to-end in disposable offline IPK and APK guests with real `usign` and the native package managers, and the updater/add-on lock is serialized with deterministic contention/crash tests. Remaining: no real-router test.
- [ ] Add Settings controls for mode changes and updates beyond the Add-ons list. Updates are not advertised or applied until a real update operation is implemented; onboarding now uses sequential signed installs for required Wi-Fi/Multi AP packages.
- [x] Fix the signed add-on/updater concurrency race for the pilot: both share `/var/lock/easywrt-addons.lock` with owner tokens, atomic acquisition, detached updater handoff ownership and owner-checked release/stale recovery. Pilot-scoped so public updater behavior is unchanged without the pilot catalog. Deterministic contention/failure/cleanup tests in `tests/test_addons_lock.py`.
- [x] Implement detached add-on and mode-transition jobs with progress, terminal results, replay protection and stale-lock recovery (`easywrt-addons-job`, `tests/test_addons_jobs.py`). Host/unit verified; real OpenWrt `procd`/`ubus` detached execution remains pending guest validation.
- [x] Implement staged single-command set apply/rollback with preflight guards (`packaging/pilot/stage-install.sh`, `tests/test_pilot_stage_set.py`).
- [ ] Test package locks, missing feeds, partial failures, insufficient space and recovery on both package managers (host tests and offline guests cover real APK/OPKG lock probes, low space, missing `/overlay`, partial failures and recovery; real router/procd contention and real OPKG `lockf` contention remain pending guest validation).

**Gate:** The same validated operations can be reused by onboarding. No arbitrary package command or URL is accepted from the UI.

### Phase 4 — Guided onboarding

- [x] Design the guided first-installation flow in Pencil (`docs/onboarding.pen`), covering all nine steps on desktop, key steps on mobile, and offline, low-storage, failed-install and interrupted/resume states.
- [x] Implement fresh-install detection for the opt-in pilot activation path: `packaging/pilot/activate.sh` writes `state=pending` once only for `action=install` with caller-attested `EASYWRT_PILOT_EVIDENCE=fresh` and no existing onboarding section, while the core package's pre-install hook records fresh evidence only when no pre-existing EasyWRT config/state exists before extraction. Upgrade/reinstall/restore, existing or malformed state, offline/image roots (`IPKG_INSTROOT`) and ambiguous installs never mark pending and preserve config; skip/complete remain preserved. Authenticated dashboard entry opens setup only when a stored `pending` marker exists and the onboarding menu route is satisfied and writable; manual Settings → Management → Guided setup remains available. Live nine-step view (`view/cortex/onboarding.js`) uses positional RPC args, guards optional routes, clears incompatible selections, handles nothing-to-install, and restores focus; skip/resume/finish persist only non-secret progress through `easywrt.addons.onboarding_save`. Verified in host tests and the offline IPK guest (fresh pending, reinstall preserving complete). Verified fresh pending and reinstall preserving `complete` in offline APK and OPKG pilot guests; remaining: public image/SSH installer wiring and real-router persistence check.
- [x] Build the live selection and review steps from Pencil: deployment choices, live router/Wi-Fi/WAN facts, optional add-ons with compatibility/offline/storage honesty, review with blockers, honest unavailable-install handling, links to existing Wi-Fi/AP/AdGuard/uSteer pages, skip, resume and explicit finish. Review/apply use the new signed-operation contract and only send `confirm: true` after explicit review confirmation; blockers/failures refresh live inventory. Read-only sessions see setup state without mutation actions.
- [ ] Verify the short path and failed optional install on a router. Host jsdom tests cover fresh pending, absent marker/upgrade, skip, resume, finish, offline/unavailable states, sequential multi-ID apply, partial failures, save serialization, refresh-failure reconciliation and no secrets (`tests/onboarding-ui.test.cjs`); opt-in image first boot is verified in offline guests, while live router verification remains open.
- [ ] Audit every screen against [the UI checklist](ui-smells.md). Test real mobile width, keyboard navigation, focus after errors and plain-language recovery instructions; fixture-browser/jsdom tests cover structure, focus traps, mobile overflow and restricted sessions, while real LuCI mobile/keyboard behavior remains open.

**Gate:** A fresh user reaches a working dashboard without changing a network setting. An existing user never gets redirected by an upgrade.

### Phase 5 — AdGuard Home and uSteer

- [x] Extract AdGuard Home controls as `easywrt-addon-adguard` (own menu route, `easywrt-protection` ACL/backend, blocking helper, protection view and account helper). DNS Activity, including its read-only AdGuard log collector, is owned by the optional `easywrt-addon-dns-activity` pilot package and hides the AdGuard link when the route is absent. Lifecycle hook reloads LuCI only and refuses unsafe removal while EasyWRT access, an unfinished account transaction or an `easywrt_*` account remains, with recovery text; it never changes AdGuard service/config/DNS. Covered by `tests/test_adguard_component.py`, `tests/test_adguard_hook.py`, `tests/adguard-optional.test.cjs`.
- [x] Extract uSteer controls as `easywrt-addon-usteer` (own menu route, `easywrt-profiles` ACL, `easywrt.usteer` status/roams backend, profiles helper/view and steering styles), depending on `easywrt-wifi` but not Multi AP or Channel AI. Channel AI remains available without steering; profiles refuses conflicting DAWN/steering plans; hook never enables/stops/deletes uSteer or its config. Covered by `tests/test_usteer_component.py`, `tests/test_usteer_hook.py`, `tests/usteer-optional.test.cjs`, `tests/profiles-isolation.test.cjs`.
- [x] Implement ownership-aware lifecycle modules for AdGuard Home, DNS and uSteer (`service_ownership`, `adguard_lifecycle`, `dns_lifecycle`, `usteer_lifecycle`, `easywrt-dns-probe`). New installs are managed only after explicit review/confirmation; existing/r21 services require explicit import or connect-only; saved EasyWRT accounts are not ownership proof; DNS changes are backed up, verified and rolled back on failure; imported setups with no known prior DNS require a verified fallback before removal. Covered by `tests/test_service_ownership.py`, `tests/test_adguard_lifecycle.py`, `tests/test_dns_lifecycle.py`, `tests/test_usteer_lifecycle.py`.
- [ ] Test each add-on with a missing, disabled, running and externally managed daemon. Test both independently of Multi AP. Host tests cover absent/present integration files, setup detection, DAWN UCI parsing/conflict, ownership/consent and hook refusal; the offline OpenWrt lifecycle guest verifies signed install/remove and guards with fixture config/service states and procd stub processes, while real AdGuard Home/uSteer daemon binaries and live-router service states remain open. Direct `apk del` ignores pre-deinstall hook failure (signed RPC guard blocks first); the minimal guest lacks ucode `socket.so` so `easywrt.protection` engine checks are skipped.

**Gate:** Installation is distinct from activation. Removal does not strand DNS clients, leave unmanaged EasyWRT credentials or silently change external services.

### Phase 6 — Upgrade rehearsal and release

- [ ] Test upgrades from the current bundled package and every supported older upgrade path. Preserve access to existing features by installing the equivalent package set on upgrade, not by guessing usage from running services. Offline rehearsal now covers published bundled r1/r6/r15–r19 to staged split r20 on APK and OPKG with ownership, config/AP trust, recovery-theme and rollback checks; legacy 1.0.0-r3 is staged only to verify explicit refusal as an unsupported pre-cortex layout. Findings for published-bundled rollback service re-enablement are reported honestly.
- [x] Harden the updater for split installs: require signed matching sets for running and target releases, stage all artifacts, keep a recovery journal across interruption and roll back the whole set on failure (`tests/test_update_split.py`; split APK/OPKG updater smoke passes).
- [x] Add the staged single-command set installer/rollback helper with preflight guards (`packaging/pilot/stage-install.sh`, `tests/test_pilot_stage_set.py`).
- [ ] Rehearse file ownership transfer and activation order for APK and OPKG. Stage compatible packages and recovery artifacts before replacing the bundled package. If the migration cannot be completed safely, leave the existing release installed. Offline rehearsal verifies published bundled r1/r6/r15–r19 → split r20 → bundled rollback and interruption/recovery in APK/OPKG guests through the guarded staged wrapper, with preflight guards refusing before replacement. The wrapper refuses core-only migration from bundled installs, preserves disabled/running service states and settings/sidecars, recovers interrupted transactions, and keeps direct native downgrades explicitly unguarded. Public migration remains gated.
- [ ] Verify rollback to the bundled version, interrupted migration, repeated installation, image first boot and complete removal. Keep old update clients on a compatible release until their migration path is available. Offline guests verify repeated install/removal, fresh marker, OPKG rollback, updater rollback, bundled-version rollback, interrupted migration/rollback recovery and opt-in image first boot (factory/repeat/restored/unmarked/interrupted). Real imagebuilder Linux execution and physical-router checks remain open.
- [ ] Update [installation](installation.md), [features](features.md), [testing](testing.md), [updates](updates.md) and recovery instructions. Publish measured resource requirements for each mode. (`docs/testing.md` documents pilot, lifecycle, migration, image and updater offline runners; installation/features/updates/recovery docs still need final public-release wording.)

**Gate:** Only switch the default installer to core-first after both fresh installation and existing-user migration pass. If necessary, release fresh-install support separately and keep upgrades on the bundled build.

## 7a. Pilot build and checks

The split pilot is opt-in and writes only isolated payloads; it does not change `dist/easywrt-files.tar.gz`, the public installer, the updater or published package artifacts. The pilot catalog is signed at build time with an ephemeral local OpenSSL Ed25519 key converted to `usign` format; no production key or production signature is used. On a router, `usign` verifies the catalog against the public key shipped in the catalog package before any mutation is allowed. Without the catalog package (or with any failed precondition) all package mutations stay disabled.

```sh
python3 build.py
python3 packaging/build-pilot.py
# Optional alternate output directory:
python3 packaging/build-pilot.py --output /tmp/easywrt-pilot
```

Outputs under `dist/pilot/` by default:

- `easywrt-core-files.tar.gz` — every overlay file except the optional pilot component files, with Speed Test/AP service handling removed from `usr/libexec/easywrt-services` and the pilot core activation/pre-install hooks. Core contains no Wi-Fi, AP, Speed Test, AdGuard Home, uSteer or DNS Activity integration files or menu routes; DNS Activity, including its AdGuard log collector, belongs to the optional `easywrt-addon-dns-activity` pilot package.
- `easywrt-addon-speedtest-files.tar.gz` — exactly the seven Speed Test pilot files from the manifest.
- `easywrt-multiap-files.tar.gz` — the ten Multi AP pilot files (backend, poll helper, hook support, menu/ACL, views).
- `easywrt-wifi-files.tar.gz` — the eight Wi-Fi pilot files (view, helpers, menu including the Channel AI child route, least-privilege ACL, hook).
- `easywrt-addon-adguard-files.tar.gz` — the six AdGuard Home integration files (menu, ACL, backend, blocking helper, protection view, account helper).
- `easywrt-addon-usteer-files.tar.gz` — the six uSteer integration files (menu, ACL, backend, profiles helper/view, steering styles).
- `easywrt-pilot-catalog-files.tar.gz` — generated signed pilot catalog, signature, public key and local copies of the core recovery, Wi-Fi, Multi AP, Speed Test, AdGuard Home and uSteer artifacts under `/etc/easywrt/addons/`. The signed catalog allows install of all five components (removal remains limited to Speed Test, AdGuard Home and uSteer); Multi AP and uSteer require Wi-Fi.
- Native IPKs: `luci-theme-easywrt_<version>_all.ipk`, `easywrt-addon-speedtest_<version>_all.ipk`, `easywrt-multiap_<version>_all.ipk`, `easywrt-wifi_<version>_all.ipk`, `easywrt-addon-adguard_<version>_all.ipk`, `easywrt-addon-usteer_<version>_all.ipk` (depends on core and `easywrt-wifi`), `easywrt-pilot-catalog_<version>_all.ipk`. APK equivalents are built only when `apk` is on `PATH` or `APK=/path/to/apk` points to apk-tools 3; missing/failing tooling exits without publishing partial output. Verified with a locally rebuilt cached apk-tools 3.0.5 binary.

Exact opt-in pilot lifecycle commands on a disposable test router/guest (never production):

```sh
# Run in the directory containing a single build copied from dist/pilot/.
VERSION=1.1.0-r19  # Change to match the version in your package filenames.
# Core first (fresh install records the pending setup marker only on clean state)
opkg install luci-theme-easywrt_${VERSION}_all.ipk
# Optional packages; catalog enables signed install/remove for Speed Test, AdGuard Home and uSteer
# and signed install for required Wi-Fi/Multi AP packages from onboarding
opkg install easywrt-wifi_${VERSION}_all.ipk easywrt-multiap_${VERSION}_all.ipk \
    easywrt-addon-speedtest_${VERSION}_all.ipk easywrt-addon-adguard_${VERSION}_all.ipk \
    easywrt-addon-usteer_${VERSION}_all.ipk easywrt-pilot-catalog_${VERSION}_all.ipk
# APK equivalents when built:
# apk --no-network add --force-non-repository --allow-untrusted luci-theme-easywrt-${VERSION}.apk
# apk --no-network add --force-non-repository --allow-untrusted \
#     easywrt-wifi-${VERSION}.apk easywrt-multiap-${VERSION}.apk \
#     easywrt-addon-speedtest-${VERSION}.apk easywrt-addon-adguard-${VERSION}.apk \
#     easywrt-addon-usteer-${VERSION}.apk easywrt-pilot-catalog-${VERSION}.apk
```

Do not install the pilot on top of the published bundled r19 package: the public package owns all overlay files. Keep the public installer and updater on the bundled build.

Run the focused checks:

```sh
python3 -m unittest tests.test_pilot_split tests.test_pilot_native tests.test_pilot_hooks \
  tests.test_pilot_activation tests.test_pilot_catalog tests.test_wifi_hook \
  tests.test_addons_rpc tests.test_addons_ops tests.test_addons_lock \
  tests.test_adguard_component tests.test_adguard_hook \
  tests.test_usteer_component tests.test_usteer_hook -v
NODE_PATH=.work/tests/node_modules node --test tests/speedtest-optional.test.cjs \
  tests/profiles-isolation.test.cjs tests/ap-optional.test.cjs tests/radio-limits.test.cjs \
  tests/wifi-optional.test.cjs tests/multiap-optional.test.cjs tests/adguard-optional.test.cjs \
  tests/usteer-optional.test.cjs tests/addons-ui.test.cjs tests/onboarding-ui.test.cjs \
  tests/navigation.test.cjs
```

Offline guest lifecycle, migration, image and updater rehearsals (cached OpenWrt 25.12.6 APK / 24.10.5 OPKG images, no network, no persistent disk, unique temp workdirs):

```sh
./runtime/lifecycle-smoke.sh opkg
APK=/tmp/easywrt-d-apk/build/src/apk ./runtime/lifecycle-smoke.sh apk
./runtime/migration-smoke.sh apk
./runtime/migration-smoke.sh opkg
./runtime/image-smoke.sh 25.12.6
./runtime/image-smoke.sh 24.10.5
./runtime/update-smoke.sh apk
./runtime/update-smoke.sh opkg
```

The lifecycle guest verifies signed install/remove and guards for Speed Test, AdGuard Home and uSteer through real rpcd/UCI/BusyBox/usign/native package managers, with fixture service configs/procd stub processes (real daemon binaries are absent). The migration rehearsal stages published bundled r1/r6/r15–r19 artifacts and a temporary r20 split build, exercises the guarded staged wrapper for migration and rollback, verifies preflight guards, ownership transfer, settings/AP trust, disabled/running service preservation, sidecar recovery, and repeated/interrupted recovery. The opt-in image rehearsal stages the factory marker/helper and checks factory/repeat/restored/unmarked/interrupted first boot. `runtime/pilot-smoke.sh` remains the staged r19→r20 split lifecycle check.

Latest local results: `python3 build.py` and `python3 packaging/build-pilot.py` with cached apk-tools succeed; full Python host suite 339 passed, 1 skipped (464.0s); full Node suite including cloud worker 357 passed (~3.3s); `git diff --check` clean. Offline lifecycle guests report OPKG 225 pass/0 fail/6 skip/3 blockers and APK 222 pass/0 fail/6 skip/9 blockers (`EASYWRT_PASS EASYWRT_LIFECYCLE_PASS`). Pilot smoke APK+OPKG pass (`EASYWRT_PASS EASYWRT_PILOT_PASS`), image smoke 25.12.6+24.10.5 pass (`EASYWRT_PASS EASYWRT_IMAGE_PASS`), and updater smoke `opkg`/`apk`/`split-opkg`/`split-apk` pass. Migration rehearsal at that time ran all scenarios including r1/r6/r15-r18 and legacy-r3 refusal, and reported 9 findings for the then-open published-bundled rollback blockers rather than hiding them; the guarded wrapper now resolves those findings. Browser QA was fixture/jsdom-only (actual overlay JS/CSS, mocked LuCI RPC/shell).

Still gated or unverified: Pencil design/new native service screens paused by the pen.dev plan usage limit; physical router/real hardware checks, real browser visual checks and real reboot persistence; real AdGuard Home/uSteer daemon binaries/states (minimal guest uses fixture states/procd stubs and lacks ucode `socket.so` for `easywrt.protection` engine checks); real OpenWrt `procd`/`ubus` detached job execution and real OPKG `lockf` contention pending guest validation; direct `apk del` ignoring pre-deinstall hook failure (signed RPC guard blocks first); unguarded direct native downgrades/core-only installs outside the staged wrapper; imported AdGuard Home setups with no known prior DNS requiring verified fallback before removal; real Linux imagebuilder execution and restored configs byte-identical to factory defaults; r1/r6 migration paths; public SSH installer/image defaults/public updater integration, public channel and public rollout remain gated. Deferred rpcd reload has a tiny residual race if a new add-on operation acquires the backend lock after the worker's final check.

## 8. Verification matrix

Run the [host checks](testing.md) and extend the existing installer, overlay, update, navigation, dashboard, AP, protection and profile tests. Add fixtures with optional files physically removed. Host tests alone cannot establish router connectivity or rollback safety.

| Scenario | Expected result |
|---|---|
| Fresh install, both package managers | Setup appears once for an admin. Skip, refresh, logout and reboot retain the correct state. |
| Existing installation with no setup marker | No forced wizard. Settings, AP trust, service state and routes survive migration. |
| Core only, no radios | Dashboard, clients, network, management and recovery work without wireless or add-on assets. |
| Single AP, one or two bands | Local controls work. No controller actions or remote polling. Only compatible steering actions appear. |
| Multi AP, with and without local radios | Pairing is optional. No profile is pushed without review. A failed AP operation does not hide other devices. |
| Offline, low space or missing feed | Review explains the blocker. Existing setup remains usable. Retry does not duplicate completed work. |
| Interrupted install or simultaneous administrators | Package operations do not overlap. Resume reads actual state and asks before further changes. |
| Invalid metadata, wrong package or unauthorized session | No installation, service mutation or credential disclosure. |
| Network confirmation times out | Previous reachable settings return on supported changes. Verify from a second client on real hardware. |
| Add-on removed or daemon unavailable | Removed features leave no broken links. Installed but unhealthy features provide a recovery action. |
| Upgrade or rollback across the package split | No missing or multiply owned files. Existing configuration, standard LuCI recovery and administrator access remain available. |

## 9. Decisions before implementation

Recommended defaults for approval:

1. **Keep the existing core package name** and native LuCI/OpenWrt packaging. Avoid a custom plugin loader.
2. **Offer Router only alongside Single AP and Multi AP.** It means no wireless management, not turning off radios.
3. **Keep all optional add-ons unchecked** on fresh installations. Existing users retain their current feature set on upgrade.
4. **Start with Speed Test as an internal pilot**, then ship guided setup with the two AP modes, AdGuard Home and uSteer once the release gates pass.
5. **Defer additional splits** until measurements show the storage or runtime benefit and the ownership boundaries are clear.

Next: collect the pending router measurements and verify installation paths using the [Phase 0 checklist](modular-panel-baseline.md#remaining-baseline-on-a-representative-router).
