// Whether the watchdog ended a check's browser for sitting idle: it writes a line naming the script's pid in
// $TMPDIR/noscripting-watchdog.log. Checks default to the shared host broker so parallel runs don't spawn dozens of
// standalone WebKits; pass NOSCRIPTING_SHARED=0 to force an isolated browser per check.
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
export const ENV = { ...(process.env.NOSCRIPTING_SHARED !== undefined ? { NOSCRIPTING_SHARED: process.env.NOSCRIPTING_SHARED } : {}), NOSCRIPTING_IDLE_MIN: process.env.NOSCRIPTING_IDLE_MIN ?? '3' };
export const hung = (pid) => { try { return readFileSync(join(tmpdir(), 'noscripting-watchdog.log'), 'utf8').includes(`: script ${pid} `); } catch { return false; } };
