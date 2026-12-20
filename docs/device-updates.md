# Device updates

In Devices, select **Eligible for updates** to show online routers with an available LuCI update page. This filter respects search and other filters. It does not check for newer versions. Access points are read-only: verify the address under **Manage access points**, then use the AP’s own administration interface.

- **Update EasyWRT** opens a review. **Check GitHub for updates** reads the installed version and requests the public checksum list from the browser, with no device identifiers. Over HTTPS or localhost, a newer matching APK or IPK can be downloaded and checked against that SHA-256 before opening Software. This trusts the project repository, not a separate signing key. Check Updates for `luci-theme-easywrt` if your feed carries it. Otherwise verify the release APK or IPK against its trusted SHA-256 before upload. LuCI may reject unsigned packages; use the [documented installer](../README.md) instead of disabling verification.
- **Update OpenWrt** opens a review, then Backup / Flash Firmware. Download a configuration backup and remove EasyWRT before flashing. Return to System → Backup / Flash Firmware in the restored theme. Verify the model and image checksum, review settings retention and confirm in LuCI. Expect downtime. A configuration backup does not include installed packages.

Opening either page does not install anything.
