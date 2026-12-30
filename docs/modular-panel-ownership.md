# Modular pilot: module IDs, payloads and file ownership

This is the working ownership contract for the P0–P2 expansion of the opt-in
pilot. Public packaging, installer defaults, update channel and release numbers
are unchanged. Every overlay file has one package owner.

## Module IDs and dependencies

| Key | Package | Depends on | Purpose |
|---|---|---|---|
| `traffic` | `easywrt-addon-traffic` | core | nlbwmon traffic accounting UI/helper and watchdog service |
| `latency` | `easywrt-addon-latency` | core | Internet Quality probes, history, settings and widgets |
| `clientid` | `easywrt-addon-clientid` | core | Device identification/fingerprinting, aliases, overrides, client history |
| `chanai` | `easywrt-addon-chanai` | core, `easywrt-wifi` | Channel AI scanning, plans and remote radio channel operations |
| `dns-activity` | `easywrt-addon-dns-activity` | core | Opt-in DNS query collectors (dnsmasq and AdGuard log source) |
| `analytics` | `easywrt-addon-analytics` | core | Opt-in Timeline history, local country lookup, regional sampler, Regions UI and storage; approved USB needs Storage |
| `history` | `easywrt-addon-history` | core | Historical throughput reads from external collectd/RRD files |
| `cloud` | `easywrt-addon-cloud` | core, `easywrt-addon-storage` | Optional Cloudflare history upload and credentials |
| `storage` | `easywrt-addon-storage` | core | Log storage destination, USB preparation and mount guards |
| `sqm` | `easywrt-addon-sqm` | core | Smart Queue settings and dashboard/Internet integration |
| `parental` | `easywrt-addon-parental` | core | Timed network and device restrictions |

Existing packages remain: core `luci-theme-easywrt`, `easywrt-wifi`,
`easywrt-multiap`, `easywrt-addon-speedtest`, `easywrt-addon-adguard`,
`easywrt-addon-usteer`, `easywrt-pilot-catalog`.

`easywrt-multiap` depends on `easywrt-wifi`. `easywrt-addon-chanai` depends on
`easywrt-wifi`; remote AP calls are guarded at runtime and require Multi AP to
be installed and permitted. `easywrt-addon-cloud` depends on storage because it
extends the storage destination editor. DNS Activity and Traffic Analytics are
independent; neither requires the other.

## Payload boundaries

### traffic
- `www/luci-static/resources/cortex/nlbw.js`
- `etc/init.d/easywrt-nlbwmon-watchdog`
- `usr/libexec/easywrt-nlbwmon-watchdog`
- new ACL `usr/share/rpcd/acl.d/easywrt-traffic.json` (nlbwmon/nlbwmon-action
  file exec/read grants; removed from core ACL)

### latency
- `etc/config/cortex-latency`
- `etc/init.d/cortex-latency`
- `usr/sbin/cortex-latency`
- `usr/share/rpcd/acl.d/cortex-latency.json`
- `usr/share/rpcd/ucode/cortex-latency.uc`
- `usr/share/ucode/cortex/latency.uc`
- `www/luci-static/resources/cortex/latency.js`

### clientid
- `etc/init.d/cortex-clientid`
- `usr/sbin/cortex-clientid`
- `usr/share/rpcd/acl.d/cortex-clientid.json`
- `usr/share/rpcd/ucode/cortex-clientid.uc`
- `usr/share/ucode/cortex/clientid/*.uc` (all files in that directory)

### chanai
- `etc/config/cortex-chanai`
- `etc/init.d/cortex-chanai`
- `usr/sbin/cortex-chanai`
- `usr/share/rpcd/acl.d/cortex-chanai.json`
- `usr/share/rpcd/ucode/cortex-chanai.uc`
- `usr/share/ucode/cortex/chanai.uc`
- `usr/share/ucode/cortex/chanai/engine.uc`
- `usr/share/ucode/cortex/chanai/sys.uc`
- `www/luci-static/resources/cortex/chanai.js`
- `www/luci-static/resources/cortex/chanai.css`
- `www/luci-static/resources/view/cortex/set/chanai.js`
- new menu `usr/share/luci/menu.d/easywrt-chanai.json`; the Channel AI child
  route leaves `easywrt-wifi.json`.

### dns-activity
- `etc/init.d/easywrt-activity`
- `usr/libexec/easywrt-activity.uc`
- `usr/libexec/easywrt-adguard.uc`
- `usr/libexec/easywrt-dns-control`
- `usr/share/easywrt/activity.json`
- `usr/share/easywrt/activity-notices.txt`
- `usr/share/rpcd/acl.d/easywrt-activity.json`
- `usr/share/rpcd/ucode/easywrt-activity.uc`
- `www/luci-static/resources/cortex/activity.js`
- `www/luci-static/resources/view/cortex/set/activity.js`
- new menu `usr/share/luci/menu.d/easywrt-dns-activity.json`; route leaves core
  `easywrt.json`.

### history
- `www/luci-static/resources/cortex/history.js` (RRD fetch/parse moved out of
  `chart.js`; `chart.js` keeps drawing and loads history only when present)
- new ACL `usr/share/rpcd/acl.d/easywrt-history.json` with the rrdtool file exec
  grants moved from core ACL
- no daemon, no config, no fabricated page.

### cloud
- `etc/init.d/easywrt-cloud`
- `usr/libexec/easywrt-cloud.uc`
- `usr/share/ucode/cortex/cloud.uc`
- `usr/share/ucode/cortex/sync.uc`
- `www/luci-static/resources/cortex/cloud.js` (optional UI/RPC adapter)
- `usr/share/rpcd/ucode/easywrt-cloud.uc`
- new ACL `usr/share/rpcd/acl.d/easywrt-cloud.json`; cloud methods leave
  `easywrt-storage.json`.

### storage
- `usr/libexec/easywrt-storage.uc`
- `usr/libexec/easywrt-usb-prepare`
- `usr/share/rpcd/ucode/easywrt-storage.uc`
- `usr/share/rpcd/acl.d/easywrt-storage.json`
- `usr/share/ucode/cortex/storage.uc`
- `usr/share/ucode/cortex/usb.uc`
- `usr/share/ucode/cortex/prepare.uc`
- `www/luci-static/resources/cortex/storage.js`
- `www/luci-static/resources/cortex/storage.css`
- `www/luci-static/resources/view/cortex/set/storage.js`
- new menu `usr/share/luci/menu.d/easywrt-storage.json`; route leaves core
  `easywrt.json`.

### sqm
- `www/luci-static/resources/cortex/sqm.js` supplies WAN fields and the dashboard widget.
- `usr/share/ucode/cortex/sqm.uc`, the `easywrt-sqm.uc` rpcd plugin and its ACL provide reviewed changes and recovery. The browser has read-only SQM UCI access. OpenWrt’s sqm-scripts owns the queues and service.

### parental
- `usr/share/ucode/cortex/parental.uc`, the `easywrt-parental.uc` rpcd plugin and its ACL own profile changes. The menu and `view/cortex/set/parental.js` ship together.
- `/etc/init.d/easywrt-parental` and `/usr/libexec/easywrt-parental` reconcile the tagged cron line and private `inet easywrt_parental` table. Removal stops enforcement but keeps `/etc/config/easywrt_parental` and its ownership record.

## Explicit deferrals

- **Network Topology:** remains in core. `topology.js` has no independent
  service, daemon, RPC object or ACL; it composes core device/client data,
  recognition, VLAN UI and optional Multi AP inventory. Splitting it would move
  shared helpers or duplicate them and would break Core/Devices topology when
  Multi AP is absent. Evidence recorded in `docs/modular-panel-plan.md`.
- **Advanced policy engine / firewall UI:** remains in core for now. It shares
  `fw.js` and firewall/network UCI permissions with core recovery and routing
  controls; a separate package would remove the basic routing/firewall recovery
  path. SQM is the meaningful independent advanced feature extracted.
- **Historical daemon packaging:** the history module only reads existing
  collectd/RRD files. It never installs, configures, enables or replaces
  collectd/rrdtool/statistics packages.

## Shared file owners (integration wave)

- Packaging: `packaging/build-pilot.py`, `packaging/pilot/**`,
  `tests/test_pilot_*.py`, `tests/test_*_hook.py`.
- Backend/shared wiring: `usr/share/rpcd/ucode/easywrt*.uc`,
  `usr/share/ucode/cortex/update.uc`, `usr/libexec/easywrt-services`,
  `etc/uci-defaults/99-easywrt`, all `menu.d/*.json`, all `acl.d/*.json`,
  `menu-easywrt.js`.
- Shared core UI: `dashboard.js`, `dashw.js`, `clients.js`, `devices.js`,
  `insights.js`, `topology.js`, `data.js`, `recognition.js`, `chart.js`,
  `set/internet.js`, `set/management.js`, `set/protection.js`,
  `set/storage.js`, `set/activity.js`, `onboarding.js`.
- Feature workers own only their dedicated files listed above and add focused
  tests; shared wiring is integrated by the lead/shared owners to avoid
  concurrent edits.
