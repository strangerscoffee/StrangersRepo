// Reads the database migrations of one commit (src/schema.ts) without running anything, for scripts/go-live.mjs. A
// migration counts as changed when its own code, or any code it uses in another file, is different. Comments and
// layout don't count.
import { posix } from 'node:path';
import ts from 'typescript';

const SCHEMA_FILE = 'src/schema.ts';
// What an older version of the site could miss after going back to it. The word COLUMN can be left out, so after ALTER
// TABLE any DROP or RENAME counts. The others are also looked for by themselves, in case the SQL is put together from parts.
const REMOVES = /\bDROP\s+(?:TABLE|COLUMN|VIEW)\b|\bRENAME\s+(?:TO|COLUMN)\b|\bALTER\s+TABLE\b(?:(?!\bADD\b)[^;,])*?\b(?:DROP|RENAME)\b/i;

/** `read(path)` gives a file's text in that commit, or null. */
export function readMigrations(read) {
  const modules = new Map();

  function load(path) {
    if (modules.has(path)) return modules.get(path);
    const text = read(path);
    if (text === null) { modules.set(path, null); return null; }
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const module = { path, source, own: new Map(), imported: new Map(), star: [] };
    modules.set(path, module);
    const names = (name, node) => {
      if (ts.isIdentifier(name)) module.own.set(name.text, node);
      else for (const part of name.elements) if (part.name) names(part.name, node);
    };
    for (const node of source.statements) {
      if (ts.isVariableStatement(node)) for (const declared of node.declarationList.declarations) names(declared.name, declared);
      else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node)) && node.name) module.own.set(node.name.text, node);
      const from = node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) ? resolve(path, node.moduleSpecifier.text) : null;
      if (!from) continue;
      if (ts.isImportDeclaration(node) && node.importClause) {
        const { name, namedBindings } = node.importClause;
        if (name) module.imported.set(name.text, [from, 'default']);
        if (namedBindings && ts.isNamespaceImport(namedBindings)) module.imported.set(namedBindings.name.text, [from, null]);
        else for (const part of namedBindings?.elements ?? []) module.imported.set(part.name.text, [from, (part.propertyName ?? part.name).text]);
      } else if (ts.isExportDeclaration(node)) {
        if (!node.exportClause) module.star.push(from);
        else for (const part of node.exportClause.elements ?? []) module.imported.set(part.name.text, [from, (part.propertyName ?? part.name).text]);
      }
    }
    return module;
  }

  function resolve(from, specifier) {
    if (!specifier.startsWith('.')) return null; // a package: package-lock.json fixes its version
    const base = posix.join(posix.dirname(from), specifier);
    return [base, base + '.ts', base + '/index.ts', base.replace(/\.js$/, '.ts')].find(path => /\.[a-z]+$/.test(path) && read(path) !== null) ?? null;
  }

  const words = (node, source) => {
    const out = [];
    const visit = part => {
      const children = part.getChildren(source);
      if (part.kind >= ts.SyntaxKind.FirstJSDocNode && part.kind <= ts.SyntaxKind.LastJSDocNode) return;
      if (children.length) children.forEach(visit); else out.push(part.getText(source));
    };
    visit(node);
    return out.filter(Boolean).join(' ');
  };

  // Only the parts taken from a dynamic import: const { a } = await import(…), or a list of them in Promise.all.
  function destructured(call) {
    let binding = call.parent.parent?.name;
    if (ts.isArrayLiteralExpression(call.parent)) {
      const declared = ts.findAncestor(call, ts.isVariableDeclaration)?.name;
      binding = declared && ts.isArrayBindingPattern(declared) ? declared.elements[call.parent.elements.indexOf(call)]?.name : undefined;
    }
    return binding && ts.isObjectBindingPattern(binding) ? binding.elements.map(e => (e.propertyName ?? e.name).text) : null;
  }

  // The code a migration runs: itself and, one after another, everything named in it.
  function code(node, path) {
    const texts = [], seen = new Set();
    const add = (file, name) => {
      const module = load(file);
      if (!module || seen.has(file + '#' + name)) return;
      seen.add(file + '#' + name);
      if (name === null) { for (const each of [...module.own.keys()]) add(file, each); return; }
      const own = module.own.get(name);
      if (own) return take(own, file);
      const imported = module.imported.get(name);
      if (imported) return add(...imported);
      for (const from of module.star) add(from, name);
    };
    const take = (part, file) => {
      const { source } = load(file);
      texts.push(words(part, source));
      const visit = child => {
        if (ts.isTypeNode(child)) return;
        if (ts.isCallExpression(child) && child.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteralLike(child.arguments[0])) {
          const from = resolve(file, child.arguments[0].text);
          const picked = destructured(child) ?? [null];
          if (from) for (const name of picked) add(from, name);
        } else if (ts.isIdentifier(child) && !(ts.isPropertyAccessExpression(child.parent) && child.parent.name === child) && !(ts.isPropertyAssignment(child.parent) && child.parent.name === child)) add(file, child.text);
        ts.forEachChild(child, visit);
      };
      ts.forEachChild(part, visit);
    };
    take(node, path);
    return texts;
  }

  const schema = load(SCHEMA_FILE);
  const list = name => {
    let value = schema?.own.get(name)?.initializer;
    while (value && (ts.isAsExpression(value) || ts.isSatisfiesExpression(value))) value = value.expression;
    if (!value || !ts.isArrayLiteralExpression(value)) throw new Error(`Couldn't find the list ${name} in ${SCHEMA_FILE}.`);
    return value.elements;
  };
  const migrations = list('MIGRATIONS').map(node => {
    const field = name => ts.isObjectLiteralExpression(node) ? node.properties.find(p => p.name?.getText(schema.source) === name)?.initializer : undefined;
    const id = Number(field('id')?.getText(schema.source)), name = field('name')?.text;
    if (!Number.isSafeInteger(id) || !name) throw new Error(`Couldn't read every migration in ${SCHEMA_FILE}: each needs a plain id and name.`);
    const texts = code(node, SCHEMA_FILE);
    return { id, name, code: [...new Set(texts)].sort().join('\n'), removes: REMOVES.test(texts.join('\n')) };
  });
  return { tables: list('SCHEMA').map(node => words(node, schema.source)), migrations };
}

/** What is wrong with the migrations since `before`, and which are new. */
export function compareMigrations(before, after) {
  const problems = [];
  if (before.tables.join('\n') !== after.tables.join('\n')) problems.push('The starting tables (SCHEMA in src/schema.ts) changed. The live database already has them, so put the change in a new migration instead.');
  before.migrations.forEach((shipped, i) => {
    const now = after.migrations[i];
    if (!now) problems.push(`Migration ${shipped.id} (${shipped.name}) has been removed. It has already run on the live site.`);
    else if (now.id !== shipped.id || now.name !== shipped.name) problems.push(`Migration ${shipped.id} (${shipped.name}) is no longer in its place: ${now.id} (${now.name}) is there. New ones go at the end.`);
    else if (now.code !== shipped.code) problems.push(`Migration ${shipped.id} (${shipped.name}) was changed. It has already run on the live site, so the change would never reach it. Put it back and add a new one.`);
  });
  const added = after.migrations.slice(before.migrations.length);
  let last = before.migrations.at(-1)?.id ?? 0;
  for (const { id, name } of added) {
    if (id !== last + 1) problems.push(`Migration ${id} (${name}) should be number ${last + 1}.`);
    last = id;
  }
  return { problems, added };
}
