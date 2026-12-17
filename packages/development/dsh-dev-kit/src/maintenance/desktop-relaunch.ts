/**
 * Desktop relaunch helper.
 *
 * The macOS Desktop shell owns the Host as a Node-mode child, authenticates it over a private
 * IPC channel and does not respawn it. Replacing the Host image in place would lose that
 * handshake, so the only clean restart is relaunching the whole app: this detached helper
 * terminates the owning Electron main process, waits for the Host to exit with it, and asks
 * LaunchServices to open the same bundle again. It never touches a PID whose executable does
 * not match the one recorded at planning time.
 */

/** Grace before the helper starts signalling, so the HTTP response and state flush can land. */
export const DESKTOP_RELAUNCH_DELAY_MS = 750

export interface DesktopRelaunchParams {
  parentPid: number
  hostPid: number
  parentExecutable: string
  appBundle: string
  delayMs: number
  logFile?: string
  /** Test seams: production always uses the macOS system tools below. */
  psExecutable?: string
  openExecutable?: string
  parentExitTimeoutMs?: number
  hostExitTimeoutMs?: number
  settleMs?: number
  attempts?: number
  /** How long to wait for a fresh app process after `open`; 0 skips the check (tests only). */
  launchVerifyMs?: number
  retryDelayMs?: number
}

/**
 * The helper runs as `node -e <script> <json>` under Electron's Node mode, so it only uses
 * Node built-ins. It is a string rather than a sibling file so the packed Host bundle stays
 * self-contained and the helper survives the Host exiting.
 */
export const DESKTOP_RELAUNCH_SCRIPT = String.raw`
'use strict';
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const p = JSON.parse(process.argv[1] || '{}');
const psExe = p.psExecutable || '/bin/ps';
const openExe = p.openExecutable || '/usr/bin/open';
const parentExitMs = p.parentExitTimeoutMs || 8000;
const hostExitMs = p.hostExitTimeoutMs || 12000;
const settleMs = p.settleMs === undefined ? 300 : p.settleMs;
const attempts = p.attempts || 5;
const launchVerifyMs = p.launchVerifyMs === undefined ? 6000 : p.launchVerifyMs;
const retryDelayMs = p.retryDelayMs === undefined ? 500 : p.retryDelayMs;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function log(line) {
  if (!p.logFile) return;
  try { fs.appendFileSync(p.logFile, new Date().toISOString() + ' ' + line + '\n'); } catch (_error) {}
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return Boolean(error && error.code === 'EPERM'); }
}
function commandOf(pid) {
  try { return execFileSync(psExe, ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8', timeout: 2000 }).trim(); } catch (_error) { return ''; }
}
function matches(comm, expected) {
  if (!comm || !expected) return false;
  if (comm === expected) return true;
  const slash = Math.max(expected.lastIndexOf('/'), expected.lastIndexOf('\\'));
  const base = slash === -1 ? expected : expected.slice(slash + 1);
  return !comm.includes('/') && !comm.includes('\\') && (comm === base || base.startsWith(comm));
}
function mainProcesses(executable) {
  try {
    const lines = execFileSync(psExe, ['-axo', 'pid=,comm='], { encoding: 'utf8', timeout: 2000 }).split('\n');
    const pids = [];
    for (const line of lines) {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (match && match[2].trim() === executable) pids.push(Number(match[1]));
    }
    return pids;
  } catch (_error) {
    return [];
  }
}
async function waitGone(pid, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await sleep(100);
  }
  return !alive(pid);
}
async function signal(pid, sig, why) {
  try { process.kill(pid, sig); log('sent ' + sig + ' to ' + why + ' ' + pid); return true; }
  catch (error) { log('could not signal ' + why + ' ' + pid + ': ' + (error && error.code || error)); return false; }
}
(async () => {
  try {
    log('armed parent=' + p.parentPid + ' host=' + p.hostPid + ' bundle=' + p.appBundle);
    if (!(p.parentPid > 1) || p.parentPid === process.pid || !(p.hostPid > 0) || p.hostPid === process.pid) {
      log('invalid pids');
      return;
    }
    await sleep(p.delayMs === undefined ? 750 : p.delayMs);
    if (!alive(p.parentPid)) { log('parent already gone; not relaunching'); return; }
    const comm = commandOf(p.parentPid);
    if (!matches(comm, p.parentExecutable)) { log('parent identity mismatch: ' + comm); return; }
    await signal(p.parentPid, 'SIGTERM', 'parent');
    if (!(await waitGone(p.parentPid, parentExitMs))) {
      await signal(p.parentPid, 'SIGKILL', 'parent');
      if (!(await waitGone(p.parentPid, 3000))) { log('parent did not exit'); return; }
    }
    if (alive(p.hostPid) && !(await waitGone(p.hostPid, hostExitMs))) {
      await signal(p.hostPid, 'SIGTERM', 'host');
      if (!(await waitGone(p.hostPid, 3000))) {
        await signal(p.hostPid, 'SIGKILL', 'host');
        if (!(await waitGone(p.hostPid, 3000))) { log('host did not exit'); return; }
      }
    }
    if (settleMs > 0) await sleep(settleMs);
    let launched = false;
    for (let attempt = 1; attempt <= attempts && !launched; attempt++) {
      // -n asks LaunchServices for a fresh instance even while it still remembers the
      // terminated one; plain open -a can return 0 by activating a dying registration.
      const result = spawnSync(openExe, ['-n', '-a', p.appBundle], { stdio: 'ignore', timeout: 15000 });
      if (result.error || result.status !== 0) {
        log('relaunch attempt ' + attempt + ' failed: ' + (result.error ? result.error.message : 'exit ' + result.status));
      } else if (launchVerifyMs <= 0) {
        launched = true;
        log('relaunch requested attempt=' + attempt);
        break;
      } else {
        const deadline = Date.now() + launchVerifyMs;
        let freshPid;
        while (Date.now() < deadline && freshPid === undefined) {
          const pids = mainProcesses(p.parentExecutable);
          if (pids.length > 0) freshPid = pids[0];
          else await sleep(150);
        }
        if (freshPid !== undefined) {
          launched = true;
          log('relaunch confirmed attempt=' + attempt + ' pid=' + freshPid);
          break;
        }
        log('relaunch unconfirmed attempt=' + attempt + ': no ' + p.parentExecutable + ' process');
      }
      if (attempt < attempts) await sleep(retryDelayMs * attempt);
    }
    if (!launched) log('relaunch failed');
  } catch (error) {
    log('helper error: ' + (error && error.stack || error));
  }
})();
`

/** Build the detached helper argv: the Host runtime in Node mode runs the inline script. */
export function desktopRelaunchArgv(execPath: string, params: DesktopRelaunchParams): string[] {
  return [execPath, '-e', DESKTOP_RELAUNCH_SCRIPT, JSON.stringify(params)]
}
