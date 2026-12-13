import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

function launchctl(...args: string[]): boolean {
  return spawnSync('/bin/launchctl', args, { stdio: 'ignore' }).status === 0;
}

function plistString(value: string): string {
  const escaped = value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<string>${escaped}</string>`;
}

export class LaunchAgent {
  private readonly label: string;
  private readonly domain: string;
  private readonly file: string;

  constructor(home: string) {
    this.label = 'app.blibs.' + createHash('sha256').update(home).digest('hex').slice(0, 12);
    this.domain = `gui/${process.getuid?.()}`;
    this.file = path.join(os.homedir(), 'Library', 'LaunchAgents', this.label + '.plist');
  }

  get target(): string { return `${this.domain}/${this.label}`; }

  running(): boolean {
    return process.platform === 'darwin' && launchctl('print', this.target);
  }

  start(home: string, entry: string): void {
    if (process.platform !== 'darwin') throw new Error('Automatic startup is available on macOS. Use blibs run with your OS service manager.');
    if (this.running()) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const env: Record<string, string> = { BLIBS_HOME: home, PATH: process.env.PATH ?? '/usr/bin:/bin' };
    if (process.env.BLIBS_BROWSER_CHANNEL) env.BLIBS_BROWSER_CHANNEL = process.env.BLIBS_BROWSER_CHANNEL;
    const environment = Object.entries(env).map(([key, value]) => `<key>${key}</key>${plistString(value)}`).join('\n');
    const log = path.join(home, 'service.log');
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(log, 'a', 0o600));
    fs.writeFileSync(this.file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key>${plistString(this.label)}
<key>ProgramArguments</key><array>${[process.execPath, entry, 'run'].map(plistString).join('')}</array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>15</integer>
<key>EnvironmentVariables</key><dict>${environment}</dict>
<key>StandardOutPath</key>${plistString(log)}
<key>StandardErrorPath</key>${plistString(log)}
</dict></plist>
`, { mode: 0o600 });
    if (!launchctl('bootstrap', this.domain, this.file)) {
      fs.rmSync(this.file, { force: true });
      throw new Error('Could not start the blibs login service. Run blibs run to start it in this terminal.');
    }
  }

  async stop(): Promise<void> {
    if (this.running()) {
      if (!launchctl('bootout', this.target)) throw new Error('Could not stop the blibs login service.');
      const deadline = Date.now() + 10_000;
      while (this.running()) {
        if (Date.now() >= deadline) throw new Error('The blibs login service is still stopping.');
        await delay(100);
      }
    }
    fs.rmSync(this.file, { force: true });
  }
}
