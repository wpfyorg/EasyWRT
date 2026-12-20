// cortex.hw: read-only generic flow offload telemetry.
// Driver capability is unknown until an actual hardware flow is observed.
'use strict';

import { readfile, open, access } from 'fs';

const CT_MAX_LINES = 65536;
const methods = {
	offload: {
		call: function() {
			const out = {
				software: !!(access('/sys/module/nf_flow_table') || access('/sys/module/nft_flow_offload')),
				hardware: false,
				hardware_driver: false,
				flows: { total: +trim(readfile('/proc/sys/net/netfilter/nf_conntrack_count') ?? '0') || 0, software: 0, hardware: 0 }
			};
			const ct = open('/proc/net/nf_conntrack', 'r');

			if (ct) {
				let n = 0, l;

				while (n++ < CT_MAX_LINES && length(l = ct.read('line'))) {
					if (index(l, '[HW_OFFLOAD]') >= 0)
						out.flows.hardware++;
					else if (index(l, '[OFFLOAD]') >= 0)
						out.flows.software++;
				}

				ct.close();
			}

			out.hardware_driver = out.hardware = out.flows.hardware > 0;
			return out;
		}
	}
};

return { 'cortex.hw': methods };
