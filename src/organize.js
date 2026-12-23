import { parse } from 'acorn';
import { format } from 'prettier';
import { annotate } from './tirion-comments.js';

const syntax = { ecmaVersion: 'latest', sourceType: 'module' };
const descriptions = {
  'monitor.js': {
    read: 'Read a bounded regular report file; missing files represent unfinished work.',
    events: 'Parse completed JSONL records without consuming a partially written final line.',
    scan: 'Summarize dependency versions and distinguish incomplete scans from failures.',
    outcome: 'Map the manager’s recorded decision to a dashboard status.',
    update: 'Report promoted versions separately from eligible but unapplied changes.',
    reliability: 'Attach individual test outcomes to the reliability timeline.',
    demoReport: 'Pair the repair and verification runs from one isolated demo.',
    snapshot: 'Collect local reports without letting a damaged run hide the others.',
  },
};

/** Tirion: Recursively collects identifier names into a set and adds import.meta for meta properties and dynamic imports. */
function inspect(node, refs = new Set()) {
  if (!node || typeof node !== 'object') return refs;
  if (node.type === 'Identifier') refs.add(node.name);
  if (node.type === 'MetaProperty' || node.type === 'ImportExpression') refs.add('import.meta');
  for (const value of Object.values(node)) inspect(value, refs);
  return refs;
}

/** Tirion: Returns a predefined description or generates one from the function name, referenced helpers and simple parameter names. */
function comment(file, fn, functions) {
  const name = fn.id.name;
  const description = descriptions[file]?.[name];
  if (typeof description === 'string') return description;
  const refs = inspect(fn.body);
  const helpers = functions.filter((item) => item.name !== name && refs.has(item.name));
  const words = name.replaceAll(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ');
  const action = words[0].toUpperCase() + words.slice(1).toLowerCase();
  const calls = helpers.length ? ` using ${helpers.map((item) => item.name).join(', ')}` : '';
  const inputs = fn.params.filter((p) => p.type === 'Identifier').map((p) => p.name);
  return `${action}${calls}.${inputs.length ? ` Inputs: ${inputs.join(', ')}.` : ''}`;
}

/** Tirion: Collects named top-level function declarations, their references, documentation status and starting positions, including generated comments. */
function declarations(tree, comments, text) {
  const functions = [];
  for (const node of tree.body) {
    const fn = node.declaration ?? node;
    if (fn.type !== 'FunctionDeclaration' || !fn.id) continue;
    const prior = comments.findLast((c) => c.end <= node.start);
    const documented = prior && !text.slice(prior.end, node.start).trim();
    const generated = documented && prior.type === 'Block' && prior.value.startsWith('* Tirion: ');
    functions.push({ node, fn, name: fn.id.name, documented, refs: inspect(fn.body),
      start: generated ? prior.start : node.start });
  }
  return functions;
}

// Only move a connected group of private declarations. Treat even ambiguous
// identifiers as dependencies, and decline modules with executable bindings.
function group(tree, functions) {
  const blocked = new Set(['eval', 'import.meta']);
  for (const node of tree.body) {
    if (node.type === 'ImportDeclaration') {
      if (!node.source.value.startsWith('node:')) return [];
    } else if (
      node.type === 'VariableDeclaration' &&
      node.declarations.every((d) => d.id.type === 'Identifier')
    ) {
      for (const binding of node.declarations) blocked.add(binding.id.name);
    } else if (!functions.some((item) => item.node === node) && node.type !== 'EmptyStatement')
      return [];
  }
  const candidates = functions.filter((item) => item.fn === item.node && !item.documented);
  for (const item of functions) if (!candidates.includes(item)) blocked.add(item.name);
  const safe = candidates.filter((item) => ![...inspect(item.fn)].some((id) => blocked.has(id)));
  if (safe.length !== candidates.length || !functions.some((item) => item.fn !== item.node))
    return [];
  for (const first of safe) {
    const connected = new Set([first]);
    for (const current of connected) {
      for (const item of safe) {
        if (current.refs.has(item.name) || item.refs.has(current.name)) connected.add(item);
      }
    }
    if (connected.size > 1) return safe.filter((item) => connected.has(item));
  }
  return [];
}

/** Tirion: When extraction is enabled and no shebang is present, prepares formatted changes that move selected functions and relevant imports into a helper module and import those functions back into the original file. */
async function restructure(file, source, extract, tree, functions) {
  if (!extract || source.startsWith('#!')) return null;
  for (const item of functions) {
    if (item.start < item.node.start) item.documented = false;
  }
  const moved = group(tree, functions);
  if (!moved.length) return null;
  const target = file.slice(0, -3) + '.helpers.js';
  const names = moved.map(item => item.name);
  const imports = tree.body.filter(node => node.type === 'ImportDeclaration' &&
    node.specifiers.some(spec => moved.some(item => inspect(item.fn).has(spec.local.name))));
  const helpers = imports.map(node => source.slice(node.start, node.end));
  for (const { start, node } of moved)
    helpers.push(source.slice(start, node.start) + 'export ' + source.slice(node.start, node.end));
  let main = source;
  for (const { start, node } of moved.reverse()) main = main.slice(0, start) + main.slice(node.end);
  return {
    kind: 'structure', file, moved: names, documented: [],
    files: [
      { file: target, before: null, after: await pretty(helpers.join('\n')) },
      { file, before: source, after: await pretty(`import { ${names.join(', ')} } from './${target}';\n${main}`) },
    ],
  };
}

/** Tirion: Formats JavaScript with single quotes, a 100-character line width and automatic line endings, then validates the syntax before returning the result. */
async function pretty(text) {
  const code = await format(text, {
    parser: 'babel',
    singleQuote: true,
    printWidth: 100,
    endOfLine: 'auto',
  });
  parse(code, syntax);
  return code;
}

/** Tirion: Parses JavaScript while collecting comments, identifies function declarations and passes them to the annotation routine with the supplied callback. */
export function commentSource(source, ask) {
  const comments = [];
  const tree = parse(source, { ...syntax, onComment: comments });
  return annotate(source, declarations(tree, comments, source), ask);
}

// Keep the old preview reproducible for jobs approved before automatic comments.
export async function organize(file, source, extract = true, structural = false) {
  const comments = [];
  const tree = parse(source, { ...syntax, onComment: comments });
  const functions = declarations(tree, comments, source);
  if (structural) return restructure(file, source, extract, tree, functions);
  const moved = extract && !source.startsWith('#!') ? group(tree, functions) : [];
  const target = file.slice(0, -3) + '.helpers.js';
  const names = moved.map((item) => item.name);
  const edits = tree.body
    .filter((node) => node.type === 'EmptyStatement')
    .map((node) => ({ node, code: '' }));
  const helpers = [];
  for (const item of functions) {
    if (item.documented) continue;
    const doc = `/** ${comment(file, item.fn, functions)} */\n`;
    const code = source.slice(item.node.start, item.node.end);
    if (moved.includes(item)) helpers.push(`${doc}export ${code}`);
    edits.push({ node: item.node, code: moved.includes(item) ? '' : doc + code });
  }
  let main = source;
  for (const { node, code } of edits.sort((a, b) => b.node.start - a.node.start)) {
    main = main.slice(0, node.start) + code + main.slice(node.end);
  }
  const files = [];
  if (names.length) {
    const imports = tree.body.filter(
      (node) =>
        node.type === 'ImportDeclaration' &&
        node.specifiers.some((spec) => moved.some((item) => inspect(item.fn).has(spec.local.name))),
    );
    const prelude = imports.map((node) => source.slice(node.start, node.end)).join('\n');
    files.push({
      file: target,
      before: null,
      after: await pretty(`${prelude}\n${helpers.join('\n\n')}`),
    });
    main = `import { ${names.join(', ')} } from './${target}';\n${main}`;
  }
  files.push({ file, before: source, after: await pretty(main) });
  return {
    file,
    moved: names,
    documented: functions.filter((item) => !item.documented).map((item) => item.name),
    files,
  };
}
