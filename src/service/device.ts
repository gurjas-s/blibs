import { stripVendorLabel } from '../../shared/vendor-label.js';

export function validDevice(name: unknown): name is string {
  return typeof name === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/i.test(name);
}

// Keep the vendor label so a user echo cannot become an assistant command.
// Empty text lets the relay record a new thread without acting on the command.
export function localCommand(text: string, device?: string): string {
  const body = stripVendorLabel(text);
  if (/^@blibs(?:\s+\/devices)?\s*$/i.test(body)) return text;
  if (body.trimEnd().toLowerCase() === '/clear') return text;
  if (!/^\/device\b/i.test(body)) return device ? '' : text;
  const prefix = /^\/device[ \t]+(\S+)\s+/i.exec(body);
  if (!device || !prefix || prefix[1].toLowerCase() !== device.toLowerCase()) return '';
  return text.slice(0, text.length - body.length) + body.slice(prefix[0].length);
}
