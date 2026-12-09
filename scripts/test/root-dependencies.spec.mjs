import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const readJson = (...segments) => JSON.parse(
  fs.readFileSync(path.join(process.cwd(), ...segments), 'utf8')
);

test('root dev tooling pins manifest and lockfile versions together', () => {
  const manifest = readJson('package.json');
  const lockfile = readJson('package-lock.json');

  assert.deepEqual(manifest.devDependencies, {
    '@playwright/test': '^1.65.2',
    esbuild: '^0.28.2',
    playwright: '^1.65.2'
  });

  assert.deepEqual(lockfile.packages[''].devDependencies, manifest.devDependencies);
  assert.equal(lockfile.packages['node_modules/@playwright/test'].version, '1.65.2');
  assert.equal(lockfile.packages['node_modules/playwright'].version, '1.65.2');
  assert.equal(lockfile.packages['node_modules/esbuild'].version, '0.28.2');
});

test('root runtime dependencies pin manifest and lockfile versions together', () => {
  const manifest = readJson('package.json');
  const lockfile = readJson('package-lock.json');

  assert.deepEqual(manifest.dependencies, {
    '@modelcontextprotocol/sdk': '^1.32.2',
    'fast-xml-parser': '^5.12.1',
    zod: '^4.6.7'
  });

  assert.deepEqual(lockfile.packages[''].dependencies, manifest.dependencies);
  assert.equal(lockfile.packages['node_modules/@modelcontextprotocol/sdk'].version, '1.32.2');
  assert.equal(lockfile.packages['node_modules/fast-xml-parser'].version, '5.12.1');
  assert.equal(lockfile.packages['node_modules/zod'].version, '4.6.7');
});

test('root keeps audit-patched transitive overrides and lockfile resolutions aligned', () => {
  const manifest = readJson('package.json');
  const lockfile = readJson('package-lock.json');

  assert.deepEqual(manifest.overrides, {
    '@hono/node-server': '2.1.11',
    hono: '4.13.24',
    'express-rate-limit': '8.7.5',
    'ip-address': '10.7.7',
    'fast-uri': '3.1.9',
    qs: '6.17.1',
    'path-to-regexp': '8.4.2',
    'cross-spawn': '7.1.2'
  });

  for (const [name, version] of Object.entries(manifest.overrides)) {
    assert.equal(lockfile.packages[`node_modules/${name}`].version, version);
  }
});
