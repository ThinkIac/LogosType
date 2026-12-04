'use strict';

const ts = require('typescript');

const object = fields => ({ fields });
const array = item => ({ item });
const nullable = value => ({ value });

function propertyName(node) {
  if (!node || !ts.isIdentifier(node) || !/^[A-Za-z_]\w*$/.test(node.text)) return;
  return node.text;
}

function fromType(node) {
  if (!node) return;
  if (ts.isTypeLiteralNode(node)) {
    const fields = new Map();
    for (const member of node.members) {
      const name = propertyName(member.name);
      if (!name || !ts.isPropertySignature(member) || fields.has(name)) return;
      const field = fromType(member.type);
      if (!field) return;
      fields.set(name, member.questionToken ? nullable(field) : field);
    }
    if (fields.size) return object(fields);
    return;
  }
  if (ts.isArrayTypeNode(node)) {
    const item = fromType(node.elementType);
    return item && array(item);
  }
  if (ts.isParenthesizedTypeNode(node)) return fromType(node.type);
  if (ts.isJSDocNullableType(node) || ts.isJSDocOptionalType(node)) {
    const value = fromType(node.type);
    return value && nullable(value);
  }
  if (ts.isUnionTypeNode(node)) {
    const values = node.types.filter(type => !['null', 'undefined'].includes(type.getText()));
    if (values.length === 1 && node.types.length > 1) {
      const value = fromType(values[0]);
      return value && nullable(value);
    }
    return;
  }
  return new Map([['string', 'String'], ['number', 'Float'], ['boolean', 'Boolean'], ['bigint', 'BigInt'],
    ['String', 'String'], ['Number', 'Float'], ['Boolean', 'Boolean']]).get(node.getText());
}

function parseBody(text) {
  const file = ts.createSourceFile('body.ts', 'type Body = ' + text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const [statement] = file.statements;
  if (file.parseDiagnostics.length || file.statements.length !== 1 || !ts.isTypeAliasDeclaration(statement)) return;
  const shape = fromType(statement.type);
  if (shape?.fields) return shape;
}

function fromValue(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return 'Boolean';
  if (typeof value === 'string') return 'String';
  if (typeof value === 'number' && Number.isFinite(value)) return Number.isSafeInteger(value) ? 'Int' : 'Float';
  if (Array.isArray(value)) {
    if (!value.length) return array('Json');
    const item = value.map(fromValue).reduce(merge);
    return item ? array(item) : undefined;
  }
  if (value && typeof value === 'object') {
    const fields = new Map();
    for (const [key, entry] of Object.entries(value)) {
      const field = /^[A-Za-z_]\w*$/.test(key) && fromValue(entry);
      if (!field) return;
      fields.set(key, field);
    }
    return fields.size ? object(fields) : undefined;
  }
}

function merge(left, right) {
  if (!left || !right) return;
  if (left === right) return left;
  if ((left === 'Int' && right === 'Float') || (left === 'Float' && right === 'Int')) return 'Float';
  if (left === 'null') return right.value ? right : nullable(right);
  if (right === 'null') return left.value ? left : nullable(left);
  if (left.value || right.value) {
    const value = merge(left.value || left, right.value || right);
    return value && nullable(value);
  }
  if (left.item && right.item) {
    const item = merge(left.item, right.item);
    return item && array(item);
  }
  if (!left.fields || !right.fields) return;
  const fields = new Map();
  for (const name of new Set([...left.fields.keys(), ...right.fields.keys()])) {
    const first = left.fields.get(name);
    const second = right.fields.get(name);
    const field = first && second ? merge(first, second) : nullable(first || second);
    if (!field) return;
    fields.set(name, field);
  }
  return object(fields);
}

function renderShape(name, shape) {
  const definitions = [];
  function render(value, label, field = false) {
    if (value?.value) {
      const inner = render(value.value, label, field);
      return inner && (inner.endsWith('?') ? inner : inner + '?');
    }
    if (value?.item) {
      const item = render(value.item, label, field);
      return item && !item.endsWith('?') && !item.endsWith('[]') ? item + '[]' : undefined;
    }
    if (value?.fields) {
      const lines = [];
      for (const [key, entry] of value.fields) {
        const fieldType = render(entry, label + '_' + key, true);
        if (!fieldType) return;
        lines.push('  ' + key + ' ' + fieldType);
      }
      definitions.push('type ' + label + ' {\n' + lines.join('\n') + '\n}\n');
      return label;
    }
    if (field) return value === 'null' ? undefined : value;
    const scalars = { String: 'string', Boolean: 'boolean', Int: 'number', Float: 'number', BigInt: 'bigint', Json: 'unknown', null: 'null' };
    return scalars[value];
  }
  const type = render(shape, name);
  return type ? { type, definitions } : undefined;
}

// Evaluate only a finite, side-effect-free subset over JSON data. No module
// has to be loaded, and property reads never traverse prototypes.
function sample(fn, args) {
  const bindings = new Map();
  if (!Array.isArray(args) || args.length > fn.parameters.length) throw new Error('examples must supply positional arguments');
  const binary = new Map([
    ['===', (a, b) => a === b], ['!==', (a, b) => a !== b],
    ['+', (a, b) => a + b], ['-', (a, b) => a - b], ['*', (a, b) => a * b], ['/', (a, b) => a / b],
    ['<', (a, b) => a < b], ['<=', (a, b) => a <= b], ['>', (a, b) => a > b], ['>=', (a, b) => a >= b],
  ]);
  const unsupported = () => { throw new Error('handler uses syntax outside the isolated example evaluator'); };
  function expression(node) {
    if (ts.isParenthesizedExpression(node)) return expression(node.expression);
    if (ts.isIdentifier(node) && bindings.has(node.text)) return bindings.get(node.text);
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (node.kind === ts.SyntaxKind.NullKeyword) return null;
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(expression);
    if (ts.isObjectLiteralExpression(node)) {
      return Object.fromEntries(node.properties.map(property => {
        const name = propertyName(property.name);
        if (!name || name === '__proto__') return unsupported();
        if (ts.isPropertyAssignment(property)) return [name, expression(property.initializer)];
        if (ts.isShorthandPropertyAssignment(property) && bindings.has(name)) return [name, bindings.get(name)];
        return unsupported();
      }));
    }
    if (ts.isPropertyAccessExpression(node) && !node.questionDotToken) {
      const value = expression(node.expression);
      if (value == null) return unsupported();
      return Object.getOwnPropertyDescriptor(value, node.name.text)?.value;
    }
    if (ts.isConditionalExpression(node)) return expression(node.condition) ? expression(node.whenTrue) : expression(node.whenFalse);
    if (ts.isPrefixUnaryExpression(node)) {
      if (node.operator === ts.SyntaxKind.ExclamationToken) return !expression(node.operand);
      if (node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) return -expression(node.operand);
    }
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.getText();
      const left = expression(node.left);
      if (op === '&&') return left && expression(node.right);
      if (op === '||') return left || expression(node.right);
      if (op === '??') return left ?? expression(node.right);
      if (binary.has(op)) {
        const right = expression(node.right);
        if ((left && typeof left === 'object') || (right && typeof right === 'object')) return unsupported();
        return binary.get(op)(left, right);
      }
    }
    return unsupported();
  }
  function statement(node) {
    if (ts.isReturnStatement(node)) return { result: node.expression && expression(node.expression) };
    if (ts.isIfStatement(node)) {
      const branch = expression(node.expression) ? node.thenStatement : node.elseStatement;
      return branch && statement(branch);
    }
    if (ts.isBlock(node)) {
      for (const item of node.statements) {
        const returned = statement(item);
        if (returned) return returned;
      }
      return;
    }
    return unsupported();
  }
  fn.parameters.forEach((parameter, index) => {
    if (!ts.isIdentifier(parameter.name) || parameter.dotDotDotToken) return unsupported();
    const value = args[index] === undefined && parameter.initializer ? expression(parameter.initializer) : args[index];
    bindings.set(parameter.name.text, value);
  });
  return ts.isBlock(fn.body) ? statement(fn.body)?.result : expression(fn.body);
}

function fromLiteral(node) {
  if (!node) return;
  try {
    // The same evaluator can inspect constant return expressions without input.
    return fromValue(sample({ parameters: [], body: node }, []));
  } catch { return undefined; }
}

module.exports = { fromType, parseBody, fromValue, fromLiteral, merge, renderShape, sample };
