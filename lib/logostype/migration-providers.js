'use strict';

const { compileResource } = require('./index');

const identifier = /^[A-Za-z_$][\w$]*$/;
const legacy = new Map([
  ['tool', {}],
  ['router', { identity: 'path' }],
  ['hook', { identity: 'event' }],
  ['command', { identity: 'command' }],
  ['predicate', {}],
  ['middleware', {}],
  ['module', { kind: 'legacyModule', identity: 'installName' }],
  ['response', { identity: 'responseName' }],
  ['context', { identity: 'contextName' }],
]);
const optionalName = new Set(['tool', 'command', 'predicate']);
const booleans = new Set(['public', 'streaming', 'stream', 'requireCredential', 'auth', 'swappable']);
const generated = new Set(['params', 'returns', 'description']);
const reservedKinds = new Set(['module', 'type', 'extensionHook']);

function discoverProviders(sources) {
  const providers = new Map();
  for (const { source, filename } of sources) {
    if (!/^(?:module|type)\s+[A-Za-z_$][\w$]*\s*=/m.test(source)) continue;
    const compiled = compileResource(source, { filename });
    for (const declaration of compiled.declarations) {
      if (declaration.kind !== 'module') continue;
      const tags = new Map();
      for (const line of compiled.docs[declaration.name].split('\n')) {
        const match = /^@tag\s+\{(.+)\}\s+(\[?)([A-Za-z_]\w*)\]?$/.exec(line);
        if (match) tags.set(match[3], { type: match[1], optional: match[2] === '[' });
      }
      const name = declaration.name;
      if (providers.has(name)) throw new Error('duplicate provider ' + name + ' in ' + filename);
      providers.set(name, tags);
    }
  }
  return providers;
}

function registerKind(tag) {
  return /^register_([A-Za-z_$][\w$]*)$/.exec(tag.tagName.text)?.[1];
}

function getRegistration(tag, name, commentText, options) {
  const originalKind = registerKind(tag);
  const convention = legacy.get(originalKind);
  const kind = convention?.kind || originalKind;
  if (reservedKinds.has(kind)) throw new Error('reserved provider kind ' + kind);
  const contract = options.providers?.get(kind);
  if (!contract && !convention) throw new Error('provider ' + kind + ' was not found (use --providers to supply it)');
  const rawName = commentText || (optionalName.has(originalKind) ? name : '');
  if (!rawName || /\s/.test(rawName)) throw new Error('expected a single name after @' + tag.tagName.text);
  let resource = originalKind === 'hook' && identifier.test(name || '') ? name : rawName;
  if (!identifier.test(resource) && convention?.identity) {
    resource = identifier.test(name || '') ? name : '_' + rawName.replace(/[^A-Za-z0-9_$]/g, '_');
  }
  const metadata = new Map();
  if (convention?.identity) metadata.set(convention.identity, [rawName]);
  if (originalKind === 'router') metadata.set('method', ['GET']);
  return { originalKind, kind, resource, contract, metadata, rawName, conventional: !!convention };
}

function normalize(type, value, name) {
  if (type === 'boolean' || (!type && booleans.has(name))) {
    if (value === '' || value === 'true') return 'true';
    if (value === 'false') return 'false';
    throw new Error('@' + name + ' expects true or false');
  }
  if (['number', 'Int', 'Float'].includes(type) || (!type && name === 'priority')) {
    if (!value || !Number.isFinite(Number(value))) throw new Error('@' + name + ' expects a number');
    return JSON.stringify(Number(value));
  }
  if ((type === 'object' || type === 'array' || type === 'Json') && value) {
    try { return JSON.stringify(JSON.parse(value)); }
    catch { throw new Error('@' + name + ' expects a JSON value'); }
  }
  return value ? JSON.stringify(value) : 'true';
}

function metadataLines(registration, additional, summary) {
  const { contract, metadata } = registration;
  for (const [tag, raw] of additional) {
    let name = tag;
    let values = raw;
    if (registration.originalKind === 'router') {
      if (tag === 'auth' || tag === 'requireCredential') {
        name = 'requireCredential';
        if (metadata.has(name)) continue;
        values = ['true'];
      } else if (tag === 'streaming' || tag === 'stream') {
        values = ['true'];
      } else if (tag === 'public') {
        values = [raw[0].split(/\s+/)[0]];
      }
    }
    if (generated.has(name) || ['tag', 'register', 'provider'].includes(name)) throw new Error('reserved metadata @' + name);
    if (metadata.has(name) && name !== 'method') throw new Error('duplicate metadata @' + name);
    metadata.set(name, name === 'method' ? values.map(value => value.split(/\s+/)[0].toUpperCase()) : values);
  }
  if (contract) {
    for (const [name, { optional }] of contract) {
      const present = name === 'description' ? !!summary : generated.has(name) || metadata.has(name);
      if (!optional && !present) throw new Error('provider ' + registration.kind + ' requires @' + name);
    }
    for (const name of metadata.keys()) {
      if (!contract.has(name)) throw new Error('provider ' + registration.kind + ' does not declare @' + name);
    }
  }
  const lines = [];
  for (const [name, values] of metadata) {
    const type = contract?.get(name)?.type;
    if (type?.endsWith('[]')) {
      lines.push('  @' + name + ' [' + values.map(value => normalize(type.slice(0, -2), value, name)).join(', ') + ']');
    } else {
      if (type && values.length > 1) throw new Error('provider ' + registration.kind + ' expects one @' + name);
      for (const value of values) lines.push('  @' + name + ' ' + normalize(type, value, name));
    }
  }
  return lines;
}

module.exports = { discoverProviders, registerKind, getRegistration, metadataLines };
