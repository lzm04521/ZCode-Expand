#!/usr/bin/env node
// 补丁后 AST 核对：用补丁引擎把编辑套到新版本原始文件上，解析后检查注入标识符的作用域。
//   ① 引用解析：每个注入标识符（zcXp*）的引用都能在祖先作用域找到声明
//      ——防「声明与使用不在同一函数」的 ReferenceError。压缩代码里同构组件多，靠文本邻近推断宿主不可靠。
//   ② 包含关系：声明所在编辑（head）起始的函数，必须包含使用处编辑（use）的注入点
//      ——防「别处有同名声明」让 ① 假通过（如项目行/任务行两个同构组件各有一份声明，使用点锚进了另一个）。
//
// 用法：
//   node --expose-internals scripts/astcheck.mjs <patches.json> <原始文件目录> [relations.json]
//     <原始文件目录>   按包内路径存放的新版本原始（未打补丁）文件，如 <目录>/out/host/index.js。
//                      逐个导出：node scripts/extract.mjs --from=<原始 asar> --file=<包内路径> --out=<目录>/<包内路径>
//     [relations.json] ② 的配对表，可选：{ "<包内路径>": [[head 编辑序号, use 编辑序号], ...] }
//                      未提供、或表中缺某文件时，该文件的 ② 不核对并明确提示
//
// 退出码：0 全部通过；1 有未解析引用、包含关系不成立，或用法/环境错误。
// 必须带 --expose-internals：解析器是 Node 内置 acorn（免安装，零依赖）。
// 由来：3.12.2 / 3.14.0 适配时注入变量跨函数，渲染即抛 ReferenceError，而语法门禁与锚点计数都放行。
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { applyEdits } from './lib/patch.mjs';

const require = createRequire(import.meta.url);
const USAGE = '用法：node --expose-internals scripts/astcheck.mjs <patches.json> <原始文件目录> [relations.json]';

const FN = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
function patternNames(node, out = []) {
  if (!node) return out;
  switch (node.type) {
    case 'Identifier': out.push(node.name); break;
    case 'ObjectPattern': for (const p of node.properties) patternNames(p.type === 'RestElement' ? p.argument : p.value, out); break;
    case 'ArrayPattern': for (const e of node.elements) patternNames(e, out); break;
    case 'AssignmentPattern': patternNames(node.left, out); break;
    case 'RestElement': patternNames(node.argument, out); break;
    default: break;
  }
  return out;
}
const inParams = (parent, node) => parent.params.some((p) => p.start <= node.start && node.end <= p.end);
// 是否为「声明位置」（而非引用）
function isDeclarationPos(parent, node) {
  if (!parent) return true;
  if (parent.type === 'VariableDeclarator') return node.start >= parent.id.start && node.end <= parent.id.end;
  if (FN.has(parent.type)) return inParams(parent, node);
  if (parent.type === 'Property') return node === parent.key && !parent.computed;
  if (parent.type === 'MemberExpression') return node === parent.property && !parent.computed;
  if (parent.type === 'CatchClause' || parent.type === 'ClassDeclaration' || parent.type === 'FunctionDeclaration') return node === parent.param || node === parent.id;
  if (parent.type === 'LabeledStatement' || parent.type === 'BreakStatement' || parent.type === 'ContinueStatement' || parent.type === 'ExportDefaultDeclaration') return true;
  if (parent.type === 'ImportSpecifier' || parent.type === 'ImportDefaultSpecifier' || parent.type === 'ImportNamespaceSpecifier') return true;
  return false;
}
// 某作用域节点直接声明的名字
function scopeDecls(node) {
  const names = new Set();
  const fromStatements = (list) => { for (const st of list ?? []) { if (!st) continue; if (st.type === 'VariableDeclaration') for (const d of st.declarations) patternNames(d.id, []).forEach((n) => names.add(n)); else if ((st.type === 'FunctionDeclaration' || st.type === 'ClassDeclaration') && st.id) names.add(st.id.name); } };
  if (node.type === 'Program') { fromStatements(node.body); for (const st of node.body) if (st.type === 'ImportDeclaration') for (const s of st.specifiers) names.add(s.local.name); }
  else if (FN.has(node.type)) node.params.forEach((p) => patternNames(p, []).forEach((n) => names.add(n)));
  else if (node.type === 'BlockStatement' || node.type === 'StaticBlock') fromStatements(node.body);
  else if (node.type === 'ForStatement') fromStatements([node.init]);
  else if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') fromStatements([node.left]);
  else if (node.type === 'CatchClause') patternNames(node.param, []).forEach((n) => names.add(n));
  else if (node.type === 'SwitchCase') fromStatements(node.consequent);
  return names;
}
// 从根到 pos 的节点路径
function pathTo(root, pos) {
  const path = [];
  const descend = (node) => {
    path.push(node);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      const v = node[key];
      if (!v || typeof v !== 'object') continue;
      for (const k of Array.isArray(v) ? v : [v]) { if (k && typeof k.type === 'string' && k.start <= pos && pos < k.end) { descend(k); return; } }
    }
  };
  descend(root);
  return path;
}
// 迭代遍历，收集 zcXp* 标识符及其父节点
function collect(ast) {
  const out = [];
  const stack = [[ast, null]];
  while (stack.length) {
    const [node, parent] = stack.pop();
    if (node.type === 'Identifier' && /^zcXp/.test(node.name)) out.push([node, parent]);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      const v = node[key];
      if (!v || typeof v !== 'object') continue;
      for (const k of Array.isArray(v) ? v : [v]) if (k && typeof k.type === 'string') stack.push([k, node]);
    }
  }
  return out;
}
const cut = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);

async function main() {
  const [, , patchesPath, newDir, relationsPath] = process.argv;
  if (!patchesPath || !newDir) throw new Error(USAGE);

  let acorn;
  try {
    acorn = require('internal/deps/acorn/acorn/dist/acorn');
  } catch (err) {
    throw new Error(`无法加载 Node 内置 acorn，请带 --expose-internals 运行（${err?.message ?? err}）\n${USAGE}`);
  }

  const patches = JSON.parse(readFileSync(patchesPath, 'utf8'));

  // ② 的配对表：{ "<包内路径>": [[head 编辑序号, use 编辑序号], ...] }
  let RELATIONS = {};
  if (relationsPath) {
    const parsed = JSON.parse(readFileSync(relationsPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`relations.json 顶层必须是对象：{ "<包内路径>": [[head, use], ...] }\n实际文件：${relationsPath}`);
    }
    RELATIONS = parsed;
  }

  let total = 0;
  for (const t of patches.targets) {
    if (!/\.(js|mjs|cjs)$/.test(t.file)) continue;
    let text;
    let report;
    let ast;
    try {
      const original = readFileSync(`${newDir}/${t.file}`, 'utf8');
      ({ text, report } = applyEdits(original, t.edits, t.file));
      ast = acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'module' });
    } catch (err) {
      // 文件读不到 / 编辑未全部命中 / 补丁后语法错误：记为失败，继续核对其它文件
      console.log(`\n## ${t.file}  ✗ 无法核对：${err?.message ?? err}`);
      total++;
      continue;
    }
    const applied = report.filter((r) => r.status === 'applied').length;
    const ids = collect(ast);
    const resolved = new Map();
    const unresolved = [];
    for (const [node, parent] of ids) {
      if (isDeclarationPos(parent, node)) continue;
      const path = pathTo(ast, node.start);
      // path 末尾即该标识符节点；自内向外找声明
      let hit = -1;
      for (let i = path.length - 2; i >= 0 && hit < 0; i--) if (scopeDecls(path[i]).has(node.name)) hit = path.length - 2 - i;
      if (hit >= 0) resolved.set(node.name, (resolved.get(node.name) ?? 0) + 1); else unresolved.push(`@${node.start} ${node.name}  …${cut(text.slice(Math.max(0, node.start - 50), node.start + 40), 90)}…`);
    }
    console.log(`\n## ${t.file}  应用 ${applied}/${t.edits.length}  zcXp* 词元 ${ids.length}（引用 ${[...resolved.values()].reduce((a, b) => a + b, 0)}）`);
    if (resolved.size) console.log(`   已解析: ${[...resolved].map(([n, c]) => `${n}×${c}`).join(' ')}`);
    console.log(unresolved.length ? `   ⚠ 未解析 ${unresolved.length} 处:\n   ${unresolved.join('\n   ')}` : '   未解析引用: 0');
    total += unresolved.length;

    const relations = RELATIONS[t.file];
    if (!relations) {
      console.log('   包含关系: 未提供 relations，未核对');
      continue;
    }
    if (!Array.isArray(relations)) throw new Error(`relations 中 ${t.file} 的值必须是二维数组：[[head, use], ...]`);
    // 包含关系：head 编辑处开始的函数 ⊇ use 编辑的注入处
    for (const [h, u] of relations) {
      const head = t.edits[h];
      const use = t.edits[u];
      if (!head || !use || typeof head.replace !== 'string' || typeof use.marker !== 'string') {
        throw new Error(`relations 引用了不存在的编辑序号：${t.file} [${h}, ${u}]（该文件共 ${t.edits.length} 条编辑）`);
      }
      const headPos = text.indexOf(head.replace.slice(0, 50));
      const usePos = text.indexOf(use.marker);
      // head 编辑所在的最内层函数（编辑以 function 开头时即该函数本身），必须出现在 use 处的祖先函数链上
      const headFns = pathTo(ast, headPos).filter((n) => FN.has(n.type));
      const innerHead = headFns[headFns.length - 1];
      const fns = pathTo(ast, usePos).filter((n) => FN.has(n.type));
      const contains = headPos >= 0 && usePos >= 0 && !!innerHead && fns.some((f) => f.start === innerHead.start);
      console.log(`   包含 #${h} ⊇ #${u}: ${contains ? '是' : '否 ⚠'}（head@${headPos} use@${usePos}，head 函数起 @${innerHead?.start}）`);
      if (!contains) total++;
    }
  }
  console.log(`\nAST-CHECK ${total === 0 ? 'PASS' : 'FAIL(' + total + ')'}`);
  if (total > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`\n失败：${err.message}`);
  process.exitCode = 1;
});
