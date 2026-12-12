import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HARNESS_KINDS } from '../../server/harness/registry.js';
import type { PermissionMode } from '../../server/harness/types.js';
import { buildRelayConfig } from '../../server/relay.js';
import { parseHarnesses, parseModel, readRelayStateFile } from '../../server/relay-state.js';
import { writeJson } from '../../server/outbox.js';
import { validDevice } from './device.js';

export interface Settings {
  device?: string;
  projectsDir: string;
  harnesses: string[];
  permissions?: Record<string, PermissionMode>;
  models: Record<string, string>;
}

export function homeDir(): string {
  if (process.env.BLIBS_HOME) return path.resolve(process.env.BLIBS_HOME);
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'blibs');
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'blibs');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'blibs');
}

export function readSettings(home: string): Settings & { permissions: Record<string, PermissionMode> } {
  const permissions: Record<string, PermissionMode> = {};
  for (const { id } of HARNESS_KINDS) permissions[id] = 'full';
  const file = path.join(home, 'config.json');
  if (fs.existsSync(file)) {
    const settings = JSON.parse(fs.readFileSync(file, 'utf8')) as Settings;
    if (!settings || (settings.device !== undefined && !validDevice(settings.device)) || typeof settings.projectsDir !== 'string' || !path.isAbsolute(settings.projectsDir)
      || !Array.isArray(settings.harnesses) || !settings.harnesses.every((id) => HARNESS_KINDS.some((kind) => kind.id === id))
      || (settings.permissions !== undefined && (!settings.permissions || typeof settings.permissions !== 'object'
        || Array.isArray(settings.permissions) || !Object.entries(settings.permissions).every(([id, mode]) =>
          Object.hasOwn(permissions, id) && (mode === 'full' || mode === 'restricted'))))
      || !settings.models || typeof settings.models !== 'object' || Array.isArray(settings.models)
      || !Object.entries(settings.models).every(([id, model]) => HARNESS_KINDS.some((kind) => kind.id === id) && parseModel(model))) {
      throw new Error('Invalid blibs config.json. Run blibs setup to configure it.');
    }
    return { ...settings, permissions: { ...permissions, ...settings.permissions } };
  }

  const dataDir = path.join(home, 'history');
  const legacy = readRelayStateFile(path.join(dataDir, 'relay-state.json'));
  const choices = parseHarnesses(legacy?.harnesses);
  const models: Record<string, string> = {};
  for (const { id } of HARNESS_KINDS) {
    const fallback = id === 'opencode' && legacy?.model !== 'opencode-go/beam-free' ? legacy?.model : undefined;
    const model = parseModel(legacy?.modelDefaults?.[id] ?? fallback);
    if (model) models[id] = model;
  }
  return {
    projectsDir: path.resolve(legacy?.discoveryRoot || buildRelayConfig(dataDir).discoveryRoot),
    harnesses: legacy ? HARNESS_KINDS.filter(({ id }) => choices.find((entry) => entry.id === id)?.enabled ?? true).map(({ id }) => id) : [],
    permissions,
    models,
  };
}

export function setProjectsDir(dir: string): string {
  const resolved = path.resolve(dir === '~' ? os.homedir() : dir.replace(/^~[/\\]/, os.homedir() + path.sep));
  const canonical = fs.realpathSync(resolved);
  if (!fs.statSync(canonical).isDirectory()) throw new Error('Choose an accessible projects directory.');
  fs.accessSync(canonical, fs.constants.R_OK | fs.constants.X_OK);
  return canonical;
}

export function saveSettings(home: string, settings: Settings): void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  writeJson(path.join(home, 'config.json'), settings);
}

export function installedHarnesses(): string[] {
  const paths = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const suffixes = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  return HARNESS_KINDS.filter(({ id }) => {
    const executable = id === 'claude-code' ? 'claude' : id;
    return paths.some((dir) => suffixes.some((suffix) => {
      try {
        const file = path.join(dir, executable + suffix);
        fs.accessSync(file, fs.constants.X_OK);
        return fs.statSync(file).isFile();
      } catch { return false; }
    }));
  }).map(({ id }) => id);
}
