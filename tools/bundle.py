#!/usr/bin/env python3
"""Bundle the app's ES modules into one classic script.

Tizen 6.0 (2021 TVs, Chromium 76) refuses to load <script type="module"> from an
installed widget's file:// origin, so the app never boots there. This turns
build/app/js/*.js into build/app/js/bundle.js and points index.html at it.

Supports exactly the module forms the app uses (one statement per line):
  import { a, b as c } from './x.js';   import * as ns from './x.js';
  import x from './x.js';               import('./x.js')
  export function|async function|class|const NAME ...
  export { a, b as c };                 export default NAME;

  python3 tools/bundle.py build/app
"""
import json, os, re, sys

APP = sys.argv[1]
JS = os.path.join(APP, 'js')
ENTRY = 'js/main.js'

IMPORT_RE = re.compile(r"^import\s+(.+?)\s+from\s+'([^']+)';\s*$")
EXPORT_DECL_RE = re.compile(r'^export\s+(async\s+function\*?|function\*?|class|const)\s+([A-Za-z_$][\w$]*)')
EXPORT_LIST_RE = re.compile(r'^export\s*\{([^}]*)\};?\s*$')
EXPORT_DEFAULT_RE = re.compile(r'^export\s+default\s+([A-Za-z_$][\w$]*);?\s*$')
DYN_IMPORT_RE = re.compile(r"\bimport\('([^']+)'\)")


def resolve(frm, spec):
    if not spec.startswith('.'):
        sys.exit(f'bundle: bare import {spec!r} in {frm} is not supported')
    return os.path.normpath(os.path.join(os.path.dirname(frm), spec))


def split_names(s):
    """'a, b as c' -> [('a', 'a'), ('b', 'c')]"""
    out = []
    for part in s.split(','):
        part = part.strip()
        if not part:
            continue
        m = re.match(r'^([\w$]+)(?:\s+as\s+([\w$]+))?$', part)
        if not m:
            sys.exit(f'bundle: cannot parse import/export list {s!r}')
        out.append((m.group(1), m.group(2) or m.group(1)))
    return out


modules = {}  # path -> (wrapped source, static deps)
funcs = {}  # path -> exported names that are function declarations (hoisted)
edges = {}  # (from, to) -> imported names, or None for a namespace import


def load(path):
    if path in modules:
        return
    full = os.path.join(APP, path)
    if not os.path.isfile(full):
        sys.exit(f'bundle: missing module {path}')
    src = open(full, encoding='utf-8').read()
    deps, out, exports = [], [], []  # exports: (exported name, local name)
    for line in src.split('\n'):
        m = IMPORT_RE.match(line)
        if m:
            what, dep = m.group(1).strip(), resolve(path, m.group(2))
            deps.append(dep)
            names = None if what.startswith('*') else (['default'] if re.match(r'^[\w$]+$', what) else [a for a, _ in split_names(what.strip('{} '))])
            edges.setdefault((path, dep), [])
            if edges[(path, dep)] is not None:
                edges[(path, dep)] = None if names is None else edges[(path, dep)] + names
            req = f'__req({json.dumps(dep)})'
            if what.startswith('{'):
                pairs = split_names(what.strip('{} '))
                out.append('const { ' + ', '.join(n if n == a else f'{n}: {a}' for n, a in pairs) + ' } = ' + req + ';')
            elif what.startswith('*'):
                out.append(f'const {what.split()[-1]} = {req};')
            elif re.match(r'^[\w$]+$', what):
                out.append(f'const {what} = {req}.default;')
            else:
                sys.exit(f'bundle: cannot parse import in {path}: {line}')
            continue
        if re.match(r'^\s*import\s', line):
            sys.exit(f'bundle: unsupported import in {path}: {line}')
        m = EXPORT_DECL_RE.match(line)
        if m:
            exports.append((m.group(2), m.group(2)))
            if 'function' in m.group(1):
                funcs.setdefault(path, set()).add(m.group(2))
            out.append(line[len('export'):].lstrip())
            continue
        m = EXPORT_LIST_RE.match(line)
        if m:
            exports += split_names(m.group(1))
            out.append('')
            continue
        m = EXPORT_DEFAULT_RE.match(line)
        if m:
            exports.append(('default', m.group(1)))
            out.append('')
            continue
        if re.match(r'^\s*export\b', line):
            sys.exit(f'bundle: unsupported export in {path}: {line}')
        out.append(line)

    body = '\n'.join(out)

    def dyn(m):
        dep = resolve(path, m.group(1))
        if os.path.isfile(os.path.join(APP, dep)):
            dyn_deps.append(dep)
            return f'Promise.resolve().then(() => __req({json.dumps(dep)}))'
        # e.g. js/dev/ is stripped from release builds; the call is dead code there.
        return f'Promise.reject(new Error({json.dumps("not bundled: " + dep)}))'

    dyn_deps = []
    body = DYN_IMPORT_RE.sub(dyn, body)
    # Getters give importers live bindings, as real modules do.
    getters = ''.join(f'  Object.defineProperty(__e, {json.dumps(e)}, {{ enumerable: true, get: () => {l} }});\n'
                      for e, l in exports)
    modules[path] = (f'__defs[{json.dumps(path)}] = function (__e) {{\n{getters}{body}\n}};\n', deps)
    for d in deps + dyn_deps:
        load(d)


load(ENTRY)

# Destructured imports are snapshots taken when the importer runs. Inside an import
# cycle the target may not have finished running yet, which is only safe when every
# name taken from it is a function declaration (hoisted, so already defined).
# Exported local functions are hoisted too: `export { a }` / `export default a`
# of a function is fine, so track those by scanning for `function a(`.
for path in modules:
    src = open(os.path.join(APP, path), encoding='utf-8').read()
    for name in re.findall(r'^(?:export\s+default\s+|export\s*\{[^}]*\b)([\w$]+)', src, re.M):
        if re.search(r'^\s*(?:async\s+)?function\*?\s+' + re.escape(name) + r'\b', src, re.M):
            funcs.setdefault(path, set()).update([name, 'default'] if re.search(r'^export\s+default\s+' + re.escape(name), src, re.M) else [name])
state = {}


def visit(p, stack):
    if state.get(p) == 'done':
        return
    if state.get(p) == 'active':
        frm = stack[-1]
        names = edges.get((frm, p), [])
        unsafe = [n for n in names if n not in funcs.get(p, set())] if names is not None else []
        if unsafe:
            sys.exit('bundle: import cycle ' + ' -> '.join(stack[stack.index(p):] + [p]) +
                     f' takes non-function {unsafe} from {p}, which may not be initialized yet')
        return
    state[p] = 'active'
    for d in modules[p][1]:
        visit(d, stack + [p])
    state[p] = 'done'


for p in modules:
    visit(p, [])

parts = ['(function () {\n"use strict";\nconst __defs = {}, __cache = {};\n'
         'function __req(p) {\n  if (!__cache[p]) { const e = __cache[p] = {}; __defs[p](e); }\n  return __cache[p];\n}\n']
parts += [modules[p][0] for p in sorted(modules)]
parts.append(f'__req({json.dumps(ENTRY)});\n}})();\n')
open(os.path.join(JS, 'bundle.js'), 'w', encoding='utf-8').write(''.join(parts))

# Drop the module files and point index.html at the bundle.
for root, _, files in os.walk(JS, topdown=False):
    for f in files:
        if f != 'bundle.js' or root != JS:
            os.remove(os.path.join(root, f))
    if root != JS and not os.listdir(root):
        os.rmdir(root)
idx = os.path.join(APP, 'index.html')
html = open(idx, encoding='utf-8').read()
new = html.replace('<script type="module" src="js/main.js"></script>', '<script defer src="js/bundle.js"></script>')
if new == html:
    sys.exit('bundle: module <script> tag not found in index.html')
open(idx, 'w', encoding='utf-8').write(new)
print(f'bundled {len(modules)} modules → js/bundle.js')
