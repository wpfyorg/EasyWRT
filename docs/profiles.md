# Wi-Fi Optimization

Open **Settings → Wi-Fi Optimization**. Steering & Roaming helps devices switch bands or access points. Channel AI looks for a quieter channel on a radio. Neither tab changes DNS or firewall settings.

## Steering & Roaming

The status comes from the running `usteer` service. If it cannot be read, the page labels saved settings separately. A router with one active band can still coordinate roaming with other access points. Switching bands on that router needs two active bands with the same Wi-Fi name, password and security.

### Ownership choices

- **New installation:** when no `usteer` service or configuration is found, EasyWRT can install and manage the fixed `usteer` package after explicit review and confirmation. Nothing is installed or enabled automatically.
- **Existing service:** EasyWRT detects it first and leaves it external until you choose **Import and manage** or **Connect only**. An upgraded r21 installation is treated as existing, not as a new managed install. A saved EasyWRT account or configuration alone is not proof of ownership.
- **Import and manage:** EasyWRT snapshots the existing uSteer configuration and records managed ownership without changing the service or its settings. Later configuration changes are gated by that ownership and the saved baseline.
- **Connect only:** read-only connection for status and roaming history. It does not own the service or change its configuration. Disconnecting or removing a connect-only connection forgets only EasyWRT's connection; the external service, settings and history stay unchanged.
- **Safe removal and data retention:** removing a managed service restores EasyWRT-owned configuration changes, stops and disables only an EasyWRT-installed service and package, and keeps settings and history by default. Retained settings can be restored with **Reinstall and manage**, which reuses only unchanged EasyWRT-retained uSteer configuration and keeps the retained record for retry if package installation or rollback fails. Changed retained configs and unknown/external configs are blocked rather than auto-adopted. **Purge** is a separate confirmation and only applies to EasyWRT-owned data; externally changed configuration is preserved instead of purged.
- **DAWN conflict:** if `dawn` is configured and enabled, EasyWRT blocks installing or configuring uSteer rather than running competing steering services together. Resolve or disable DAWN first.
- **802.11r preservation:** setup and configuration enable 802.11k/v for the selected network and scope steering to it. They do not change 802.11r or unrelated wireless settings.
- **Eligible network and coordination consent:** choose an existing enabled main-LAN Wi-Fi network on a present radio. Multi-AP coordination must be explicitly confirmed for a trusted LAN.

Ownership, transaction and backup state lives under `/etc/easywrt/` with root-only snapshots. On the AX6000, all 16 r22 packages persisted after reboot and the existing, externally managed uSteer daemon was running. This did not test EasyWRT taking ownership or restoring service settings. Host and disposable-guest lifecycle checks use fixture configs and procd stubs. Retained reinstall and tuning-only rollback are covered by host fixture tests; no real daemon or guest lifecycle run exercised reinstall end-to-end.

- **Edit settings** adjusts an EasyWRT-managed service on this router. The network selector filters the device and access point tables, not the scope of these edits. The existing network list and Wi-Fi interfaces stay intact. Higher-band requests and multi-AP coordination are separate settings. Enable coordination only on a trusted LAN. External or connect-only uSteer is read-only until you explicitly choose **Import and manage**. A multi-SSID steering scope is shown read-only instead of being overwritten.
- **Set up** is for a disabled service on the main LAN. It needs one installed `usteer` configuration and either compatible bands or another access point reporting the same network for multi-AP roaming. Review neighbor reports (802.11k) and transition requests (802.11v) for the selected network. Setup scopes steering to that network. Imported configs with a missing section can still set up on the main LAN; non-LAN configs are refused rather than converted. It does not change 802.11r, install packages or enable the service at boot.
- **Review changes** validates the allowlisted preset and tuning values, then applies them through the managed uSteer lifecycle after explicit confirmation. EasyWRT snapshots the current `wireless`/`usteer` configuration first, applies the settings, reloads Wi-Fi only when 802.11k/v or scope actually changes, reloads the owned service and keeps the baseline for rollback/removal. Tuning-only saves omit hidden 802.11k/v flags, preserve the existing SSID scope and do not commit or reload untouched wireless configuration. If either reload fails, the previous configuration and the original service boot/running state are restored and the change is reported as failed. 802.11r and unrelated wireless settings are preserved; externally changed configuration is not overwritten. Applying steering changes that alter Wi-Fi may briefly interrupt Wi-Fi.

### Roaming presets

| Setting | Normal | Dense |
| --- | ---: | ---: |
| Start scanning | −68 dBm | −60 dBm |
| Required improvement | 8 dB | 6 dB |
| Trigger roaming | −72 dBm | −67 dBm |
| Roam timeout | 10 s | 3 s |
| Minimum signal | Off | −80 dBm |
| Higher-band minimum | −60 dBm | −50 dBm |
| Higher-band interval | 120 s | 30 s |

Start with **Normal**. **Dense** assumes overlapping coverage. It can disconnect weak devices before another access point is reachable. The recommendation shows weak devices and participating access points. It does not switch presets automatically. Neither channel use nor a weak signal establishes that another access point has better coverage.

The OpenWrt 25.12.6 first-boot scripts in `adguard.bin` and `no-ad+usteer dense.bin` set the first three thresholds. Dense explicitly overrides the other four. Normal uses the running router's defaults for those four. Other values appear as **Custom**. No firmware or provisioning scripts are imported.

### Devices and steering log

Devices are ordered weakest first. The steering log combines the most recent Lookout snapshot (up to 100 switches across networks) with observed changes while the page is open. The snapshot can be older than the current device list. Without Lookout only current-session changes appear. Conflicting reports and gaps are not counted as switches. A switch does not prove that the router initiated it.

## Channel AI

**Access Points → Add → Allow Channel AI** grants the controller status, scan history, manual scans and permission to apply or dismiss a specific AP proposal. For an existing AP choose **Manage → Channel AI → Get command** and run the updated pairing command there. Without that permission it only reports primary channels. Clear all permissions for reporting only.

For a stock OpenWrt AP without Channel AI, `python3 build.py` produces `dist/easywrt-channel-ap.tar.gz`. Copy it to `/tmp` on the AP. Use only on a fresh installation with ucode, nl80211, uloop, ubus, uci and rpcd ucode support. Back up first; do not overwrite an existing installation. On the AP:

```sh
tar -C / -xzf /tmp/easywrt-channel-ap.tar.gz &&
uci set cortex-chanai.settings.enabled=1 && uci commit cortex-chanai &&
/etc/init.d/cortex-chanai enable && /etc/init.d/cortex-chanai start &&
/etc/init.d/rpcd reload
```

Check `ubus call cortex.chanai status` before pairing. The satellite keeps its own safety checks, schedule and rollback. Nightly changes are off by default. **Scan network** queues one eligible radio at a time while the page stays open. It skips pending proposals and stops on a failed request. Select each AP to review its own proposals. Shared primary channels and nearby 2.4 GHz channels are flagged; this does not measure coverage or rule out overlap between wide channel blocks.

Choose a radio to see its channel, outside airtime, scan history and allowed channels. Use **Edit Channel Plan** to change exclusions on the WiFi page. A manual scan may briefly interrupt devices. Review a proposed channel before applying it. **Scan settings** controls the schedule and whether nightly scans suggest changes or switch automatically.
