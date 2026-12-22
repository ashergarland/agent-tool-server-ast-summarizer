// @ts-check
/**
 * Installed-package inventory for the packed-artifact gate.
 *
 * The package smoke audits one consumer install of the candidate, then hands Runtime an npm CLI
 * wrapper built on this module. Every Runtime materialization, including the one inside Platform
 * Testkit, therefore checks its freshly installed tree against the audited consumer before Runtime
 * commits or launches it. The module is plain JavaScript because Runtime starts the wrapper with
 * `node` in a scrubbed environment, without a TypeScript loader.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import process from 'node:process';
import { URL } from 'node:url';

/**
 * @typedef {object} InventoryEntry
 * @property {string} path Install location relative to the project, for example `node_modules/zod`.
 * @property {string} name Package name from the installed manifest.
 * @property {string} version Package version from the installed manifest.
 * @property {string} digest SHA-256 over the package's files, excluding its nested `node_modules`.
 */

/**
 * @typedef {object} GateReceipt
 * @property {string} workspace The npm working directory Runtime prepared.
 * @property {string} inventory Digest of the installed tree that matched the audited inventory.
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** @param {string} left @param {string} right */
const compareCodeUnits = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

/** @param {string} root @param {string} path */
const portablePath = (root, path) => relative(root, path).split(sep).join('/');

/**
 * @param {string} directory
 * @param {string} prefix
 * @param {string[]} records
 * @returns {Promise<void>}
 */
const recordFiles = async (directory, prefix, records) => {
  const entries = (await readdir(directory, { withFileTypes: true })).sort((left, right) =>
    compareCodeUnits(left.name, right.name),
  );
  for (const entry of entries) {
    // Nested dependencies are inventoried as packages of their own.
    if (prefix === '' && entry.name === 'node_modules') continue;
    const path = join(directory, entry.name);
    const name = `${prefix}${entry.name}`;
    if (entry.isDirectory()) {
      await recordFiles(path, `${name}/`, records);
    } else if (entry.isFile()) {
      const digest = createHash('sha256')
        .update(await readFile(path))
        .digest('hex');
      records.push(`F\0${name}\0${digest}`);
    } else if (entry.isSymbolicLink()) {
      records.push(`L\0${name}\0${await readlink(path)}`);
    } else {
      throw new Error(`Unsupported file type in an installed package: ${name}`);
    }
  }
};

/**
 * @param {string} root
 * @param {string} directory
 * @param {InventoryEntry[]} entries
 * @returns {Promise<void>}
 */
const recordPackage = async (root, directory, entries) => {
  const path = portablePath(root, directory);
  if (!(await lstat(directory)).isDirectory()) {
    throw new Error(`Installed package ${path} is not a real directory`);
  }
  /** @type {unknown} */
  const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  if (
    !isRecord(manifest) ||
    typeof manifest['name'] !== 'string' ||
    typeof manifest['version'] !== 'string'
  ) {
    throw new Error(`Installed package ${path} has no name and version`);
  }
  /** @type {string[]} */
  const records = [];
  await recordFiles(directory, '', records);
  entries.push({
    path,
    name: manifest['name'],
    version: manifest['version'],
    digest: `sha256:${createHash('sha256').update(records.join('\n')).digest('hex')}`,
  });
  await collectPackages(root, join(directory, 'node_modules'), entries);
};

/**
 * @param {string} root
 * @param {string} modules
 * @param {InventoryEntry[]} entries
 * @returns {Promise<void>}
 */
const collectPackages = async (root, modules, entries) => {
  /** @type {import('node:fs').Dirent[]} */
  let children;
  try {
    children = await readdir(modules, { withFileTypes: true });
  } catch (error) {
    if (isRecord(error) && error['code'] === 'ENOENT') return;
    throw error;
  }
  for (const child of children.sort((left, right) => compareCodeUnits(left.name, right.name))) {
    // npm's own bookkeeping (`.bin`, the hidden lockfile) is not a package.
    if (child.name.startsWith('.')) continue;
    const path = join(modules, child.name);
    if (child.name.startsWith('@') && child.isDirectory()) {
      for (const scoped of (await readdir(path)).sort(compareCodeUnits)) {
        if (!scoped.startsWith('.')) await recordPackage(root, join(path, scoped), entries);
      }
    } else {
      await recordPackage(root, path, entries);
    }
  }
};

/**
 * Lists every package installed beneath `projectDirectory/node_modules`, with a content digest.
 *
 * @param {string} projectDirectory
 * @returns {Promise<InventoryEntry[]>}
 */
export const readInstalledInventory = async (projectDirectory) => {
  const modules = join(projectDirectory, 'node_modules');
  if (!(await lstat(modules)).isDirectory()) {
    throw new Error(`${modules} is not a real directory`);
  }
  /** @type {InventoryEntry[]} */
  const entries = [];
  await collectPackages(projectDirectory, modules, entries);
  if (entries.length === 0) throw new Error(`No installed packages were found in ${modules}`);
  return entries.sort((left, right) => compareCodeUnits(left.path, right.path));
};

/**
 * @param {readonly InventoryEntry[]} entries
 * @returns {string}
 */
export const inventoryDigest = (entries) => {
  const rows = entries.map(({ path, name, version, digest }) => [path, name, version, digest]);
  return `sha256:${createHash('sha256').update(JSON.stringify(rows)).digest('hex')}`;
};

/**
 * Describes every difference between the audited inventory and an installed one.
 *
 * @param {readonly InventoryEntry[]} expected
 * @param {readonly InventoryEntry[]} actual
 * @returns {string[]} An empty list only when both inventories are non-empty and identical.
 */
export const inventoryDrift = (expected, actual) => {
  if (expected.length === 0) return ['the audited inventory is empty'];
  const installed = new Map(actual.map((entry) => [entry.path, entry]));
  /** @type {string[]} */
  const drift = [];
  for (const entry of expected) {
    const found = installed.get(entry.path);
    installed.delete(entry.path);
    if (found === undefined) {
      drift.push(`missing ${entry.path} (${entry.name}@${entry.version})`);
    } else if (found.name !== entry.name || found.version !== entry.version) {
      drift.push(
        `${entry.path} is ${found.name}@${found.version}, audited ${entry.name}@${entry.version}`,
      );
    } else if (found.digest !== entry.digest) {
      drift.push(`${entry.path} (${entry.name}@${entry.version}) has different contents`);
    }
  }
  for (const entry of installed.values()) {
    drift.push(`unaudited ${entry.path} (${entry.name}@${entry.version})`);
  }
  return drift;
};

/**
 * @param {unknown} value
 * @returns {InventoryEntry[]}
 */
const parseInventory = (value) => {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('the audited inventory is missing or empty');
  }
  return value.map((entry) => {
    if (!isRecord(entry)) throw new Error('the audited inventory is malformed');
    const { path, name, version, digest } = entry;
    if (
      typeof path !== 'string' ||
      typeof name !== 'string' ||
      typeof version !== 'string' ||
      typeof digest !== 'string'
    ) {
      throw new Error('the audited inventory is malformed');
    }
    return { path, name, version, digest };
  });
};

/**
 * Reads the receipts written by successful gated installations.
 *
 * @param {URL} receiptsUrl
 * @returns {Promise<GateReceipt[]>}
 */
export const readGateReceipts = async (receiptsUrl) => {
  /** @type {string} */
  let text;
  try {
    text = await readFile(receiptsUrl, 'utf8');
  } catch (error) {
    if (isRecord(error) && error['code'] === 'ENOENT') return [];
    throw error;
  }
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      /** @type {unknown} */
      const receipt = JSON.parse(line);
      if (
        !isRecord(receipt) ||
        typeof receipt['workspace'] !== 'string' ||
        typeof receipt['inventory'] !== 'string'
      ) {
        throw new Error('A gate receipt is malformed');
      }
      return { workspace: receipt['workspace'], inventory: receipt['inventory'] };
    });
};

/**
 * Runs npm on Runtime's behalf, then refuses an installed tree that differs from the audited one.
 *
 * Runtime treats a non-zero exit as a failed materialization: it discards the staging directory and
 * never commits, verifies, or launches the installation. Any missing or malformed evidence fails
 * the same way.
 *
 * @param {URL} configUrl JSON with the real `npmCliPath` and the audited `expected` inventory.
 * @param {readonly string[]} args The arguments Runtime passed to npm.
 * @returns {Promise<number>} The process exit code.
 */
export const runInventoryGatedNpm = async (configUrl, args) => {
  /** @param {string} message */
  const refuse = (message) => {
    process.stderr.write(`inventory gate: ${message}\n`);
    return 1;
  };
  try {
    /** @type {unknown} */
    const config = JSON.parse(await readFile(configUrl, 'utf8'));
    if (!isRecord(config) || typeof config['npmCliPath'] !== 'string') {
      return refuse('the real npm CLI is not configured');
    }
    const expected = parseInventory(config['expected']);
    if (args[0] !== 'install') return refuse('only npm install may prepare an artifact');
    if (!args.includes('--ignore-scripts') || process.env['npm_config_ignore_scripts'] !== 'true') {
      return refuse('npm lifecycle scripts must stay disabled');
    }
    const npm = spawnSync(process.execPath, [config['npmCliPath'], ...args], {
      stdio: 'inherit',
      windowsHide: true,
    });
    if (npm.error) return refuse(`npm could not start: ${npm.error.message}`);
    if (npm.status !== 0) return npm.status ?? 1;
    const actual = await readInstalledInventory(process.cwd());
    const drift = inventoryDrift(expected, actual);
    if (drift.length > 0) {
      return refuse(
        `the prepared dependencies differ from the audited consumer: ${drift.slice(0, 5).join('; ')}`,
      );
    }
    const receipt = { workspace: process.cwd(), inventory: inventoryDigest(actual) };
    await appendFile(new URL('./receipts.jsonl', configUrl), `${JSON.stringify(receipt)}\n`);
    return 0;
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
};
