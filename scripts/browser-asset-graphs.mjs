import { createHash } from 'node:crypto';
import ts from 'typescript';

const origin = 'https://browser-assets.invalid';
const retailAsset = /^consumer-preview\/assets\/[a-z0-9][a-z0-9_.-]{0,110}\.(?:css|js|svg|webp|woff2|txt)$/i;
const retailCode = /\.(?:css|js)$/i;
const address = (id, path) => '/_releases/' + id + '/' + path;
const referenceCache = new Map();

export const isRetailBrowserCode = path => retailAsset.test(path) && retailCode.test(path);

function jsReferences(path, body) {
  const file = ts.createSourceFile(path, body, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const references = [];
  function literal(node, implicitRelative = false) {
    if (!node || !(ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) return;
    references.push({ start: node.getStart(file), end: node.end, url: node.text, implicitRelative, javascript: true });
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) literal(node.moduleSpecifier);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) literal(node.arguments[0]);
    else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL') {
      const base = node.arguments?.[1];
      if (base && ts.isPropertyAccessExpression(base) && ts.isMetaProperty(base.expression) && base.name.text === 'url') {
        literal(node.arguments[0], true);
      } else if (path === 'admin/royal-mail-labels.js' && base && ts.isIdentifier(base) && base.text === 'source') {
        // The PDF library and worker resolve relative to the currently executing classic script.
        literal(node.arguments[0], true);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return references;
}

function cssReferences(body) {
  const tokens = /\/\*[\s\S]*?\*\/|@import\s+(?:\/\*[\s\S]*?\*\/\s*)*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)')|\burl\(\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|([^\s)"']+))\s*\)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/gdi;
  const references = [];
  for (const match of body.matchAll(tokens)) {
    const index = match.findIndex((value, i) => i > 0 && value !== undefined);
    if (index === -1) continue;
    const [start, end] = match.indices[index];
    const url = match[index].replace(/\\([a-f0-9]{1,6})(?:\r\n|\s)?|\\(\r\n|[\s\S])/gi, (_, hex, char) => {
      if (!hex) return /[\r\n\f]/.test(char) ? '' : char;
      const code = parseInt(hex, 16);
      return code && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd';
    });
    references.push({ start, end, url, implicitRelative: true });
  }
  return references;
}

function sourceReferences(path, body) {
  const key = createHash('sha256').update(path + '\0' + body).digest('hex');
  if (referenceCache.has(key)) return referenceCache.get(key);
  const references = path.endsWith('.js') ? jsReferences(path, body) : cssReferences(body);
  const resolved = [];
  for (const ref of references) {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|$)/i.test(ref.url)) continue;
    if (!ref.implicitRelative && !/^(?:\/|\.\.?\/)/.test(ref.url)) continue;
    const url = new URL(ref.url, new URL('/' + path, origin));
    if (url.origin !== origin) continue;
    const rawPath = url.pathname.slice(1);
    if (/%(?![a-f0-9]{2})/i.test(rawPath)) continue;
    let target;
    try { target = decodeURIComponent(rawPath); } catch { continue; }
    const suffixOffset = ref.url.search(/[?#]/);
    const suffix = suffixOffset < 0 ? '' : ref.url.slice(suffixOffset);
    resolved.push({ ...ref, target, suffix, rooted: ref.url.startsWith('/') });
  }
  referenceCache.set(key, resolved);
  return resolved;
}

function application(path) {
  const directory = path.split('/')[0];
  if (directory === 'consumer-preview') return 'retail';
  if (directory === 'diary' || directory === 'orders') return 'staff';
  if (['admin', 'rota', 'shop', 'wholesale'].includes(directory)) return directory;
  return path;
}

// Collapse application cycles before generating cross-graph addresses. A module always has one serving URL
// regardless of which application imports it, and an importer changes only when its dependencies change.
function stronglyConnected(groups) {
  const complete = new Set(), pending = new Set(), components = new Map();
  const stack = [];
  function visit(group) {
    const index = stack.length;
    stack.push(group);
    pending.add(group);
    let first = index;
    for (const dependency of group.dependencies) {
      if (complete.has(dependency)) continue;
      first = Math.min(first, pending.has(dependency) ? stack.indexOf(dependency) : visit(dependency));
    }
    if (first === index) {
      const members = stack.splice(index);
      for (const member of members) {
        pending.delete(member);
        complete.add(member);
        components.set(member, members);
      }
    }
    return first;
  }
  for (const group of groups) if (!complete.has(group)) visit(group);
  return components;
}

export async function browserAssetGraphs(assets, byContent, readResource, emit, includePath) {
  const references = new Map([...assets].map(([path, body]) => [path, sourceReferences(path, body)]));
  const resources = new Set();
  for (const [path, refs] of references) {
    if (!retailAsset.test(path)) continue;
    for (const { target } of refs) {
      if (retailAsset.test(target) && !retailCode.test(target)) resources.add(target);
    }
  }
  const graphAssets = new Map(assets);
  await Promise.all([...resources].map(async path => {
    const body = await readResource(path);
    if (body !== null) graphAssets.set(path, body);
  }));

  const groups = new Map(), owners = new Map(), ids = new Map();
  for (const path of graphAssets.keys()) {
    const independentId = byContent['/' + path];
    if (independentId && !references.get(path)?.some(ref => graphAssets.has(ref.target))) {
      ids.set(path, independentId);
      continue;
    }
    const name = application(path);
    if (!groups.has(name)) groups.set(name, { paths: [], dependencies: new Set() });
    const group = groups.get(name);
    group.paths.push(path);
    owners.set(path, group);
  }
  for (const [path, owner] of owners) {
    for (const ref of references.get(path) || []) {
      const dependency = owners.get(ref.target);
      if (dependency && dependency !== owner) owner.dependencies.add(dependency);
    }
  }
  const components = stronglyConnected(groups.values());
  const byGraph = {};
  const written = new Set();
  async function writeGroup(component) {
    if (written.has(component)) return;
    for (const owner of component) {
      for (const dependency of owner.dependencies) {
        const target = components.get(dependency);
        if (target !== component) await writeGroup(target);
      }
    }
    const files = component.flatMap(owner => owner.paths).sort();
    function output(path, ownId) {
      let body = graphAssets.get(path);
      for (const ref of [...(references.get(path) || [])].reverse()) {
        const targetOwner = owners.get(ref.target);
        const sameGraph = targetOwner && components.get(targetOwner) === component;
        const dependencyId = sameGraph ? ownId : ids.get(ref.target);
        if (!dependencyId || (sameGraph && !ref.rooted)) continue;
        const url = address(dependencyId, ref.target) + ref.suffix;
        const replacement = ref.javascript ? JSON.stringify(url) : url;
        body = body.slice(0, ref.start) + replacement + body.slice(ref.end);
      }
      return body;
    }
    // Hash final output with a fixed token where it embeds its own ID, to break the hash recursion.
    const hash = createHash('sha256').update('strangers-browser-graph-v1\0');
    for (const path of files) {
      const bytes = output(path, '__self__');
      hash.update(path + '\0' + Buffer.byteLength(bytes) + '\0').update(bytes);
    }
    const id = hash.digest('hex').slice(0, 20);
    for (const path of files) {
      ids.set(path, id);
      byGraph['/' + path] = id;
    }
    await emit(id, files.map(path => [path, output(path, id)]));
    written.add(component);
  }
  for (const component of new Set(components.values())) {
    if (!includePath || component.some(group => group.paths.some(includePath))) await writeGroup(component);
  }
  const applications = Object.fromEntries([...groups].filter(([name]) => !name.includes('.')).map(([name, group]) => [name, ids.get(group.paths[0])]));
  return { byGraph, applications };
}
