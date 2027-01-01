import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { root, powershell } from './backend.js';
import { desktopServer, pluginUrl, SERVER_NAME } from './opencode.js';
import { desktopLayout, installationPaths, isDesktopPlugin, parseConfig } from './install-opencode.js';
import { parseAnnounceSeconds } from './settings.js';

function hostRegistered() {
  const result = spawnSync(powershell(), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    join(root, 'install-tabs.ps1'), '-Check'], { windowsHide: true, timeout: 10000, stdio: 'ignore' });
  return result.status === 0;
}

export function diagnose(options = {}) {
  const { file, skills } = installationPaths(options);
  const report = {
    version: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version,
    node: process.version, platform: process.platform, server: 'missing', plugin: false,
    mode: null, countdown: null, runtimeSkill: false, setupSkill: false,
    nativeHost: options.tabs ? (hostRegistered() ? 'registered' : 'check failed') : 'unchecked',
    browserApproval: 'unchecked', liveConnection: 'unchecked',
  };
  [report.runtimeSkill, report.setupSkill] = skills.map(({ path, source }) => {
    try { return readFileSync(path).equals(readFileSync(source)); }
    catch { return false; }
  });
  if (existsSync(file)) {
    try {
      const config = parseConfig(readFileSync(file, 'utf8'));
      const v2 = desktopLayout(config);
      const installed = config.plugins?.filter(isDesktopPlugin) ?? [];
      if (installed.length > 1 || (installed.length && config.mcp?.servers?.[SERVER_NAME] !== undefined))
        throw Error('Multiple computer registrations');
      const desktop = installed[0];
      report.plugin = Boolean(desktop) || Array.isArray(config.plugin) && config.plugin.some(p => (Array.isArray(p) ? p[0] : p) === pluginUrl);
      const entry = desktop ? desktopServer(desktop.options, 'check') : v2 ? config.mcp?.servers?.[SERVER_NAME] : config.mcp?.[SERVER_NAME];
      if (desktop) report.adapter = 'Desktop V2';
      if (entry !== undefined) {
        if (entry?.type !== 'local' || !Array.isArray(entry.command) || entry.command[1] !== join(root, 'opencode', 'mcp.js'))
          report.server = 'different';
        else {
          const restricted = entry.environment?.OPENCODE_CU_BACKGROUND_ONLY;
          report.mode = restricted === '1' ? 'BackgroundOnly' : restricted === '0' || restricted === undefined ? 'Both' : null;
          report.countdown = parseAnnounceSeconds(entry.environment?.OPENCODE_CU_ANNOUNCE_SECONDS);
          report.server = entry.disabled === true || entry.enabled === false ? 'disabled' : report.mode ? 'configured' : 'invalid';
        }
      }
    } catch { report.server = 'invalid'; }
  }
  report.ok = report.server === 'configured' && report.plugin && report.runtimeSkill && report.setupSkill &&
    report.nativeHost !== 'check failed' && process.platform === 'win32' && Number(process.versions.node.split('.')[0]) >= 18;
  return report;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const options = {};
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === '--tabs') options.tabs = true;
    else if (['--config-dir', '--config'].includes(arg) && process.argv[i + 1] && !process.argv[i + 1].startsWith('--'))
      options[arg === '--config' ? 'configPath' : 'configDir'] = process.argv[++i];
    else {
      console.error('Usage: node src/doctor.js [--tabs] [--config-dir folder] [--config file]');
      process.exit(2);
    }
  }
  const report = diagnose(options);
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
