'use strict';

const path = require('node:path');
const { createHash } = require('node:crypto');
const { Script } = require('node:vm');
const ts = require('typescript');
const { compileResource } = require('./index');
const schema = require('./migration-schema');
const { registerKind, getRegistration, metadataLines } = require('./migration-providers');

const identifier = /^[A-Za-z_$][\w$]*$/;
const primitives = new Set(['any', 'unknown', 'number', 'string', 'boolean', 'bigint', 'symbol',
  'object', 'array', 'function', 'null', 'undefined', 'void']);
const description = comment => (ts.getTextOfJSDocComment(comment) || '').replace(/\s+/g, ' ').trim();
const outputPreamble = '"use strict";\n\n';
const wrapperBindings = new Set(['module', 'Object', 'require', '__dirname']);
const coffeeString = value => JSON.stringify(value).replace(/#\{/g, '\\#{');

function readType(node, schemaTypes) {
  if (!node) return;
  if (ts.isJSDocAllType(node)) return 'any';
  if (ts.isJSDocUnknownType(node)) return 'unknown';
  if (ts.isJSDocNullableType(node) || ts.isJSDocOptionalType(node)) {
    const inner = readType(node.type, schemaTypes);
    if (!inner) return;
    if (ts.isJSDocOptionalType(node)) return inner + ' | undefined';
    return node.postfix ? '(' + inner + ')?' : inner + ' | null';
  }
  if (ts.isParenthesizedTypeNode(node) || ts.isArrayTypeNode(node)) {
    const inner = readType(node.type || node.elementType, schemaTypes);
    if (inner) return '(' + inner + ')' + (ts.isArrayTypeNode(node) ? '[]' : '');
    return;
  }
  if (ts.isUnionTypeNode(node)) {
    const alternatives = node.types.map(type => readType(type, schemaTypes));
    if (alternatives.every(Boolean)) return alternatives.join(' | ');
    return;
  }
  if (ts.isTypeReferenceNode(node) && node.typeName.getText() === 'Array' && node.typeArguments?.length === 1) {
    const item = readType(node.typeArguments[0], schemaTypes);
    if (item) return '(' + item + ')[]';
    return;
  }
  const type = node.getText();
  if (primitives.has(type) || schemaTypes?.has(type)) return type;
  const aliases = { Number: 'number', String: 'string', Boolean: 'boolean', Object: 'object', Array: 'array', Function: 'function' };
  return Object.hasOwn(aliases, type) ? aliases[type] : undefined;
}

// The compiler validates the resolved async value. A synchronous JS function may
// also return a promise through its original implementation.
function readReturnType(node, schemaTypes) {
  if (node && ts.isTypeReferenceNode(node) && node.typeName.getText() === 'Promise' && node.typeArguments?.length === 1) {
    return readType(node.typeArguments[0], schemaTypes);
  }
  return readType(node, schemaTypes);
}

function leadingBodyDocs(fn, file) {
  if (!fn.body || !ts.isBlock(fn.body)) return [];
  const start = fn.body.getStart(file) + 1;
  const ranges = new Map();
  for (const range of [...(ts.getTrailingCommentRanges(file.text, start) || []),
    ...(ts.getLeadingCommentRanges(file.text, start) || [])]) {
    if (file.text.startsWith('/**', range.pos)) ranges.set(range.pos, range);
  }
  return [...ranges.values()].flatMap(range => {
    const source = file.text.slice(range.pos, range.end) + '\nfunction documented() {}';
    const docs = ts.createSourceFile(file.fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
      .statements[0].jsDoc || [];
    return docs.map(doc => ({ doc, start: range.pos }));
  });
}

function functionCandidates(file) {
  const candidates = [];
  const exports = new Map();
  for (const statement of file.statements) {
    const exported = ts.getModifiers(statement)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier &&
        statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) {
        exports.set((element.propertyName || element.name).text, { exportName: element.name.text, esm: true });
      }
    } else if (ts.isExportAssignment(statement)) {
      const fn = statement.expression;
      if (ts.isIdentifier(fn)) exports.set(fn.text, { exportName: 'default', esm: true });
      else if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
        candidates.push({ fn, docs: statement.jsDoc, name: fn.name?.text, exportName: 'default', esm: true });
      }
    } else if (ts.isFunctionDeclaration(statement) && statement.body) {
      const isDefault = statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword);
      candidates.push({ fn: statement, docs: statement.jsDoc, name: statement.name?.text,
        exportName: isDefault ? 'default' : exported ? statement.name?.text : undefined, esm: true });
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const fn = declaration.initializer;
        if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) continue;
        const name = ts.isIdentifier(declaration.name) ? declaration.name.text : undefined;
        candidates.push({ fn, docs: declaration.jsDoc || statement.jsDoc, name,
          exportName: exported ? name : undefined, esm: true });
      }
    } else if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression)) {
      const { left, operatorToken, right } = statement.expression;
      if (operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
      const target = left.getText(file);
      const match = /^(?:module\.)?exports\.([A-Za-z_$][\w$]*)$/.exec(target);
      const exportName = match?.[1] || (target === 'module.exports' ? '' : undefined);
      if (exportName === undefined) continue;
      if (ts.isIdentifier(right)) exports.set(right.text, { exportName, esm: false });
      else if (ts.isArrowFunction(right) || ts.isFunctionExpression(right)) {
        candidates.push({ fn: right, docs: statement.jsDoc, name: match?.[1] || right.name?.text, exportName, esm: false });
      } else if (!exportName && ts.isObjectLiteralExpression(right)) {
        for (const property of right.properties) {
          if (ts.isShorthandPropertyAssignment(property)) {
            exports.set(property.name.text, { exportName: property.name.text, esm: false });
          } else if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && ts.isIdentifier(property.initializer)) {
            exports.set(property.initializer.text, { exportName: property.name.text, esm: false });
          }
        }
      }
    }
  }
  return candidates.map(candidate => candidate.exportName === undefined && exports.has(candidate.name)
    ? { ...candidate, ...exports.get(candidate.name) } : candidate);
}

function literal(node) {
  if (!node) return;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return { source: coffeeString(node.text), type: 'string' };
  }
  const text = node.getText();
  if (ts.isNumericLiteral(node) || (ts.isPrefixUnaryExpression(node) &&
      node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand))) {
    const operand = ts.isNumericLiteral(node) ? node : node.operand;
    const value = Number(operand.text);
    if (Number.isFinite(value)) return { source: (node === operand ? '' : '-') + String(value), type: 'number' };
  }
  if (['null', 'true', 'false'].includes(text)) return { source: text, type: text === 'null' ? 'null' : 'boolean' };
}

function parameters(fn, tags, positionalContract, registered) {
  if (fn.parameters.some(param => param.dotDotDotToken)) throw new Error('rest parameters require manual migration');
  const [first] = fn.parameters;
  if (fn.parameters.length === 1 && ts.isObjectBindingPattern(first.name)) {
    if (registered && !positionalContract) {
      const binding = tags.size === 1 ? [...tags.keys()][0] : 'args';
      return { bindings: [{ name: binding, initializer: first.initializer }], object: false, native: false };
    }
    if (first.initializer && !(ts.isObjectLiteralExpression(first.initializer) && !first.initializer.properties.length)) {
      throw new Error('flattening requires an empty object parameter default');
    }
    let native = true;
    let rest = false;
    const bindings = [];
    for (const element of first.name.elements) {
      if (element.dotDotDotToken) {
        rest = true;
        native = false;
        continue;
      }
      const property = element.propertyName || element.name;
      if (!ts.isIdentifier(property)) throw new Error('computed property bindings require manual migration');
      if (element.propertyName || !ts.isIdentifier(element.name)) native = false;
      bindings.push({ name: property.text, initializer: element.initializer });
    }
    if (rest) {
      if (!positionalContract || !tags.size) throw new Error('object rest bindings need documented fields');
      for (const name of tags.keys()) {
        if (!bindings.some(binding => binding.name === name)) bindings.push({ name });
      }
    }
    return { bindings, object: true, native };
  }
  const bindings = fn.parameters.map(param => {
    if (!ts.isIdentifier(param.name)) throw new Error('destructuring requires a single object parameter');
    return { name: param.name.text, initializer: param.initializer };
  });
  // Registered tools and commands also document the keys of opaque options.
  if (positionalContract && bindings.length === 1 && !tags.has(bindings[0].name) && tags.size) {
    return { bindings: [...tags.keys()].map(name => ({ name })), object: true, native: false };
  }
  return { bindings, object: false, native: true };
}

const binaryOperators = new Map([
  ['+', '+'], ['-', '-'], ['*', '*'], ['/', '/'], ['%', '%'],
  ['===', 'is'], ['!==', 'isnt'], ['&&', 'and'], ['||', 'or'],
  ['<', '<'], ['<=', '<='], ['>', '>'], ['>=', '>=']
]);

function nativeExpression(node, names) {
  const value = literal(node);
  if (value) return value.source;
  if (ts.isIdentifier(node) && names.has(node.text)) return node.text;
  if (ts.isParenthesizedExpression(node)) return nativeExpression(node.expression, names);
  if (ts.isObjectLiteralExpression(node)) {
    const fields = [];
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name) || property.name.text === '__proto__') return;
      const value = nativeExpression(property.initializer, names);
      if (!value) return;
      fields.push(coffeeString(property.name.text) + ': ' + value);
    }
    return '{' + fields.join(', ') + '}';
  }
  if (ts.isArrayLiteralExpression(node)) {
    const items = node.elements.map(item => nativeExpression(item, names));
    if (items.every(Boolean)) return '[' + items.join(', ') + ']';
    return;
  }
  if (ts.isBinaryExpression(node)) {
    const operator = binaryOperators.get(node.operatorToken.getText());
    if (!operator) return;
    const left = nativeExpression(node.left, names);
    const right = nativeExpression(node.right, names);
    if (left && right) return '(' + left + ' ' + operator + ' ' + right + ')';
  }
}

function returnedExpression(fn) {
  if (!ts.isBlock(fn.body)) return fn.body;
  const [statement] = fn.body.statements;
  if (fn.body.statements.length === 1 && ts.isReturnStatement(statement)) return statement.expression;
}

function moduleImport(filename, destination, asyncEsm) {
  let fromOutput = path.relative(path.dirname(destination), filename).split(path.sep).join('/');
  if (!fromOutput.startsWith('../')) fromOutput = './' + fromOutput;
  const specifier = coffeeString(fromOutput);
  if (!asyncEsm) return 'require(' + specifier + ')';
  return 'await import(require("node:url").pathToFileURL(require("node:path").resolve(__dirname, ' + specifier + ')).href)';
}

function getExamples(options, candidate, resource) {
  return options.examples?.get(options.relativeFile + '#' + (candidate.name || candidate.exportName || resource));
}

function observeReturn(fn, examples, report) {
  const constant = schema.fromLiteral(returnedExpression(fn));
  if (constant || !examples) return constant;
  const snapshots = [];
  for (const example of examples) {
    try {
      const output = Object.hasOwn(example, 'output') ? example.output : schema.sample(fn, example.args);
      snapshots.push(schema.fromValue(output));
    } catch (error) {
      report('example needs a captured output: ' + error.message);
    }
  }
  if (!snapshots.length) return;
  const observed = snapshots.reduce(schema.merge);
  report(observed ? 'return shape inferred from ' + snapshots.length + ' example(s); review unobserved cases'
    : 'observed return shapes cannot be represented by one generated schema');
  return observed;
}

function declaredReturn(tags) {
  const returns = tags.filter(ts.isJSDocReturnTag);
  if (returns.length > 1) throw new Error('more than one @returns');
  let type = returns[0]?.typeExpression?.type;
  if (type && ts.isTypeReferenceNode(type) && type.typeName.getText() === 'Promise') type = type.typeArguments?.[0];
  return { tag: returns[0], type };
}

function generateFunctionContract(candidate, tags, options, report) {
  const { fn, name, exportName } = candidate;
  const resource = name || exportName;
  if (!identifier.test(resource || '')) throw new Error('expected a function name');
  const example = getExamples(options, candidate, resource);
  const prefix = 'function_' + resource.replace(/\$/g, '_') + '_' + createHash('sha256')
    .update(options.relativeFile || options.filename).digest('hex').slice(0, 8);
  const fields = new Map();
  for (const tag of tags.filter(ts.isJSDocParameterTag)) {
    const key = tag.name.getText();
    if (!/^[A-Za-z_]\w*$/.test(key)) continue;
    const parsed = schema.fromType(tag.typeExpression?.type);
    if (!parsed) report('unsupported schema type for ' + key);
    const shape = parsed || (options.allowAny ? 'Json' : undefined);
    if (shape) fields.set(key, tag.isBracketed ? { value: shape } : shape);
  }
  const input = fields.size ? schema.renderShape(prefix + '_Input', { fields }) : undefined;
  const declared = declaredReturn(tags);
  const result = schema.fromType(declared.type) || (!declared.tag && observeReturn(fn, example, report));
  const output = result && schema.renderShape(prefix + '_Output',
    result.fields ? result : { fields: new Map([['value', result]]) });
  if (!output && declared.type?.getText() !== 'void') report('return shape needs review');
  const definitions = [...(input?.definitions || []), ...(output?.definitions || [])];
  if (!definitions.length) throw new Error('no expressible JSDoc contract found');
  return { kind: 'function', resource: prefix, identity: prefix, definitions };
}

function generate(candidate, tags, docs, options, report) {
  const { fn, name, exportName, esm } = candidate;
  const registrations = tags.filter(registerKind);
  if (registrations.length > 1) throw new Error('more than one @register_* on this handler');
  const registration = registrations.length
    ? getRegistration(registrations[0], name, description(registrations[0].comment), options)
    : { kind: options.kind, resource: name, metadata: new Map() };
  const { kind, originalKind } = registration;
  const method = originalKind === 'router'
    ? description(tags.find(tag => tag.tagName.text === 'method')?.comment).split(/\s+/)[0].toUpperCase() || 'GET'
    : '';
  const resource = originalKind === 'router' && method !== 'GET' && registration.resource === registration.rawName
    ? registration.resource + '_' + method.toLowerCase() : registration.resource;
  const identity = method ? method + ' ' + registration.rawName
    : originalKind === 'hook' ? resource : registration.rawName || resource;
  if (!identifier.test(resource || '')) throw new Error('expected an identifier for the resource name');
  if (resource === '__proto__' || wrapperBindings.has(resource)) throw new Error('resource name conflicts with the CommonJS runtime');
  if (fn.asteriskToken) throw new Error('generator functions require manual migration');

  const notes = [];
  const examples = getExamples(options, candidate, resource);
  const definitions = [];
  const schemaPrefix = kind + '_' + resource.replace(/\$/g, '_');
  const namedShape = (name, shape) => {
    const rendered = schema.renderShape(schemaPrefix + name, shape);
    if (!rendered) return;
    definitions.push(...rendered.definitions);
    return rendered.type;
  };
  const fallbackType = label => {
    if (!options.allowAny) throw new Error(label + ' is missing or unsupported (use --allow-any to emit any)');
    notes.push(label + ' is missing or unsupported, emitted any');
    return 'any';
  };

  const paramTags = new Map();
  const nestedTags = new Map();
  const metadata = new Map();
  for (const tag of tags) {
    const key = tag.tagName.text;
    if (ts.isJSDocParameterTag(tag)) {
      const name = tag.name.getText();
      const parts = name.split('.');
      if (!parts.every(part => identifier.test(part))) throw new Error('unsupported @param name ' + name);
      const target = parts.length === 1 ? paramTags : nestedTags;
      if (target.has(name)) throw new Error('duplicate @param ' + name);
      target.set(name, tag);
    } else if (!registerKind(tag) && !ts.isJSDocReturnTag(tag) &&
        !['description', 'desc', 'example', 'see', 'since', 'deprecated', 'typedef', 'template'].includes(key)) {
      if (!/^[A-Za-z_]\w*$/.test(key)) throw new Error('unsupported JSDoc tag @' + key);
      const values = metadata.get(key) || [];
      values.push(description(tag.comment));
      metadata.set(key, values);
    }
  }

  const positionalContract = originalKind === 'tool' || originalKind === 'command';
  const { bindings, object, native } = parameters(fn, paramTags, positionalContract, !!originalKind);
  let adapterDefault = false;
  const args = bindings.map((binding, index) => {
    const tag = paramTags.get(binding.name);
    paramTags.delete(binding.name);
    let shape = schema.fromType(tag?.typeExpression?.type);
    const fields = new Map();
    for (const [field, nested] of nestedTags) {
      const [parent, child, rest] = field.split('.');
      if (parent !== binding.name) continue;
      const type = !rest && schema.fromType(nested.typeExpression?.type);
      if (!type) throw new Error('unsupported shape for @param ' + field);
      fields.set(child, nested.isBracketed ? { value: type } : type);
      nestedTags.delete(field);
    }
    if (fields.size) shape = { fields };
    if (originalKind === 'router' && metadata.has('body') && index === 0) {
      if (!shape?.fields && !/^(req|request)$/.test(binding.name)) shape = schema.parseBody(metadata.get('body')[0]) || shape;
      notes.push('@body is a documented shape; confirm the router input source');
    }
    const documented = readType(tag?.typeExpression?.type, options.schemaTypes);
    const value = literal(binding.initializer);
    let inferred = false;
    if (!shape && !documented && !value && examples) {
      shape = examples.map(example => schema.fromValue(object ? example.args[0]?.[binding.name] : example.args[index])).reduce(schema.merge);
      inferred = !!shape;
    }
    const structured = (inferred || shape?.fields || shape?.item?.fields || shape?.value?.fields)
      && namedShape('_Input_' + binding.name, shape);
    if (inferred && structured) notes.push('type for ' + binding.name + ' inferred from examples');
    const type = structured || documented || value?.type || fallbackType('type for ' + binding.name);
    if (binding.initializer && !value) adapterDefault = true;
    const optional = binding.initializer || tag?.isBracketed || type.endsWith('?') || type.endsWith(' | undefined');
    const defaultValue = value?.source ?? (optional ? 'undefined' : undefined);
    return { name: binding.name, type, defaultValue, description: description(tag?.comment).replace(/^-\s*/, '') };
  });
  if (paramTags.size || nestedTags.size) {
    throw new Error('@param has no matching argument: ' + [...paramTags.keys(), ...nestedTags.keys()].join(', '));
  }

  const declared = declaredReturn(tags);
  const expression = returnedExpression(fn);
  const declaredShape = schema.fromType(declared.type);
  const observed = observeReturn(fn, examples, message => notes.push(message));
  if (declaredShape && observed && !schema.merge(declaredShape, observed)) {
    notes.push('observed return differs from @returns; inspect the generated contract');
  }
  const scalar = readReturnType(declared.tag?.typeExpression?.type, options.schemaTypes) || (!declared.tag && literal(expression)?.type);
  const shape = declaredShape?.fields || declaredShape?.item?.fields || declaredShape?.value?.fields
    ? declaredShape : !declared.tag ? observed : undefined;
  const returnType = (shape && namedShape('_Output', shape)) || scalar || fallbackType('return type');

  const signature = args.map(arg => arg.name + ': ' + arg.type +
    (arg.defaultValue === undefined ? '' : ' = ' + arg.defaultValue));
  const lines = [kind + ' ' + resource + ' = (' + signature.join(', ') + '): ' + returnType + ' ->'];
  const summary = description(tags.find(tag => ['description', 'desc'].includes(tag.tagName.text))?.comment) ||
    docs.map(doc => description(doc.comment)).find(Boolean);
  if (summary) lines.push('  @description ' + JSON.stringify(summary));
  lines.push(...metadataLines(registration, metadata, summary));
  for (const arg of args) {
    if (arg.description) lines.push('  @param ' + arg.name + ' - ' + JSON.stringify(arg.description));
  }

  const async = fn.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword);
  const body = !async && native && !adapterDefault && expression && nativeExpression(expression, new Set(args.map(arg => arg.name)));
  if (body) {
    lines.push('  ' + body);
  } else {
    if (exportName === undefined) throw new Error('complex handler needs an exported JavaScript function for the adapter');
    if (args.some(arg => wrapperBindings.has(arg.name))) {
      throw new Error('parameter name conflicts with the generated wrapper');
    }
    if (esm && !async && !options.requireEsm) {
      throw new Error('synchronous ESM handler needs --require-esm or a manual port');
    }
    if (adapterDefault) notes.push('non-literal default stays in the JavaScript adapter');
    const load = moduleImport(options.filename, options.destination, esm && async);
    let local = '__legacy';
    while ([name, resource, ...args.map(arg => arg.name)].includes(local)) local += '_';
    lines.push('  ' + local + ' = (' + load + ')' + (exportName ? '[' + coffeeString(exportName) + ']' : ''));
    if (object) {
      // Leave undefined keys absent so the legacy function's defaults run.
      const fields = args.map((arg, index) => '[' + coffeeString(arg.name) + ', arguments[' + index + ']]');
      lines.push('  ' + local + '.call(this, Object.fromEntries([' + fields.join(', ') +
        '].filter((entry) -> entry[1] isnt undefined)))');
    } else {
      lines.push('  ' + local + '.apply(this, arguments)');
    }
  }
  const source = lines.join('\n') + '\n';
  validateOutput(outputPreamble + source, options.destination);
  if (registration.conventional && !registration.contract && originalKind !== 'tool') {
    notes.push('requires a ' + kind + ' provider that implements the legacy registration contract');
  }
  notes.forEach(report);
  return { kind, resource, identity, source, definitions };
}

function migrateSource(source, options) {
  const file = ts.createSourceFile(options.filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const diagnostics = [];
  const report = (node, level, message) => {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    diagnostics.push({ line: line + 1, level, message });
  };
  if (file.parseDiagnostics.length) {
    const error = file.parseDiagnostics[0];
    const { line } = file.getLineAndCharacterOfPosition(error.start || 0);
    return { resources: [], diagnostics: [{ line: line + 1, level: 'skip',
      message: ts.flattenDiagnosticMessageText(error.messageText, ' ') }] };
  }
  const resources = [];
  const handled = new Set();
  for (const candidate of functionCandidates(file)) {
    const attached = [...(candidate.docs || []), ...(candidate.fn.jsDoc || [])];
    const body = leadingBodyDocs(candidate.fn, file);
    const docs = [...new Set([...attached, ...body.map(entry => entry.doc)])];
    attached.forEach(doc => handled.add(doc.getStart(file)));
    body.forEach(entry => handled.add(entry.start));
    const tags = docs.flatMap(doc => [...(doc.tags || [])]);
    const registered = tags.some(registerKind);
    if (!registered && ((!options.kind && !options.contracts) || candidate.exportName === undefined ||
        !tags.some(tag => ts.isJSDocParameterTag(tag) || ts.isJSDocReturnTag(tag)))) continue;
    try {
      const review = message => report(candidate.fn, 'review', message);
      const converted = registered || options.kind ? generate(candidate, tags, docs, options, review)
        : generateFunctionContract(candidate, tags, options, review);
      resources.push({ ...converted, line: file.getLineAndCharacterOfPosition(candidate.fn.getStart(file)).line + 1 });
    } catch (error) {
      report(candidate.fn, 'skip', (candidate.name || '<anonymous>') + ': ' + error.message);
    }
  }
  function unhandled(doc, start) {
    if (handled.has(start) || !doc.tags?.some(registerKind)) return;
    handled.add(start);
    const { line } = file.getLineAndCharacterOfPosition(start);
    diagnostics.push({ line: line + 1, level: 'skip',
      message: 'registration is attached to a handler binding the migrator could not resolve' });
  }
  function visit(node) {
    for (const doc of node.jsDoc || []) unhandled(doc, doc.getStart(file));
    if (ts.isFunctionLike(node)) {
      for (const entry of leadingBodyDocs(node, file)) unhandled(entry.doc, entry.start);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return { resources, diagnostics };
}

function validateOutput(source, filename) {
  const { js } = compileResource(source, { filename });
  new Script(js, { filename });
}

module.exports = { migrateSource, outputPreamble, validateOutput };
