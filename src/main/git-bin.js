'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * A Finder-launched app gets PATH=/usr/bin:/bin:/usr/sbin:/sbin, and /usr/bin/git
 * on macOS is an xcrun shim: without developer tools it opens the "install
 * command line developer tools" prompt instead of running Git. Resolve a real
 * binary by absolute path and never fall back to the shim.
 */
const SHIM = '/usr/bin/git';
const XCODE_SELECT_LINK = '/var/db/xcode_select_link';

function isExec(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function developerDirs() {
  const dirs = [];
  if (process.env.DEVELOPER_DIR) dirs.push(process.env.DEVELOPER_DIR);
  try { dirs.push(fs.readlinkSync(XCODE_SELECT_LINK)); } catch {}
  dirs.push('/Library/Developer/CommandLineTools', '/Applications/Xcode.app/Contents/Developer');
  return dirs;
}

function candidates() {
  const fromPath = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
    .map((dir) => path.join(dir, 'git'));
  return [
    ...fromPath,
    '/opt/homebrew/bin/git',
    '/usr/local/bin/git',
    '/opt/local/bin/git',
    '/run/current-system/sw/bin/git',
    path.join(os.homedir(), '.nix-profile', 'bin', 'git'),
    ...developerDirs().map((dir) => path.join(dir, 'usr', 'bin', 'git')),
  ];
}

let resolved;

/** Absolute path to a usable Git, or null when none is installed. */
function gitBin() {
  if (process.platform !== 'darwin') return 'git';
  if (resolved && isExec(resolved)) return resolved;
  resolved = candidates().find((file) => file !== SHIM && isExec(file)) || null;
  return resolved;
}

const GIT_MISSING = 'Git was not found. Install Git or the Xcode command line developer tools.';

module.exports = { gitBin, GIT_MISSING };
