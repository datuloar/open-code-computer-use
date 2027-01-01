import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { root } from './backend.js';
import { configureOpenCode, desktopServer, desktopUrl, pluginUrl, SERVER_NAME, SKILL_NAME, SETUP_SKILL } from './opencode.js';

function cleanConfig(source, keepCommas = false) {
  const chars = source.replace(/^\uFEFF/, ' ').split('');
  let quoted = false;
  let escaped = false;
  let comment = '';
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    const next = chars[i + 1];
    if (comment === 'line') {
      if (c === '\n' || c === '\r') comment = '';
      else chars[i] = ' ';
    } else if (comment === 'block') {
      chars[i] = c === '\n' ? '\n' : ' ';
      if (c === '*' && next === '/') { chars[++i] = ' '; comment = ''; }
    } else if (quoted) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '/' && (next === '/' || next === '*')) {
      comment = next === '/' ? 'line' : 'block';
      chars[i] = chars[++i] = ' ';
    }
  }
  if (comment === 'block') throw new Error('OpenCode config has an unterminated comment');
  if (keepCommas) return chars.join('');
  quoted = false;
  escaped = false;
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      let next = i + 1;
      while (next < chars.length && /\s/.test(chars[next])) next++;
      if (chars[next] === ']' || chars[next] === '}') chars[i] = ' ';
    }
  }
  return chars.join('');
}

export function parseConfig(source) {
  const config = JSON.parse(cleanConfig(source));
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('OpenCode config must be an object');
  return config;
}

export const isDesktopPlugin = item => (typeof item === 'string' ? item : item?.package) === desktopUrl;

export function desktopLayout(config, requested = false) {
  const servers = config.mcp?.servers;
  const legacy = entry => typeof entry?.type === 'string' || typeof entry?.enabled === 'boolean';
  const v2 = requested || config.plugins !== undefined || (servers !== undefined && !legacy(servers));
  if (v2 && (config.plugin !== undefined || Object.values(config.mcp ?? {}).some(legacy)))
    throw Error('OpenCode V1 and Desktop V2 need separate configs. Use a separate config directory for Desktop.');
  return v2;
}

function desktopConfig(source, config, settings, uninstall) {
  if (config.plugins !== undefined && !Array.isArray(config.plugins)) throw Error('OpenCode plugins must be an array');
  const plugins = config.plugins ?? [];
  const index = plugins.findIndex(isDesktopPlugin);
  if (index < 0 && uninstall) return source;
  if (plugins.filter(isDesktopPlugin).length > 1) throw Error('Duplicate Desktop registration; keep one copy of the plugin');
  if (!uninstall && (config.mcp?.servers?.[SERVER_NAME] !== undefined || config.mcp?.[SERVER_NAME] !== undefined))
    throw Error('The computer MCP name is already in use; keep only one computer server');
  const previous = plugins[index];
  if (previous?.options !== undefined && (!previous.options || typeof previous.options !== 'object' || Array.isArray(previous.options)))
    throw Error('Desktop plugin options must be an object');
  const entry = { ...(typeof previous === 'object' ? previous : {}), package: desktopUrl,
    options: { mode: 'BackgroundOnly', ...previous?.options } };
  if (!uninstall) {
    for (const [key, value] of Object.entries(settings)) if (value !== undefined) entry.options[key] = value;
    desktopServer(entry.options, 'check');
    if (JSON.stringify(plugins[index]) === JSON.stringify(entry)) return source;
  }
  const clean = cleanConfig(source, true);
  const lines = source.includes('\r\n') ? '\r\n' : '\n';
  const literal = JSON.stringify(entry, null, 2).replaceAll('\n', lines + '    ');
  let updated;
  if (config.plugins === undefined) {
    const start = clean.indexOf('{') + 1;
    updated = source.slice(0, start) + lines + '  "plugins": [' + lines + '    ' + literal + lines + '  ]' +
      (Object.keys(config).length ? ',' : lines) + source.slice(start);
  } else {
    const ranges = [];
    let depth = 0, array = -1, start = -1;
    for (const token of clean.matchAll(/"(?:[^"\\]|\\.)*"|[\[\]{},]/g)) {
      const value = token[0];
      if (depth === 1 && value === '"plugins"' && /^\s*:\s*\[/.test(clean.slice(token.index + value.length)))
        array = clean.indexOf('[', token.index + value.length);
      if (array >= 0 && depth === 2) {
        if (value === ',' || value === ']') {
          if (start >= 0) ranges.push([start, token.index]);
          start = -1;
          if (value === ']') break;
        } else if (start < 0) start = token.index;
      }
      if (value === '[' || value === '{') depth++;
      else if (value === ']' || value === '}') depth--;
    }
    if (array < 0 || ranges.length !== plugins.length) throw Error('Unable to locate the plugins array without changing other settings');
    if (index < 0) {
      const at = array + 1;
      updated = source.slice(0, at) + lines + '    ' + literal + (plugins.length ? ',' : lines + '  ') + source.slice(at);
    } else {
      const [start, end] = ranges[index];
      const finish = clean.slice(0, end).trimEnd().length;
      if (!uninstall) updated = source.slice(0, start) + literal + source.slice(finish);
      else if (source[end] === ',') updated = source.slice(0, start) + source.slice(finish, end) + source.slice(end + 1);
      else if (index > 0) {
        const comma = ranges[index - 1][1];
        updated = source.slice(0, comma) + source.slice(comma + 1, start) + source.slice(finish);
      } else updated = source.slice(0, start) + source.slice(finish);
    }
  }
  const expected = [...plugins];
  if (index < 0) expected.unshift(entry);
  else if (uninstall) expected.splice(index, 1);
  else expected[index] = entry;
  const parsed = parseConfig(updated);
  if (JSON.stringify(parsed.plugins) !== JSON.stringify(expected) ||
      JSON.stringify({ ...parsed, plugins: undefined }) !== JSON.stringify({ ...config, plugins: undefined }))
    throw Error('Desktop config verification failed; no settings changed');
  return updated;
}

function atomicWrite(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  const staged = `${file}.${randomUUID()}.tmp`;
  try { writeFileSync(staged, content, 'utf8'); renameSync(staged, file); }
  finally { if (existsSync(staged)) unlinkSync(staged); }
}

export function installationPaths({ configDir, configPath } = {}) {
  const directory = resolve(configDir || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode'));
  const jsonc = join(directory, 'opencode.jsonc');
  const file = resolve(configPath || process.env.OPENCODE_CONFIG || (existsSync(jsonc) ? jsonc : join(directory, 'opencode.json')));
  const skills = [SKILL_NAME, SETUP_SKILL].map(name => ({
    path: join(directory, 'skills', name, 'SKILL.md'),
    source: join(root, 'opencode', ...(name === SKILL_NAME ? [] : ['skills', name]), 'SKILL.md'),
  }));
  return { directory, file, skills };
}

export function installOpenCode({ configDir, configPath, node, uninstall = false, desktop = false, model, mode, announceSeconds,
  preview, cursorColor, secondCursorColor, maxBrowsers, write = atomicWrite }) {
  const { directory, file, skills } = installationPaths({ configDir, configPath });
  const original = existsSync(file) ? readFileSync(file, 'utf8') : '{}';
  const config = parseConfig(original);
  const before = JSON.stringify(config);
  const v2 = desktopLayout(config, desktop);
  if (node === undefined) node = (v2 && Array.isArray(config.plugins) ? config.plugins.find(isDesktopPlugin)?.options?.node : undefined) ?? process.execPath;
  let updated = original;
  const isOurPlugin = (plugin) => (Array.isArray(plugin) ? plugin[0] : plugin) === pluginUrl;
  if (config.plugin !== undefined && !Array.isArray(config.plugin)) throw new Error('OpenCode plugin must be an array');
  if (v2) {
    if (model !== undefined) throw Error('Desktop installation preserves the configured model');
    updated = desktopConfig(original, config, { node, mode, announceSeconds, preview, cursorColor, secondCursorColor, maxBrowsers }, uninstall);
    if (uninstall && updated === original) return { config: file, backups: null, installed: false };
  } else if (uninstall) {
    if (config.plugin) config.plugin = config.plugin.filter((plugin) => !isOurPlugin(plugin));
    if (config.mcp?.[SERVER_NAME]?.command?.[1] === join(root, 'opencode', 'mcp.js')) delete config.mcp[SERVER_NAME];
  } else {
    configureOpenCode(config, { node, announceSeconds, mode, preview, cursorColor, secondCursorColor, maxBrowsers });
    if (model !== undefined) {
      if (typeof model !== 'string' || !/^[^\s/]+\/\S+$/.test(model)) throw new Error('model must be provider/model');
      config.model = model;
    }
    config.$schema ||= 'https://opencode.ai/config.json';
    config.plugin = [...(config.plugin || []).filter((plugin) => !isOurPlugin(plugin)), [pluginUrl, { node }]];
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8);
  const backups = join(directory, 'backups', 'computer-use', stamp);
  const backup = (path) => {
    mkdirSync(backups, { recursive: true });
    const target = join(backups, path === file ? 'opencode-config' + (file.endsWith('.jsonc') ? '.jsonc' : '.json')
      : path === skills[0].path ? 'SKILL.md' : 'SETUP-SKILL.md');
    copyFileSync(path, target);
  };
  const changes = [];
  for (const { path, source } of skills) {
    const previous = existsSync(path) ? readFileSync(path, 'utf8') : null;
    const skill = readFileSync(source, 'utf8');
    if (uninstall ? previous === skill : previous !== skill)
      changes.push({ path, before: previous, after: uninstall ? null : skill });
  }
  if (!v2 && before !== JSON.stringify(config)) updated = JSON.stringify(config, null, 2) + '\n';
  if (updated !== original) {
    changes.push({ path: file, before: existsSync(file) ? original : null, after: updated });
  }
  for (const change of changes) if (change.before !== null) backup(change.path);
  const applied = [];
  try {
    for (const change of changes) {
      const current = existsSync(change.path) ? readFileSync(change.path, 'utf8') : null;
      if (current !== change.before) throw new Error('OpenCode configuration changed during installation; run the installer again');
      if (change.after === null) unlinkSync(change.path);
      else write(change.path, change.after);
      applied.push(change);
    }
  } catch (error) {
    for (const change of applied.reverse()) {
      try {
        const current = existsSync(change.path) ? readFileSync(change.path, 'utf8') : null;
        if (current !== change.after) continue;
        if (change.before === null) unlinkSync(change.path);
        else atomicWrite(change.path, change.before);
      } catch {
        throw new Error(`${error.message}; rollback was incomplete, restore the backup in ${backups}`);
      }
    }
    throw error;
  }
  return { config: file, skill: skills[0].path, setupSkill: skills[1].path, backups: existsSync(backups) ? backups : null, installed: !uninstall };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const args = process.argv.slice(2);
    const options = {};
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--uninstall') options.uninstall = true;
      else if (args[i] === '--desktop') options.desktop = true;
      else if (['--config-dir', '--config', '--model', '--mode', '--announce-seconds',
        '--preview', '--cursor-color', '--second-cursor-color', '--max-browsers'].includes(args[i])) {
        const flag = args[i];
        const value = args[++i];
        if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value`);
        const key = { '--config-dir': 'configDir', '--config': 'configPath', '--model': 'model', '--mode': 'mode',
          '--announce-seconds': 'announceSeconds', '--preview': 'preview', '--cursor-color': 'cursorColor',
          '--second-cursor-color': 'secondCursorColor', '--max-browsers': 'maxBrowsers' }[flag];
        options[key] = value;
      } else throw new Error(`unknown installer argument: ${args[i]}`);
    }
    console.log(JSON.stringify(installOpenCode(options), null, 2));
  } catch (error) {
    console.error(`OpenCode computer use: ${error.message}`);
    process.exitCode = 1;
  }
}
