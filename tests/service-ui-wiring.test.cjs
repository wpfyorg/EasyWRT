// NODE_PATH=.work/tests/node_modules node --test tests/service-ui-wiring.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const protection = read('overlay/www/luci-static/resources/view/cortex/set/protection.js');
const addons = read('overlay/www/luci-static/resources/view/cortex/set/addons.js');
const management = read('overlay/www/luci-static/resources/view/cortex/set/management.js');
const acl = JSON.parse(read('overlay/usr/share/rpcd/acl.d/easywrt-protection.json'))['easywrt-protection'];

test('protection UI never executes privileged helpers or reads files directly', () => {
	assert.doesNotMatch(protection, /require fs/);
	assert.doesNotMatch(protection, /exec_direct/);
	assert.doesNotMatch(protection, /package-manager-call/);
	assert.doesNotMatch(protection, /easywrt-adguard-account/);
	assert.doesNotMatch(protection, /fs\./);
});

test('protection UI routes AdGuard mutations through fixed service-scoped RPCs with positional params and confirmation', () => {
	assert.match(protection, /rpc\.declare\(\{\s*object:\s*'easywrt\.addons',\s*method:\s*'adguard_service_state'\s*\}\)/);
	assert.match(protection, /rpc\.declare\(\{\s*object:\s*'easywrt\.addons',\s*method:\s*'adguard_service_review',\s*params:\s*\['action',\s*'choice',\s*'options'\]\s*\}\)/);
	assert.match(protection, /rpc\.declare\(\{\s*object:\s*'easywrt\.addons',\s*method:\s*'adguard_service_apply',\s*params:\s*\['action',\s*'choice',\s*'options',\s*'confirm'\]\s*\}\)/);
	assert.match(protection, /rpc\.declare\(\{\s*object:\s*'easywrt\.addons',\s*method:\s*'adguard_job_status',\s*params:\s*\['id'\]\s*\}\)/);
	assert.match(protection, /rpc\.declare\(\{\s*object:\s*'easywrt\.addons',\s*method:\s*'job_status',\s*params:\s*\['id'\]\s*\}\)/);
	assert.doesNotMatch(protection, /method:\s*'service_(state|review|apply)'/);
	// AdGuard lifecycle jobs stay on adguard_job_status; generic job_status is only
	// used to follow feature package-install jobs.
	assert.match(protection, /async function followJob\(id, onProgress, poll = adguardJobStatus\)/);
	assert.match(protection, /followJob\(job\.id, j =>/);
	assert.doesNotMatch(protection, /followJob\(job\.id,[\s\S]{0,120}?jobStatus\)/);
	assert.match(protection, /followJob\(text\(job\.id\),[\s\S]{0,300}?jobStatus\)/);
	assert.match(protection, /adguardReview\(action, choice, options \|\| \{\}\)/);
	assert.match(protection, /adguardApply\(action, choice, options \|\| \{\}, true\)/);
	assert.match(protection, /serviceFlow\('disconnect', null, \{\}/);
	assert.match(protection, /serviceFlow\('import', 'import', \{\}/);
	assert.match(protection, /serviceFlow\('install', 'managed', \{\}/);
	assert.match(protection, /serviceFlow\('setup', 'managed', \{\}/);
	assert.match(protection, /serviceFlow\('remove', null, \{\}/);
	assert.match(protection, /serviceFlow\('purge', null, \{ confirm_purge: true \}/);
	assert.match(protection, /serviceFlow\('restore', null, \{ snapshot: id \}/);
	assert.match(protection, /\{ \.\.\.baseOptions, fallback: true \}/);
	assert.doesNotMatch(protection, /adguardApply\([^)]*,\s*false\)/);
});

test('existing-service UI requires explicit Import and manage consent and keeps connect-only account RPCs separate', () => {
	assert.ok(protection.includes("_('Import and manage')"));
	assert.ok(protection.includes("_('Connect only')"));
	assert.match(protection, /Connect only leaves the service unmanaged/);
	assert.match(protection, /serviceFlow\('import', 'import'/);
	assert.ok(protection.includes("refresh('pair', '', _('Save this AdGuard Home login on the router?'), pair)"));
	assert.doesNotMatch(protection, /Connect using router access/);
	assert.doesNotMatch(protection, /refresh\('unpair'/);
});

test('protection UI reports blockers and detached job failures without fake success', () => {
	assert.match(protection, /review\.can_apply !== true/);
	assert.match(protection, /Only part of the change was applied\./);
	assert.match(protection, /The change is still running\. Refresh this page to check the result\./);
	assert.match(protection, /Could not check whether the change finished\./);
	assert.match(protection, /did not return a job to follow/);
	assert.match(protection, /res\.accepted === true/);
	assert.match(protection, /followJob\(job\.id/);
	assert.doesNotMatch(protection, /console\./);
	assert.doesNotMatch(protection, /localStorage/);
});

test('addons UI polls detached jobs, handles legacy immediate responses and reports failures honestly', () => {
	assert.match(addons, /rpc\.declare\(\{\s*object:\s*'easywrt\.addons',\s*method:\s*'job_status',\s*params:\s*\[\s*'id'\s*\],\s*reject:\s*true\s*\}\)/);
	assert.match(addons, /res\.accepted === true/);
	assert.match(addons, /waitForJob\(job\.id/);
	assert.match(addons, /Only part of the change was applied\./);
	assert.match(addons, /The change is still running\. Refresh the add-ons list to check the result\./);
	assert.match(addons, /Could not check whether the change finished\./);
	assert.match(addons, /did not return a job to follow/);
	assert.match(addons, /callApply\(ids\.length === 1 \? ids : \[ one \], operation, true\)/);
	assert.doesNotMatch(addons, /console\./);
});

test('protection ACL drops direct helper exec grants and keeps only fixed RPC permissions', () => {
	assert.equal(acl.read.file, undefined);
	assert.equal(acl.write.file, undefined);
	assert.deepEqual(acl.read.ubus['easywrt.protection'], ['engine']);
	assert.deepEqual(acl.write.ubus['easywrt.protection'], ['snapshot', 'services', 'configure', 'toggle', 'pair', 'unpair']);
});

test('new installation defaults to managed while existing service choices stay explicit', () => {
	const addonsAcl = JSON.parse(read('overlay/usr/share/rpcd/acl.d/easywrt-addons.json'))['easywrt-addons'];
	assert.ok(addonsAcl.read.ubus['easywrt.addons'].includes('job_status'));
	assert.ok(addonsAcl.write.ubus['easywrt.addons'].includes('apply'));
	assert.match(protection, /serviceFlow\('install', 'managed', \{\}/);
	assert.match(protection, /ownership\?\.mode/);
	assert.match(protection, /mode === 'managed'/);
	assert.match(protection, /mode === 'connected'/);
	assert.match(protection, /function savedManaged/);
});


test('Management feature jobs use generic job_status and never the AdGuard lifecycle status', () => {
	assert.match(management, /rpc\.declare\(\{\s*object:\s*'easywrt\.addons',\s*method:\s*'job_status',\s*params:\s*\[\s*'id'\s*\]\s*\}\)/);
	assert.doesNotMatch(management, /adguard_job_status/);
});

test('addons UI reads AdGuard service ownership and keeps integration results distinct from service results', () => {
	assert.match(addons, /rpc\.declare\(\{\s*object:\s*'easywrt\.addons',\s*method:\s*'adguard_service_state',\s*reject:\s*true\s*\}\)/);
	assert.match(addons, /this\.applyAdguardOwnership\(\)/);
	assert.match(addons, /state\.ownership\?\.mode/);
	assert.match(addons, /mode === 'managed'/);
	assert.match(addons, /mode === 'connected'/);
	assert.match(addons, /integration installed/);
	assert.match(addons, /integration removed/);
	assert.doesNotMatch(addons, /adguard_service_apply/);
});
