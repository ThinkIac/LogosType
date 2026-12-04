'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { migrateSource, outputPreamble, validateOutput } = require('./migrate-jsdoc');

const { compileCatalog, createSchemaCatalog } = require('./index');
const { discoverProviders } = require('./migration-providers');

const jsFile = /\.(?:js|cjs|mjs)$/i;
const schemaFile = /\.(?:schema|prisma|scriba)$/i;
const ignoredDirectories = new Set(['node_modules', 'dist', 'build', 'generated', 'vendor',
  'data', 'uploads', 'secrets', 'backups', 'snapshots', 'sessions', 'test', 'tests', '__tests__']);
const usage = [
  'Usage: logostype-migrate <file-or-directory> [options]',
  '',
  '  --dry-run          Show new .type and .schema files as a diff (default)',
  '  --write            Write the generated files without overwriting existing files',
  '  --out-dir <dir>    Output directory (default: .logostype-migration in the project)',
  '  --workspace        Migrate each package under the input directory',
  '  --providers <path> Discover additional provider declarations in .type files',
  '  --examples <json>  Use input examples or captured input/output pairs',
  '  --contracts       Also generate .schema contracts for ordinary JSDoc exports',
  '  --kind <provider>  Also migrate ordinary JSDoc exports for this provider',
  '  --allow-any        Emit any for missing or unsupported types and report each use',
  '  --require-esm      Wrap synchronous ESM handlers with require() on compatible Node versions',
  '  --help             Show this help',
].join('\n');

function parseArgs(argv, context) {
  const options = {};
  const booleans = { '--allow-any': 'allowAny', '--require-esm': 'requireEsm', '--workspace': 'workspace', '--contracts': 'contracts' };
  const values = { '--out-dir': 'outDir', '--kind': 'kind', '--providers': 'providersPath', '--examples': 'examplesPath' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (Object.hasOwn(values, arg)) {
      const value = argv[++i];
      if (!value || value.startsWith('-')) throw new Error(arg + ' requires a value');
      options[values[arg]] = value;
    } else if (Object.hasOwn(booleans, arg)) {
      options[booleans[arg]] = true;
    } else if (arg === '--write' || arg === '--dry-run') {
      if (options.mode && options.mode !== arg) throw new Error('choose --write or --dry-run');
      options.mode = arg;
    } else if (arg.startsWith('-') || options.input) {
      throw new Error('unexpected argument ' + arg);
    } else {
      options.input = path.resolve(arg);
      if (context.root && !fs.existsSync(options.input) && /^[A-Za-z0-9_-]+$/.test(arg)) {
        const localPackage = path.resolve(context.root, 'packages', arg);
        options.input = process.env.PACKAGES_PATH && !fs.existsSync(localPackage)
          ? path.resolve(process.env.PACKAGES_PATH, arg) : localPackage;
      }
    }
  }
  if (!options.input) throw new Error('a file or directory is required');
  if (options.kind && (!/^[A-Za-z_$][\w$]*$/.test(options.kind) ||
      ['module', 'type', 'extensionHook'].includes(options.kind))) {
    throw new Error('--kind requires a resource provider name');
  }
  return options;
}

function collectFiles(dir, outDir) {
  const files = [];
  function visit(parent) {
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || ignoredDirectories.has(entry.name)) continue;
      const filename = path.join(parent, entry.name);
      if (filename === outDir) continue;
      if (entry.isDirectory()) visit(filename);
      if (entry.isFile() && !/\.(?:test|spec)\.([cm]?js|type)$/i.test(entry.name)) files.push(filename);
    }
  }
  visit(dir);
  return files.sort();
}

function readSource(filename) {
  return { filename, source: fs.readFileSync(filename, 'utf8') };
}

function readExamples(filename) {
  if (!filename) return;
  const examples = JSON.parse(fs.readFileSync(filename, 'utf8'));
  if (!examples || typeof examples !== 'object' || Array.isArray(examples)) throw new Error('examples must be a JSON object');
  const entries = Object.entries(examples);
  for (const [key, samples] of entries) {
    if (!key.includes('#') || !Array.isArray(samples) || !samples.length ||
        samples.some(sample => !sample || !Array.isArray(sample.args))) {
      throw new Error('expected a non-empty array of { args, output? } examples for ' + key);
    }
  }
  return new Map(entries);
}

function planPackage(entry, root, outDir, options, report) {
  const stat = fs.statSync(entry);
  const allFiles = collectFiles(root, outDir);
  const inputSchemas = allFiles.filter(filename => schemaFile.test(filename)).map(readSource);
  const schemaTypes = new Set(createSchemaCatalog(inputSchemas).models.flatMap(model =>
    [model.name, ...model.fields.map(field => model.name + '.' + field.name)]));
  const providerFiles = allFiles.filter(filename => /\.type$/i.test(filename));
  const providers = discoverProviders([...new Set([...providerFiles, ...options.providerFiles])].map(readSource));
  const jsFiles = stat.isDirectory() ? allFiles.filter(filename => jsFile.test(filename)) : [entry];
  const planned = [];
  const identities = new Map();
  for (const filename of jsFiles) {
    const relative = path.relative(root, filename);
    const destination = path.join(outDir, relative.replace(/\.[^.]+$/, '.type'));
    const relativeFile = path.relative(options.examplesRoot, filename).split(path.sep).join('/');
    const input = fs.readFileSync(filename, 'utf8');
    if (!/@register_[A-Za-z_$]/.test(input) &&
        (!(options.kind || options.contracts) || !/@(?:param|returns?)\b/.test(input))) continue;
    const { resources, diagnostics } = migrateSource(input, { ...options, filename, destination, providers, relativeFile, schemaTypes });
    diagnostics.forEach(diagnostic => report(filename, diagnostic));
    if (!resources.length) continue;
    planned.push({ filename, destination, resources });
    for (const resource of resources) {
      const key = resource.kind + ':' + resource.identity;
      identities.set(key, (identities.get(key) || 0) + 1);
    }
  }

  const outputs = new Map();
  const schemas = [];
  const sources = [];
  for (const { filename, destination, resources } of planned) {
    const names = new Map();
    for (const { resource } of resources) names.set(resource, (names.get(resource) || 0) + 1);
    const unique = resources.filter(resource => {
      const key = resource.kind + ':' + resource.identity;
      if (identities.get(key) === 1 && names.get(resource.resource) === 1) return true;
      report(filename, { line: resource.line, level: 'skip', message: 'duplicate resource ' + key });
      return false;
    });
    if (!unique.length) continue;
    if (outputs.has(destination)) throw new Error('multiple inputs generate ' + destination);
    const declarations = unique.filter(resource => resource.source);
    if (declarations.length) {
      const source = outputPreamble + declarations.map(resource => resource.source).join('\n');
      validateOutput(source, destination);
      outputs.set(destination, { source, count: declarations.length });
      sources.push({ filename: destination, source });
    }

    const definitions = unique.flatMap(resource => resource.definitions);
    if (definitions.length) {
      const filename = destination.replace(/\.type$/, '.schema');
      const source = definitions.join('\n');
      outputs.set(filename, { source, count: 0 });
      schemas.push({ filename, source });
    }
  }
  if (sources.length || schemas.length) {
    // Link generated declarations against the same schema fragments available to the host.
    const name = path.basename(root);
    compileCatalog({ package: /^[a-z][a-z0-9-]*$/i.test(name) ? name : 'migration', sources,
      schemas: [...inputSchemas.filter(input => !outputs.has(input.filename)), ...schemas] });
  }
  return outputs;
}

function printDiff(file, source) {
  const lines = source.trimEnd().split('\n');
  console.log(['--- /dev/null', '+++ ' + file, '@@ -0,0 +1,' + lines.length + ' @@',
    ...lines.map(line => '+' + line)].join('\n'));
}

function run(options) {
  const stat = fs.statSync(options.input);
  if (!stat.isDirectory() && !(stat.isFile() && jsFile.test(options.input) && !options.workspace)) {
    throw new Error('input must be a directory or a .js, .mjs or .cjs file');
  }
  const root = stat.isDirectory() ? options.input : path.dirname(options.input);
  const outDir = options.outDir ? path.resolve(options.outDir) : path.join(root, '.logostype-migration');
  options.examplesRoot = root;
  options.examples = readExamples(options.examplesPath);
  options.providerFiles = [];
  if (options.providersPath) {
    const location = path.resolve(options.providersPath);
    options.providerFiles = fs.statSync(location).isDirectory() ? collectFiles(location, outDir).filter(file => /\.type$/i.test(file)) : [location];
  }

  let skipped = 0;
  const report = (file, { line, level, message }) => {
    if (level === 'skip') skipped++;
    console.error(path.relative(process.cwd(), file) + ':' + line + ': ' + level + ': ' + message);
  };
  const outputs = new Map();
  if (options.workspace && root === outDir) throw new Error('workspace output directory must differ from the source');
  const packages = options.workspace ? fs.readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && !ignoredDirectories.has(entry.name))
    .map(entry => path.join(root, entry.name))
    .filter(dir => dir !== outDir && fs.existsSync(path.join(dir, 'package.json'))).sort() : [options.input];
  for (const input of packages) {
    const folder = options.workspace ? input : root;
    const destination = options.workspace ? path.join(outDir, path.basename(input)) : outDir;
    try {
      const plan = planPackage(input, folder, destination, options, report);
      for (const filename of plan.keys()) {
        if (outputs.has(filename)) throw new Error('multiple inputs generate ' + filename);
      }
      for (const [filename, output] of plan) outputs.set(filename, output);
    } catch (error) {
      if (!options.workspace) throw error;
      report(input, { line: 1, level: 'skip', message: error.message });
    }
  }

  let written = 0;
  for (const [destination, output] of outputs) {
    try {
      if (fs.readFileSync(destination, 'utf8') !== output.source) throw new Error('output already exists: ' + destination);
      output.existing = true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  for (const [destination, { source, count, existing }] of outputs) {
    if (existing) continue;
    const label = path.relative(process.cwd(), destination);
    if (options.mode === '--write') {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, source, { flag: 'wx' });
      console.log(label);
    } else {
      printDiff(label, source);
    }
    written += count;
  }
  const action = options.mode === '--write' ? 'written' : 'proposed';
  console.error(written + ' resource(s) ' + action + ', ' + skipped + ' skipped.');
  return skipped ? 1 : 0;
}

function main(argv, context = {}) {
  try {
    if (argv.includes('--help') || argv.includes('-h')) {
      console.log(usage);
      return 0;
    }
    return run(parseArgs(argv, context));
  } catch (error) {
    console.error('logostype-migrate: ' + error.message);
    return 1;
  }
}

module.exports = { main };
