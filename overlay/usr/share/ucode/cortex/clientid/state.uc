// Modified by EasyWRT on 2026-12-20; based on luci-cortex by dtechterminal.
// cortex-clientid's files and switches, one place for the collector
// daemon (cortex-clientid.uc) and the rpcd plugin (rpcd-cortex-clientid.uc).
'use strict';

// the collector's output in RAM: clients, live rates, the device picker index
export const RUNDIR = '/tmp/cortex-clientid';
export const CLIENTS = RUNDIR + '/clients.json';
export const RATES = RUNDIR + '/rates.json';
export const WANTED = RUNDIR + '/rates.wanted';

// what survives a reboot
export const PERSIST_DIR = '/etc/cortex-clientid';
export const PERSIST = PERSIST_DIR + '/cache.json';

// Remote device images require explicit opt-in.
export function icons_on(v) {
	return v == '1' || v == 'true' || v == 'on';
};
