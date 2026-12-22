# Device updates

## OpenWrt

**Devices → OpenWrt update available** shows online devices with a newer patch in their current stable or oldstable series and a matching sysupgrade image. The browser checks the official OpenWrt release and target indexes when you open Devices or choose **Check again**. It sends no AP names, addresses or board IDs. A missing report, an unsupported release or a failed check does not mean a device is up to date.

### Access points

Pairing installs a restricted SSH key, not EasyWRT. For previously paired APs, go to **Settings → Access Points → Manage**:

- For version checks only, leave **OpenWrt updates** unchecked, choose **Get command** and run the command on the AP over trusted SSH.
- To allow updates, check **OpenWrt updates**, choose **Get command**, install OpenWrt’s `owut` on that AP and run the displayed command there. This lets the controller start same-series upgrades and reboot the AP. To withdraw permission, uncheck **OpenWrt updates** and run the new command.

Wait for a fresh report, then open **Devices**. Filter the list and select individual APs or **Select all updatable APs**. Choose **Update selected**, check each address and version, then **Start updates**. Only online, opted-in APs are selectable. Each AP sends its hardware profile and installed package list to its configured OpenWrt build service. Back up every AP first. Restarts can overlap, so update in smaller groups if you need continuous Wi-Fi. Keep power connected.

**Started** means the AP accepted the request, not that flashing finished. Check the installed version after it reconnects. If starting an update was not confirmed, check the AP before retrying.

### Gateway

The gateway is never part of a bulk update. Open its details and choose **Review firmware update**. Download a configuration backup and remove EasyWRT before flashing. In the restored theme open **System → Backup / Flash Firmware**, verify the model and image checksum, review settings retention and confirm in LuCI. A configuration backup does not include installed packages.

## EasyWRT

Open **Settings → Management → Updates** for the EasyWRT web interface package. It shows the installed and latest version, changelog, optional automatic checks every 6 hours, a manual **Check now** and an explicit **Update now** with confirmation. A header notification appears when a newer signed release is available. Release metadata is verified with OpenWrt `usign` before packages are staged and installed, and a failed upgrade is rolled back automatically. This is separate from OpenWrt firmware and from AP updates. See [EasyWRT updates](updates.md) for the release key requirements and limitations.
