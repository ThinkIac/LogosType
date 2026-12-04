'use strict';

const path = require('node:path');
const { Script } = require('node:vm');
const ts = require('typescript');
const { compileResource } = require('./index');

const identifier = /^[A-Za-z_$][\w$]*$/;
const primitives = new Set(['any', 'unknown', 'number', 'string', 'boolean', 'bigint', 'symbol',
  'object', 'array', 'function', 'null', 'undefined', 'void']);
const description = comment => (ts.getTextOfJSDocComment(comment) || '').replace(/\s+/g, ' ').trim();
const outputPreamble = '"use strict";\n\n';
const wrapperBindings = new Set(['module', 'Object', 'require', '__dirname']);
const coffeeString = value => JSON.stringify(value).replace(/#\{/g, '\\#{');

function readType(node) {
  if (!node) return;
  if (ts.isJSDocAllType(node)) return 'any';
  if (ts.isJSDocUnknownType(node)) return 'unknown';
  if (ts.isJSDocNullableType(node) || ts.isJSDocOptionalType(node)) {
    const inner = readType(node.type);
    if (!inner) return;
    if (ts.isJSDocOptionalType(node)) return inner + ' | undefined';
    return node.postfix ? '(' + inner + ')?' : inner + ' | null';
  }
  if (ts.isParenthesizedTypeNode(node) || ts.isArrayTypeNode(node)) {
    const inner = readType(node.type || node.elementType);
    if (inner) return '(' + inner + ')' + (ts.isArrayTypeNode(node) ? '[]' : '');
    return;
  }
  if (ts.isUnionTypeNode(node)) {
    const alternatives = node.types.map(readType);
    if (alternatives.every(Boolean)) return alternatives.join(' | ');
    return;
  }
  if (ts.isTypeReferenceNode(node) && node.typeName.getText() === 'Array' && node.typeArguments?.length === 1) {
    const item = readType(node.typeArguments[0]);
    if (item) return '(' + item + ')[]';
    return;
  }
  const type = node.getText();
  if (primitives.has(type)) return type;
  const aliases = { Number: 'number', String: 'string', Boolean: 'boolean', Object: 'object', Array: 'array', Function: 'function' };
  return Object.hasOwn(aliases, type) ? aliases[type] : undefined;
}

// The compiler validates the resolved async value. A synchronous JS function may
// also return a promise through its original implementation.
function readReturnType(node) {
  if (node && ts.isTypeReferenceNode(node) && node.typeName.getText() === 'Promise' && node.typeArguments?.length === 1) {
    return readType(node.typeArguments[0]);
  }
  return readType(node);
}

function leadingBodyDocs(fn, file) {
  if (!ts.isBlock(fn.body)) return [];
  const start = fn.body.getStart(file) + 1;
  const ranges = new Map();
  for (const range of [...(ts.getTrailingCommentRanges(file.text, start) || []),
    ...(ts.getLeadingCommentRanges(file.text, start) || [])]) {
    if (file.text.startsWith('/**', range.pos)) ranges.set(range.pos, range);
  }
  return [...ranges.values()].flatMap(range => {
    const source = file.text.slice(range.pos, range.end) + '\nfunction documented() {}';
    return ts.createSourceFile(file.fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
      .statements[0].jsDoc || [];
  });
}

function functionCandidates(file) {
  const candidates = [];
  for (const statement of file.statements) {
    const exported = ts.getModifiers(statement)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (ts.isFunctionDeclaration(statement) && statement.body) {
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
      if (operatorToken.kind !== ts.SyntaxKind.EqualsToken || !(ts.isArrowFunction(right) || ts.isFunctionExpression(right))) continue;
      const match = /^(?:module\.)?exports\.([A-Za-z_$][\w$]*)$/.exec(left.getText(file));
      if (match) candidates.push({ fn: right, docs: statement.jsDoc, name: match[1], exportName: match[1], esm: false });
    }
  }
  return candidates;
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

function parameters(fn, tags, tool) {
  if (fn.parameters.some(param => param.dotDotDotToken)) throw new Error('rest parameters require manual migration');
  const [first] = fn.parameters;
  if (fn.parameters.length === 1 && ts.isObjectBindingPattern(first.name)) {
    if (first.initializer && !(ts.isObjectLiteralExpression(first.initializer) && !first.initializer.properties.length)) {
      throw new Error('object parameter default must be an empty object');
    }
    const bindings = first.name.elements.map(element => {
      if (element.dotDotDotToken || element.propertyName || !ts.isIdentifier(element.name)) {
        throw new Error('nested, aliased and rest bindings require manual migration');
      }
      return { name: element.name.text, initializer: element.initializer };
    });
    return { bindings, object: true };
  }
  const bindings = fn.parameters.map(param => {
    if (!ts.isIdentifier(param.name)) throw new Error('destructuring requires a single object parameter');
    return { name: param.name.text, initializer: param.initializer };
  });
  // Registered tools often receive one opaque options object with flat tags
  // documenting its keys, even when the function does not destructure it.
  if (tool && bindings.length === 1 && !tags.has(bindings[0].name) && tags.size) {
    return { bindings: [...tags.keys()].map(name => ({ name })), object: true };
  }
  return { bindings, object: false };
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

function generate(candidate, tags, docs, options, report) {
  const { fn, name, exportName, esm } = candidate;
  const registration = tags.filter(tag => tag.tagName.text === 'register_tool');
  if (registration.length > 1) throw new Error('more than one @register_tool');
  const resource = registration.length ? description(registration[0].comment) : name;
  if (!identifier.test(resource || '')) throw new Error('expected an identifier for the resource name');
  if (resource === '__proto__' || wrapperBindings.has(resource)) throw new Error('resource name conflicts with the CommonJS runtime');
  if (!exportName) throw new Error('expected an exported function');
  if (fn.asteriskToken) throw new Error('generator functions require manual migration');
  const unsupported = tags.find(tag => !ts.isJSDocParameterTag(tag) && !ts.isJSDocReturnTag(tag) &&
    !['register_tool', 'description', 'desc'].includes(tag.tagName.text));
  if (unsupported) throw new Error('unsupported JSDoc tag @' + unsupported.tagName.text);

  const paramTags = new Map();
  for (const tag of tags.filter(ts.isJSDocParameterTag)) {
    if (!identifier.test(tag.name.getText())) throw new Error('nested parameter tags require manual migration');
    if (paramTags.has(tag.name.getText())) throw new Error('duplicate @param ' + tag.name.getText());
    paramTags.set(tag.name.getText(), tag);
  }

  const { bindings, object } = parameters(fn, paramTags, registration.length > 0);
  const notes = [];
  const fallbackType = label => {
    if (!options.allowAny) throw new Error(label + ' is missing or unsupported (use --allow-any to emit any)');
    notes.push(label + ' is missing or unsupported, emitted any');
    return 'any';
  };

  const args = bindings.map(binding => {
    const tag = paramTags.get(binding.name);
    paramTags.delete(binding.name);
    const type = readType(tag?.typeExpression?.type) || fallbackType('type for ' + binding.name);
    const value = literal(binding.initializer);
    if (binding.initializer && !value) throw new Error('non-literal default for ' + binding.name);
    const optional = tag?.isBracketed || type.endsWith('?') || type.endsWith(' | undefined');
    const defaultValue = value?.source ?? (optional ? 'undefined' : undefined);
    return { name: binding.name, type, defaultValue, description: description(tag?.comment).replace(/^-\s*/, '') };
  });
  if (paramTags.size) throw new Error('@param has no matching argument: ' + [...paramTags.keys()].join(', '));
  const returns = tags.filter(ts.isJSDocReturnTag);
  if (returns.length > 1) throw new Error('more than one @returns');
  const expression = returnedExpression(fn);
  const inferred = literal(expression)?.type;
  const returnType = readReturnType(returns[0]?.typeExpression?.type) ||
    (!returns.length && inferred) || fallbackType('return type');

  const kind = registration.length ? 'tool' : options.kind;
  const signature = args.map(arg => arg.name + ': ' + arg.type +
    (arg.defaultValue === undefined ? '' : ' = ' + arg.defaultValue));
  const lines = [kind + ' ' + resource + ' = (' + signature.join(', ') + '): ' + returnType + ' ->'];
  const summary = description(tags.find(tag => ['description', 'desc'].includes(tag.tagName.text))?.comment) ||
    docs.map(doc => description(doc.comment)).find(Boolean);
  if (summary) lines.push('  @description ' + JSON.stringify(summary));
  for (const arg of args) {
    if (arg.description) lines.push('  @param ' + arg.name + ' - ' + arg.description);
  }

  const async = fn.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword);
  // A single opaque options binding has no local variables for the flattened keys.
  const opaque = object && ts.isIdentifier(fn.parameters[0].name);
  const body = !async && !opaque && expression && nativeExpression(expression, new Set(args.map(arg => arg.name)));
  if (body) {
    lines.push('  ' + body);
  } else {
    if (args.some(arg => wrapperBindings.has(arg.name))) {
      throw new Error('parameter name conflicts with the generated wrapper');
    }
    if (esm && !async && !options.requireEsm) {
      throw new Error('synchronous ESM handler needs --require-esm or a manual port');
    }
    const load = moduleImport(options.filename, options.destination, esm && async);
    let local = '__legacy';
    while ([name, resource, ...args.map(arg => arg.name)].includes(local)) local += '_';
    lines.push('  ' + local + ' = (' + load + ')[' + coffeeString(exportName) + ']');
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
  notes.forEach(report);
  return { kind, resource, source };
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
  for (const candidate of functionCandidates(file)) {
    const docs = [...new Set([...(candidate.docs || []), ...(candidate.fn.jsDoc || []),
      ...leadingBodyDocs(candidate.fn, file)])];
    const tags = docs.flatMap(doc => [...(doc.tags || [])]);
    const registered = tags.some(tag => tag.tagName.text === 'register_tool');
    const otherRegistration = tags.some(tag => /^register(?:_|$)/.test(tag.tagName.text));
    if (!registered && (!options.kind || !candidate.exportName || otherRegistration ||
        !tags.some(tag => ts.isJSDocParameterTag(tag) || ts.isJSDocReturnTag(tag)))) continue;
    try {
      const converted = generate(candidate, tags, docs, options, message => report(candidate.fn, 'review', message));
      resources.push({ ...converted, line: file.getLineAndCharacterOfPosition(candidate.fn.getStart(file)).line + 1 });
    } catch (error) {
      report(candidate.fn, 'skip', (candidate.name || '<anonymous>') + ': ' + error.message);
    }
  }
  return { resources, diagnostics };
}

function validateOutput(source, filename) {
  const { js } = compileResource(source, { filename });
  new Script(js, { filename });
}

module.exports = { migrateSource, outputPreamble, validateOutput };
