# Wi-Fi Optimization

Open **Settings → Wi-Fi Optimization**. Steering & Roaming helps devices switch bands or access points. Channel AI looks for a quieter channel on a radio. Neither tab changes DNS or firewall settings.

## Steering & Roaming

The status comes from the running `usteer` service. If it cannot be read, the page labels saved settings separately. A router with one active band can still coordinate roaming with other access points. Switching bands on that router needs two active bands with the same Wi-Fi name, password and security.

- **Edit settings** adjusts the existing service on this router. The network selector filters the device and access point tables, not the scope of these edits. The existing network list and Wi-Fi interfaces stay intact. Higher-band requests and multi-AP coordination are separate settings. Enable coordination only on a trusted LAN.
- **Set up** is for a disabled service on the main LAN. It needs one installed `usteer` configuration and either compatible bands or another access point reporting the same network for multi-AP roaming. Review neighbor reports (802.11k) and transition requests (802.11v) for the selected network. Setup scopes steering to that network. It does not change 802.11r, install packages or enable the service at boot.
- Back up first. **Review changes** shows what will change. **Save for review** stages edits. Check LuCI's pending changes, then **Save & Apply** or **Revert**. Applying Wi-Fi changes can disconnect you. If saving fails, check for partial pending changes.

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

**Access Points → Add → Allow Channel AI** grants the controller status, scan history, manual scans and permission to apply or dismiss a specific AP proposal. For an existing AP choose **Manage → Allow Channel AI** and run the updated pairing command there. Without that permission it only reports primary channels. Switching to reporting only removes both Channel AI and firmware update access.

For a stock OpenWrt AP without Channel AI, `python3 build.py` produces `dist/easywrt-channel-ap.tar.gz`. Copy it to `/tmp` on the AP. Use only on a fresh installation with ucode, nl80211, uloop, ubus, uci and rpcd ucode support. Back up first; do not overwrite an existing installation. On the AP:

```sh
tar -C / -xzf /tmp/easywrt-channel-ap.tar.gz &&
uci set cortex-chanai.settings.enabled=1 && uci commit cortex-chanai &&
/etc/init.d/cortex-chanai enable && /etc/init.d/cortex-chanai start &&
/etc/init.d/rpcd reload
```

Check `ubus call cortex.chanai status` before pairing. The satellite keeps its own safety checks, schedule and rollback. Nightly changes are off by default. **Scan network** queues one eligible radio at a time while the page stays open. It skips pending proposals and stops on a failed request. Select each AP to review its own proposals. Shared primary channels and nearby 2.4 GHz channels are flagged; this does not measure coverage or rule out overlap between wide channel blocks.

Choose a radio to see its channel, outside airtime, scan history and allowed channels. Use **Edit Channel Plan** to change exclusions on the WiFi page. A manual scan may briefly interrupt devices. Review a proposed channel before applying it. **Scan settings** controls the schedule and whether nightly scans suggest changes or switch automatically.
