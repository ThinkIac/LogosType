'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { compileResource } = require('../lib/logostype');
const { migrateSource, outputPreamble } = require('../lib/logostype/migrate-jsdoc');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'logostype-migrate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function runCli(cwd, ...args) {
  const result = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/logostype-migrate'), ...args],
    { cwd, encoding: 'utf8' });
  if (result.error) throw result.error;
  return result;
}

function compileFile(filename, source) {
  const { js, declarations, docs } = compileResource(source, { filename });
  const runnable = filename + '.cjs';
  fs.writeFileSync(runnable, js);
  return { handler: require(runnable)[declarations[0].name], declarations, docs };
}

test('migrates a destructured default to native LógosType and preserves null', t => {
  const root = fixture(t);
  const filename = path.join(root, 'cart.mjs');
  const destination = path.join(root, 'cart.type');
  const source = [
    '/** Calculates a subtotal.',
    ' * @register_tool cart_subtotal',
    ' * @param {number} price - Unit price',
    ' * @param {?number} [quantity=1] - Item count',
    ' * @returns {number}',
    ' */',
    'export function subtotal({ price, quantity = 1 }) { return price * quantity }',
  ].join('\n');
  const result = migrateSource(source, { filename, destination });
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.resources.length, 1);
  const output = result.resources[0].source;
  assert.match(output, /^tool cart_subtotal = \(price: number, quantity: number \| null = 1\): number ->/);
  assert.doesNotMatch(output, /require\(/);
  const { handler, declarations, docs } = compileFile(destination, outputPreamble + output);
  assert.equal(handler(7, 3), 21);
  assert.equal(handler(7), 7);
  assert.equal(handler(7, 0), 0);
  assert.equal(handler(7, null), 0);
  assert.equal(declarations[0].params[1].default, '1');
  assert.match(docs.cart_subtotal, /@description Calculates a subtotal\./);
  assert.match(docs.cart_subtotal, /@params {number \| null} \[quantity=1\] - Item count/);
});

test('wraps an async ESM export with in-body JSDoc and flattens opaque tool options', async t => {
  const root = fixture(t);
  const filename = path.join(root, 'old #1.mjs');
  const destination = path.join(root, 'output', 'old.type');
  const source = [
    'export async function lookup(options) {',
    '  /**',
    '   * @register_tool find_matches',
    '   * @param {string[]} terms - Search terms',
    '   * @param {number?} limit - Maximum count',
    '   * @returns {Promise<string[]>}',
    '   */',
    '  return this.prefix.concat(options.terms, Object.hasOwn(options, "limit") ? [String(options.limit)] : [])',
    '}',
  ].join('\n');
  fs.writeFileSync(filename, source);
  fs.mkdirSync(path.dirname(destination));
  const result = migrateSource(source, { filename, destination });
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.resources.length, 1);
  const { handler, declarations } = compileFile(destination, outputPreamble + result.resources[0].source);
  assert.equal(declarations[0].returns, '(string)[]');
  assert.equal(declarations[0].params[1].default, 'undefined');
  assert.deepEqual(await handler.call({ prefix: ['a'] }, ['b', 'c']), ['a', 'b', 'c']);
  assert.deepEqual(await handler.call({ prefix: ['a'] }, ['b'], null), ['a', 'b', 'null']);
});

test('preserves the original receiver, call arity and defaults in a CommonJS wrapper', t => {
  const root = fixture(t);
  const filename = path.join(root, 'legacy.cjs');
  const destination = path.join(root, 'legacy.type');
  const source = [
    '"use strict"',
    '/**',
    ' * @register_tool describe_call',
    ' * @param {string} [word=hello]',
    ' * @returns {object}',
    ' */',
    'exports.describe = function (word = "hello") {',
    '  return { word, count: arguments.length, receiver: this }',
    '}',
  ].join('\n');
  fs.writeFileSync(filename, source);
  const result = migrateSource(source, { filename, destination });
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.resources.length, 1);
  const { handler } = compileFile(destination, outputPreamble + result.resources[0].source);
  assert.deepEqual(handler(), { word: 'hello', count: 0, receiver: undefined });
  assert.deepEqual(handler(null), { word: null, count: 1, receiver: undefined });
  const receiver = {};
  assert.deepEqual(handler.call(receiver, 'bye'), { word: 'bye', count: 1, receiver });
});

test('requires opt-in for synchronous ESM wrappers', t => {
  const root = fixture(t);
  const filename = path.join(root, 'legacy.mjs');
  const destination = path.join(root, 'legacy.type');
  const source = [
    'const prefix = "user:"',
    '/** @register_tool label @param {string} value @returns {string} */',
    'export const label = value => prefix + value',
  ].join('\n');
  fs.writeFileSync(filename, source);
  const skipped = migrateSource(source, { filename, destination });
  assert.deepEqual(skipped.resources, []);
  assert.match(skipped.diagnostics[0].message, /--require-esm/);
  const result = migrateSource(source, { filename, destination, requireEsm: true });
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.resources.length, 1);
  if (process.features.require_module) {
    const { handler } = compileFile(destination, outputPreamble + result.resources[0].source);
    assert.equal(handler('A'), 'user:A');
  }
});

test('dry-run and write share the same checked output and preserve existing files', t => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, 'src'));
  fs.mkdirSync(path.join(root, 'node_modules'));
  const input = path.join(root, 'src', 'math.js');
  const source = [
    '/** @param {number} value @returns {number} */',
    'export const double = value => value * 2;',
    '// A tag in a string does not register anything.',
    'const echo = "/** @register_tool fake */";',
  ].join('\n');
  fs.writeFileSync(input, source);
  fs.writeFileSync(path.join(root, 'node_modules', 'ignored.js'), source);
  const args = ['.', '--kind', 'query', '--out-dir', 'converted'];
  const dry = runCli(root, ...args, '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /\+\+\+ converted[/\\]src[/\\]math\.type/);
  assert.match(dry.stdout, /\+query double = \(value: number\): number ->/);
  assert.doesNotMatch(dry.stdout, /ignored|fake/);
  assert.equal(fs.existsSync(path.join(root, 'converted')), false);

  const write = runCli(root, ...args, '--write');
  assert.equal(write.status, 0, write.stderr);
  const output = path.join(root, 'converted', 'src', 'math.type');
  const diffLines = dry.stdout.split('\n').slice(3, -1).map(line => line.slice(1));
  assert.equal(fs.readFileSync(output, 'utf8'), diffLines.join('\n') + '\n');
  assert.equal(fs.readFileSync(input, 'utf8'), source);
  assert.equal(runCli(root, ...args, '--write').status, 0);

  fs.writeFileSync(output, '# Existing work\n');
  const conflict = runCli(root, ...args, '--write');
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /output already exists/);
  assert.equal(fs.readFileSync(output, 'utf8'), '# Existing work\n');
});

test('diagnoses missing types and duplicate names', t => {
  const root = fixture(t);
  const filename = path.join(root, 'missing.js');
  fs.writeFileSync(filename, '/** @register_tool product @param {number} x */\nexport function original(x) { return x * x }\n');
  const skipped = runCli(root, '.');
  assert.equal(skipped.status, 1);
  assert.match(skipped.stderr, /missing\.js:2: skip:.*return type/);
  assert.equal(skipped.stdout, '');
  const reviewed = runCli(root, '.', '--allow-any');
  assert.equal(reviewed.status, 0, reviewed.stderr);
  assert.match(reviewed.stderr, /missing\.js:2: review:.*emitted any/);
  assert.match(reviewed.stdout, /tool product = \(x: number\): any/);

  fs.copyFileSync(filename, path.join(root, 'duplicate.js'));
  const duplicate = runCli(root, '.', '--allow-any');
  assert.equal(duplicate.status, 1);
  assert.equal(duplicate.stdout, '');
  assert.equal((duplicate.stderr.match(/duplicate resource tool:product/g) || []).length, 2);
});
