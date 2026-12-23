import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  verifyNpmLocalArtifact,
  type NpmArtifactMaterializationOptions,
  type NpmArtifactMaterializationResult,
  type NpmLocalArtifactSpec,
} from '@agent-tool-platform/runtime';
import {
  inventoryDigest,
  inventoryDrift,
  readGateReceipts,
  readInstalledInventory,
  type GateReceipt,
  type InventoryEntry,
} from './artifact-inventory.mjs';

/**
 * Packed-artifact gate.
 *
 * `npm run package:smoke` is the step the pinned Platform release workflow runs before it publishes.
 * These helpers make that step fail closed: the audited consumer's production tree becomes the only
 * dependency tree Runtime may prepare, and a prepared artifact is re-verified and re-inventoried
 * immediately before it is launched.
 */

export { inventoryDigest, type GateReceipt, type InventoryEntry };

export interface CandidateIdentity {
  readonly packageName: string;
  readonly version: string;
  readonly integrity: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const preview = (drift: readonly string[]): string => drift.slice(0, 5).join('; ');

export const subresourceIntegrity = (bytes: Uint8Array): string =>
  `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, nested: unknown) =>
    isRecord(nested)
      ? Object.fromEntries(
          Object.entries(nested).sort(([left], [right]) => (left < right ? -1 : 1)),
        )
      : nested,
  ) ?? 'undefined';

/**
 * Refuses a supplied tarball that is not the package the stamped checkout describes, such as an
 * earlier release. The release workflow stamps the version and gitHead before the smoke runs.
 */
export const assertStampedCandidate = (packed: unknown, checkout: unknown): void => {
  if (!isRecord(packed) || !isRecord(checkout)) {
    throw new Error('The supplied tarball and checkout must both have package manifests');
  }
  for (const field of ['name', 'version', 'gitHead', 'dependencies']) {
    if (canonicalJson(packed[field]) !== canonicalJson(checkout[field])) {
      throw new Error(
        `The supplied tarball ${field} ${canonicalJson(packed[field])} differs from the stamped ` +
          `checkout ${canonicalJson(checkout[field])}`,
      );
    }
  }
};

/**
 * The production inventory of a consumer that installed the candidate tarball.
 *
 * The installed tree must agree with the consumer lockfile, and the lockfile must record the exact
 * candidate bytes. Development-only packages (the consumer's type declarations) are excluded because
 * Runtime never installs them.
 */
export const auditedConsumerInventory = async (
  consumerDirectory: string,
  candidate: CandidateIdentity,
): Promise<InventoryEntry[]> => {
  const lock: unknown = JSON.parse(
    await readFile(join(consumerDirectory, 'package-lock.json'), 'utf8'),
  );
  const packages = isRecord(lock) ? lock['packages'] : undefined;
  if (!isRecord(packages)) throw new Error('The audited consumer lockfile lists no packages');

  const production = new Map<string, { name: string; version: string; integrity: unknown }>();
  const development = new Set<string>();
  for (const [path, entry] of Object.entries(packages)) {
    if (path === '') continue;
    if (
      !isRecord(entry) ||
      typeof entry['version'] !== 'string' ||
      entry['link'] === true ||
      entry['extraneous'] === true
    ) {
      throw new Error(`The audited consumer lockfile entry ${path} is not an installed package`);
    }
    if (entry['dev'] === true) {
      development.add(path);
      continue;
    }
    const name =
      typeof entry['name'] === 'string'
        ? entry['name']
        : path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
    production.set(path, { name, version: entry['version'], integrity: entry['integrity'] });
  }

  const root = production.get(`node_modules/${candidate.packageName}`);
  if (
    root?.name !== candidate.packageName ||
    root.version !== candidate.version ||
    root.integrity !== candidate.integrity
  ) {
    throw new Error('The audited consumer did not install the exact candidate tarball');
  }

  const installed = (await readInstalledInventory(consumerDirectory)).filter(
    (entry) => !development.has(entry.path),
  );
  const unmatched = new Set(production.keys());
  for (const entry of installed) {
    const locked = production.get(entry.path);
    if (locked?.name !== entry.name || locked.version !== entry.version) {
      throw new Error(
        `The audited consumer installed ${entry.path} (${entry.name}@${entry.version}) outside its lockfile`,
      );
    }
    unmatched.delete(entry.path);
  }
  if (unmatched.size > 0) {
    throw new Error(`The audited consumer is missing ${[...unmatched].join(', ')}`);
  }
  return installed;
};

/**
 * Accepts only a parsed `npm audit --json` report with no findings, together with npm's http log
 * showing that the bulk advisory request to `registryUrl` succeeded. npm computes the report's
 * dependency counts locally and prints a clean report without asking the registry when `offline`
 * is set, so the log is the evidence that the audit happened; the production count is a sanity
 * check only.
 */
export const assertCleanAudit = (
  report: string,
  httpLog: string,
  audited: readonly InventoryEntry[],
  registryUrl: string,
): void => {
  const advisoryRequest = `POST 200 ${registryUrl}-/npm/v1/security/advisories/bulk `;
  if (!httpLog.split(/\r?\n/u).some((line) => line.includes(advisoryRequest))) {
    throw new Error(`npm audit did not query ${registryUrl} for advisories`);
  }
  const parsed: unknown = JSON.parse(report);
  const metadata = isRecord(parsed) ? parsed['metadata'] : undefined;
  const vulnerabilities = isRecord(metadata) ? metadata['vulnerabilities'] : undefined;
  const dependencies = isRecord(metadata) ? metadata['dependencies'] : undefined;
  if (
    !isRecord(parsed) ||
    parsed['auditReportVersion'] !== 2 ||
    !isRecord(vulnerabilities) ||
    !isRecord(dependencies)
  ) {
    throw new Error('npm audit returned no usable report');
  }
  if (vulnerabilities['total'] !== 0 || Object.values(vulnerabilities).some((count) => count)) {
    throw new Error(`npm audit reported vulnerabilities: ${JSON.stringify(vulnerabilities)}`);
  }
  const production = dependencies['prod'];
  if (typeof production !== 'number' || production < audited.length) {
    throw new Error('npm audit did not cover every installed production package');
  }
};

const gateConfig = 'inventory.json';
const gateReceiptsFile = 'receipts.jsonl';
const inventoryModule = new URL('./artifact-inventory.mjs', import.meta.url);

/**
 * Writes an npm CLI for Runtime's `npmCliPath` that installs through the real npm, then refuses
 * any tree that is not the audited one, before Runtime commits or launches it.
 */
export const createInventoryGatedNpm = async (
  directory: string,
  npmCliPath: string,
  audited: readonly InventoryEntry[],
): Promise<string> => {
  if (audited.length === 0) throw new Error('No audited inventory is available for the npm gate');
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, gateConfig),
    `${JSON.stringify({ npmCliPath, expected: audited })}\n`,
  );
  const cli = join(directory, 'npm-cli.mjs');
  await writeFile(
    cli,
    `import { runInventoryGatedNpm } from ${JSON.stringify(inventoryModule.href)};\n` +
      `process.exitCode = await runInventoryGatedNpm(new URL('./${gateConfig}', import.meta.url), process.argv.slice(2));\n`,
  );
  return cli;
};

/** Receipts written by the gated npm CLI, one per installation that matched the audited tree. */
export const gateReceipts = (directory: string): Promise<GateReceipt[]> =>
  readGateReceipts(pathToFileURL(join(directory, gateReceiptsFile)));

export const isWithin = (parent: string, child: string): boolean => {
  const path = relative(parent, child);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};

/**
 * Re-verifies a prepared artifact and its dependency tree immediately before launch.
 *
 * Runtime rejects any change to the committed installation; the inventory comparison additionally
 * proves that what is about to run is exactly what the audited consumer contained.
 */
export const verifiedPreparedLaunch = async (
  spec: NpmLocalArtifactSpec,
  materialization: NpmArtifactMaterializationOptions,
  audited: readonly InventoryEntry[],
): Promise<NpmArtifactMaterializationResult> => {
  const verified = await verifyNpmLocalArtifact(spec, materialization);
  const layout = join(materialization.root, ...verified.layout.split('/'));
  const drift = inventoryDrift(audited, await readInstalledInventory(layout));
  if (drift.length > 0) {
    throw new Error(
      `The Runtime-prepared dependencies differ from the audited consumer: ${preview(drift)}`,
    );
  }
  return verified;
};
