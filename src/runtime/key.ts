/** The SSH key of the bridge as ssh takes it. */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * ssh takes a key only from a file of its user that nobody else may read, ending with a newline.
 * A key from the portal's secrets is mounted as the portal likes and may have been pasted into a
 * single-line field: a copy in a private temporary directory, mode 600, with its line breaks
 * restored; always, since a mounted file may be readable by others. A key file that does not
 * exist is left to ssh (the fixture mode needs none).
 */
export function usableKey(file: string): string {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return file;
  }
  const key = keyText(text);
  const copy = join(mkdtempSync(join(tmpdir(), 'plc-key-')), 'key');
  writeFileSync(copy, key, { mode: 0o600 });
  return copy;
}

/** The key with real line breaks (\\n written out, or spaces between header, body and footer) and a newline at the end. */
export function keyText(text: string): string {
  let key = text.replaceAll('\\n', '\n').replaceAll('\r\n', '\n').trim();
  const m = /^(-----BEGIN [A-Z ]+-----)\s*([\s\S]*?)\s*(-----END [A-Z ]+-----)$/.exec(key);
  if (m && !m[2].includes('\n')) key = `${m[1]}\n${m[2].split(/\s+/).join('\n')}\n${m[3]}`;
  return `${key}\n`;
}
