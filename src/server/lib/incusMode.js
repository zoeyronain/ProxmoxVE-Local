// Incus mode: manage an Incus host (NixOS or any other distribution) instead of
// Proxmox VE.
//
// The UI keeps speaking Proxmox - pct, qm, pvesh, pvesm, vzdump and
// /etc/pve/... paths - and the Incus host answers through the pve-incus
// compatibility commands from community-scripts/Incus
// (tools/incus/pve-compat). This module is the single place that adapts a
// host command for that:
//
//   * management commands get the pve-incus bin directory prepended to PATH;
//   * /etc/pve and /var/lib/vz/dump become the mirror and backup directories
//     pve-incus maintains in the SSH user's home (no root needed on the host);
//   * ct/ scripts run through `pve-incus run`, which keeps pct off PATH for
//     the engine (it would otherwise take the host for Proxmox) and prints a
//     numeric "Container ID" line for each instance the script created.
//
// Enabled with INCUS_MODE=true in the environment or in .env.

import { readFileSync } from 'fs';
import { join } from 'path';

/** Remote directories, expanded by the remote shell. */
export const INCUS_HOME = '$HOME/.local/share/pve-incus';
export const INCUS_BIN = `${INCUS_HOME}/bin`;
export const INCUS_PVE_ROOT = `${INCUS_HOME}/pve`;
export const INCUS_DUMP = `${INCUS_HOME}/dump`;
export const INCUS_CORE = `${INCUS_HOME}/core`;

/** @type {boolean | null} */
let cached = null;
let cachedAt = 0;

/**
 * Whether the web UI manages an Incus host. Re-read every 30 s so a change to
 * .env applies without a restart.
 * @returns {boolean}
 */
export function isIncusMode() {
  const now = Date.now();
  if (cached !== null && now - cachedAt < 30_000) return cached;
  let value = process.env.INCUS_MODE;
  try {
    const envContent = readFileSync(join(process.cwd(), '.env'), 'utf8');
    const m = /^INCUS_MODE=(.*)$/m.exec(envContent);
    if (m?.[1] !== undefined) value = m[1].trim().replace(/^["']|["']$/g, '');
  } catch {
    // .env not readable - keep process.env
  }
  cached = /^(1|true|yes|on)$/i.test(String(value ?? ''));
  cachedAt = now;
  return cached;
}

/**
 * A setting from .env (read on every call, so edits apply without a restart),
 * falling back to the process environment.
 * @param {string} name
 * @returns {string}
 */
function readSetting(name) {
  let value = process.env[name] ?? '';
  try {
    const envContent = readFileSync(join(process.cwd(), '.env'), 'utf8');
    const m = new RegExp(`^${name}=(.*)$`, 'm').exec(envContent);
    if (m?.[1] !== undefined) value = m[1].trim().replace(/^["']|["']$/g, '');
  } catch {
    // .env not readable - keep process.env
  }
  return value;
}

/**
 * Repository the main scripts are downloaded from in Incus mode: REPO_URL when
 * it names something other than ProxmoxVE, otherwise community-scripts/Incus.
 * @returns {string}
 */
export function incusRepoUrl() {
  const url = readSetting('REPO_URL');
  if (!url || /\/community-scripts\/ProxmoxVE\/?$/.test(url)) return 'https://github.com/community-scripts/Incus';
  return url;
}

/**
 * Engine (community-scripts/core) the ct/ scripts load, as a raw base URL such
 * as https://raw.githubusercontent.com/<owner>/<repo>/<branch>. Set with
 * INCUS_CORE_URL; empty means the engine copy on the host (INCUS_CORE) if
 * there is one, else upstream core/main. The value lands in a shell command,
 * so anything but a plain https URL is ignored.
 * @returns {string}
 */
export function incusCoreUrl() {
  const url = readSetting('INCUS_CORE_URL').replace(/\/+$/, '');
  return /^https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._~%+-]+)+$/.test(url) ? url : '';
}

/**
 * Adapt a management command for an Incus host. Returns it unchanged outside
 * Incus mode.
 * @param {string} command
 * @returns {string}
 */
export function adaptCommand(command) {
  if (!isIncusMode()) return command;
  let cmd = command
    .replace(/\/etc\/pve(?=[/"'\s]|$)/g, INCUS_PVE_ROOT)
    .replace(/\/var\/lib\/vz\/dump(?=[/"'\s]|$)/g, INCUS_DUMP)
    // The UI often names the node after its display name for the server; the
    // mirror's node-independent lxc/ and qemu-server/ aliases fit any name.
    .replace(/(pve-incus\/pve)\/nodes\/[A-Za-z0-9_.-]+\/(lxc|qemu-server)\//g, '$1/$2/');
  const readsMirror = cmd.includes(INCUS_PVE_ROOT);
  const prefix =
    `export PATH="${INCUS_BIN}:$PATH"; ` +
    `command -v pve-incus >/dev/null 2>&1 || { echo "pve-incus is not installed on this host (see community-scripts/Incus tools/incus/pve-compat)" >&2; exit 127; }; ` +
    (readsMirror ? 'pve-incus mirror >/dev/null 2>&1; ' : '');
  return prefix + cmd;
}

/**
 * Shell fragment that runs a ct/ script on an Incus host.
 * @param {string} envVarsString - `KEY='value' ...` assignments, may be empty
 * @param {string} relativeScriptPath - e.g. ct/debian.sh
 * @returns {string}
 */
export function incusScriptCommand(envVarsString, relativeScriptPath) {
  // A configured engine URL wins: COMMUNITY_SCRIPTS_CORE_DIR would take
  // precedence over it in the scripts' loader, so it is not set then.
  const coreUrl = incusCoreUrl();
  const core = coreUrl
    ? `unset COMMUNITY_SCRIPTS_CORE_DIR; export COMMUNITY_SCRIPTS_CORE_URL='${coreUrl}'`
    : `if [ -f "${INCUS_CORE}/core/build.func" ]; then export COMMUNITY_SCRIPTS_CORE_DIR="${INCUS_CORE}"; fi`;
  const envPart = envVarsString ? envVarsString + ' ' : '';
  const run = `if [ -x "${INCUS_BIN}/pve-incus" ]; then "${INCUS_BIN}/pve-incus" run env ${envPart}bash ${relativeScriptPath}; else env ${envPart}bash ${relativeScriptPath}; fi`;
  return `${core}; ${run}`;
}

/**
 * Whether a path the UI computed is a config file in the pve-incus mirror.
 * @param {string} path
 * @returns {boolean}
 */
export function isMirrorConfigPath(path) {
  return /\/\.local\/share\/pve-incus\/pve\/nodes\/[A-Za-z0-9_.-]+\/(lxc|qemu-server)\/\d+\.conf$/.test(path);
}
