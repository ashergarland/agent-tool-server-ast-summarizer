import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  materializeNpmLocalArtifact,
  type NpmArtifactMaterializationOptions,
  type NpmLocalArtifactSpec,
} from '@agent-tool-platform/runtime';
import { runNpmLocalArtifactConformance } from '@agent-tool-platform/testkit/local-artifact';
import {
  assertCleanAudit,
  auditedConsumerInventory,
  createInventoryGatedNpm,
  gateReceipts,
  inventoryDigest,
  subresourceIntegrity,
  verifiedPreparedLaunch,
  type InventoryEntry,
} from '../../scripts/artifact-gate.js';

/**
 * Regressions for the packed-artifact release gate used by `npm run package:smoke`.
 *
 * Zero-dependency fixture tarballs keep these offline while exercising the same Runtime
 * materialization, gated npm CLI, and pre-launch verification the publisher's smoke uses.
 */

const npmCli = [
  process.env['npm_execpath'],
  join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
].find((path) => path?.endsWith('npm-cli.js') && existsSync(path));
const tsxCli = fileURLToPath(new URL('../../node_modules/tsx/dist/cli.mjs', import.meta.url));
const packageSmoke = fileURLToPath(new URL('../../scripts/package-smoke.ts', import.meta.url));

interface Fixture {
  readonly tarball: string;
  readonly spec: NpmLocalArtifactSpec;
  readonly audited: InventoryEntry[];
}

let work: string;
let plain: Fixture;
let lifecycle: Fixture;
let setups = 0;

const npm = (args: string[], cwd: string): string => {
  if (npmCli === undefined) throw new Error('Run the tests through npm so its CLI can be found');
  const result = spawnSync(process.execPath, [npmCli, ...args], { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`npm ${args.join(' ')} failed:\n${result.stderr}`);
  return result.stdout;
};

const createFixture = async (name: string, scripts: Record<string, string>): Promise<Fixture> => {
  const source = join(work, name);
  await mkdir(source);
  await writeFile(
    join(source, 'package.json'),
    JSON.stringify({ name, version: '1.0.0', bin: { [name]: 'bin.js' }, scripts }),
  );
  await writeFile(join(source, 'bin.js'), "process.stdout.write(require('./lib.js'));\n");
  await writeFile(join(source, 'lib.js'), "module.exports = 'fixture-ok';\n");
  const [packed] = JSON.parse(
    npm(['pack', '--ignore-scripts', '--json', '--pack-destination', work], source),
  ) as { filename: string }[];
  const tarball = join(work, packed?.filename ?? '');
  const integrity = subresourceIntegrity(await readFile(tarball));

  const consumer = join(work, `${name}-consumer`);
  await mkdir(consumer);
  await writeFile(
    join(consumer, 'package.json'),
    JSON.stringify({ private: true, dependencies: { [name]: `file:../${packed?.filename}` } }),
  );
  npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', '--offline'], consumer);
  return {
    tarball,
    spec: {
      packageName: name,
      version: '1.0.0',
      binName: name,
      integrity,
      lifecycleScripts: 'forbidden',
    },
    audited: await auditedConsumerInventory(consumer, {
      packageName: name,
      version: '1.0.0',
      integrity,
    }),
  };
};

const gatedPreparation = async (fixture: Fixture, audited: readonly InventoryEntry[]) => {
  if (npmCli === undefined) throw new Error('Run the tests through npm so its CLI can be found');
  setups += 1;
  const gate = join(work, `gate-${setups}`);
  const materialization: NpmArtifactMaterializationOptions = {
    root: join(work, `prepared-${setups}`),
    source: { kind: 'archive', path: fixture.tarball },
    npmCliPath: await createInventoryGatedNpm(gate, npmCli, audited),
  };
  return { gate, materialization };
};

beforeAll(async () => {
  work = await realpath(await mkdtemp(join(tmpdir(), 'ast-artifact-gate-')));
  plain = await createFixture('ast-gate-fixture', {});
  lifecycle = await createFixture('ast-gate-lifecycle', {
    postinstall: "node -e \"require('node:fs').writeFileSync('lifecycle-ran', '')\"",
  });
}, 120_000);

afterAll(async () => {
  await rm(work, { recursive: true, force: true, maxRetries: 3 });
});

describe('packed-artifact release gate', { timeout: 120_000 }, () => {
  it('launches only after the prepared tree matches the audited consumer', async () => {
    const { gate, materialization } = await gatedPreparation(plain, plain.audited);

    const prepared = await materializeNpmLocalArtifact(plain.spec, materialization);
    const verified = await verifiedPreparedLaunch(plain.spec, materialization, plain.audited);

    expect(prepared.disposition).toBe('materialized');
    expect(verified.launch).toEqual(prepared.launch);
    const run = spawnSync(verified.launch.executablePath, [verified.launch.entrypointPath], {
      encoding: 'utf8',
    });
    expect(run.stdout).toBe('fixture-ok');
    const receipts = await gateReceipts(gate);
    expect(receipts.map((receipt) => receipt.inventory)).toEqual([inventoryDigest(plain.audited)]);
  });

  it('fails closed when preparation is broken or evidence is missing', async () => {
    const { gate, materialization } = await gatedPreparation(plain, plain.audited);
    const corrupted = join(work, 'corrupted.tgz');
    await writeFile(corrupted, Buffer.concat([await readFile(plain.tarball), Buffer.from([0])]));

    await expect(
      materializeNpmLocalArtifact(plain.spec, {
        ...materialization,
        source: { kind: 'archive', path: corrupted },
      }),
    ).rejects.toMatchObject({ code: 'integrity-mismatch' });
    await rm(join(gate, 'inventory.json'));
    await expect(materializeNpmLocalArtifact(plain.spec, materialization)).rejects.toMatchObject({
      code: 'materialization-failed',
    });
    await expect(
      createInventoryGatedNpm(join(work, 'empty-gate'), npmCli ?? '', []),
    ).rejects.toThrow('No audited inventory');

    await expect(
      verifiedPreparedLaunch(plain.spec, materialization, plain.audited),
    ).rejects.toMatchObject({ code: 'not-materialized' });
    expect(await gateReceipts(gate)).toEqual([]);
  });

  it('refuses a prepared tree that differs from the audited consumer', async () => {
    const drifted = plain.audited.map((entry) => ({
      ...entry,
      digest: `sha256:${'0'.repeat(64)}`,
    }));
    const refused = await gatedPreparation(plain, drifted);

    await expect(
      materializeNpmLocalArtifact(plain.spec, refused.materialization),
    ).rejects.toMatchObject({ code: 'materialization-failed' });
    await expect(
      verifiedPreparedLaunch(plain.spec, refused.materialization, drifted),
    ).rejects.toMatchObject({ code: 'not-materialized' });
    expect(await gateReceipts(refused.gate)).toEqual([]);

    const exact = await gatedPreparation(plain, plain.audited);
    await materializeNpmLocalArtifact(plain.spec, exact.materialization);
    const missing = [
      ...plain.audited,
      { path: 'node_modules/unaudited', name: 'unaudited', version: '1.0.0', digest: 'sha256:0' },
    ];
    await expect(
      verifiedPreparedLaunch(plain.spec, exact.materialization, missing),
    ).rejects.toThrow('differ from the audited consumer: missing node_modules/unaudited');
  });

  it('rejects an installation tampered with after preparation', async () => {
    const { materialization } = await gatedPreparation(plain, plain.audited);
    const prepared = await materializeNpmLocalArtifact(plain.spec, materialization);

    await appendFile(join(dirname(prepared.launch.entrypointPath), 'lib.js'), '// tampered\n');

    await expect(
      verifiedPreparedLaunch(plain.spec, materialization, plain.audited),
    ).rejects.toMatchObject({ code: 'corrupt-installation' });
  });

  it('gates Testkit preparation and keeps lifecycle scripts disabled', async () => {
    const { gate, materialization } = await gatedPreparation(lifecycle, lifecycle.audited);

    const result = await runNpmLocalArtifactConformance({
      spec: lifecycle.spec,
      materialization,
      expectedOutput: 'fixture-ok',
      lifecycleMarkerName: 'lifecycle-ran',
    });

    expect(result.failures).toEqual([]);
    expect(await gateReceipts(gate)).toHaveLength(1);
    const scripted = spawnSync(
      process.execPath,
      [materialization.npmCliPath ?? '', 'install', lifecycle.tarball],
      { cwd: work, env: { PATH: dirname(process.execPath) }, encoding: 'utf8' },
    );
    expect(scripted.status).toBe(1);
    expect(scripted.stderr).toContain('npm lifecycle scripts must stay disabled');
  });

  it('refuses a clean audit report unless npm queried the advisory service', () => {
    const registryUrl = 'https://registry.npmjs.org/';
    const report = JSON.stringify({
      auditReportVersion: 2,
      vulnerabilities: {},
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 },
        dependencies: { prod: plain.audited.length + 1, dev: 0, total: plain.audited.length + 1 },
      },
    });
    const queried = `npm http fetch POST 200 ${registryUrl}-/npm/v1/security/advisories/bulk 96ms\n`;

    expect(() => assertCleanAudit(report, '', plain.audited, registryUrl)).toThrow(
      'npm audit did not query https://registry.npmjs.org/ for advisories',
    );
    expect(() => assertCleanAudit(report, queried, plain.audited, registryUrl)).not.toThrow();
  });

  it('refuses a supplied tarball that is not the stamped checkout before installing it', async () => {
    const source = join(work, 'earlier-release');
    await mkdir(source);
    await writeFile(
      join(source, 'package.json'),
      JSON.stringify({ name: '@agent-tool-platform/ast-summarizer', version: '0.1.1' }),
    );
    const [packed] = JSON.parse(
      npm(['pack', '--ignore-scripts', '--json', '--pack-destination', work], source),
    ) as { filename: string }[];

    const smoke = spawnSync(
      process.execPath,
      [tsxCli, packageSmoke, '--tarball', join(work, packed?.filename ?? '')],
      { cwd: work, env: { ...process.env, npm_execpath: npmCli }, encoding: 'utf8' },
    );

    expect(smoke.status).not.toBe(0);
    expect(smoke.stderr).toContain('The supplied tarball version "0.1.1" differs');
    expect(smoke.stdout).not.toContain('External consumer audit');
  });
});
