/**
 * The pairing secret lives in one file readable only by its owner:
 *   macOS   ~/Library/Application Support/helix-tap/pairing-code
 *   others  ~/.config/helix-tap/pairing-code        (test modes only)
 * It holds the code exactly as displayed. Nothing else is ever written to disk by the helper.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { formatAudioTapCode, generateAudioTapSecret, parseAudioTapCode } from "@helix/conversation-sdk";

export interface StoredSecret {
  readonly secret: Uint8Array;
  readonly code: string;
  readonly path: string;
  /** True when this call generated the code (first run, or rotation). */
  readonly created: boolean;
}

export function defaultStateDirectory(platform: NodeJS.Platform = process.platform, home: string = homedir()): string {
  return platform === "darwin" ? join(home, "Library", "Application Support", "helix-tap") : join(home, ".config", "helix-tap");
}

export function loadOrCreateSecret(options: { directory?: string; rotate?: boolean } = {}): StoredSecret {
  const directory = options.directory ?? defaultStateDirectory(), path = join(directory, "pairing-code");
  if (!options.rotate && existsSync(path)) {
    const parsed = parseAudioTapCode(readFileSync(path, "utf8"));
    if (!parsed.ok) throw new Error(`The stored pairing code in ${path} is damaged. Run again with --new-code to replace it.`);
    if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600); // someone loosened it: tighten again
    return { secret: parsed.secret, code: parsed.code, path, created: false };
  }
  const secret = generateAudioTapSecret(), code = formatAudioTapCode(secret);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path, `${code}\n`, { mode: 0o600 });
  chmodSync(path, 0o600); // the mode option does not apply when the file already existed
  return { secret, code, path, created: true };
}
