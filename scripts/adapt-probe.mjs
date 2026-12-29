// 只读锚点探针：对指定 asar 逐一计数补丁集全部 find 命中数与 marker 缺席情况，输出 chunk 映射与锚点状态。
// 用法：node scripts/adapt-probe.mjs <asar路径> <patches.json路径>
//       （asar 可传安装目录在用文件，也可传 backups/ 官方原始备份——对已打补丁的 asar 跑会全部 DRIFT 属预期）
// 适配时用于：①判断升级后影响面（哪些锚点漂移）②生成新 patches.json 后的复验（应全部 hits=expect 且 marker absent）。
import { openAsar, findEntry, readEntry, closeAsar, listEntries } from 'file:///D:/GitHub/Zcode-Expand/scripts/lib/asar.mjs';
import { readFileSync } from 'node:fs';

const [, , asarPathArg, patchesArg] = process.argv;
const patches = JSON.parse(readFileSync(patchesArg, 'utf8'));
const a = await openAsar(asarPathArg);

// chunk 候选池：按当前适配版本（4.2.3）的实际 chunk 名维护，升级后同步更新
const entries = listEntries(a).map((entry) => entry.path.replace(/^\//, ''));
const candidates = {
  main: entries.filter((path) => path.startsWith('out/main/chunk-') && path.endsWith('.js')),
  host: entries.filter((path) => path.startsWith('out/host/chunk-') && path.endsWith('.js')),
};
const fixedMap = {
  'out/main/chunk-366W2CJW.js': 'out/main/chunk-LNYW5JZB.js',
  'out/host/chunk-YNR7T4V4.js': 'out/host/chunk-CIYPRIQA.js',
  'out/renderer/assets/media-preview-BEstsuqy.js': 'out/renderer/assets/media-preview-bbWa_GP6.js',
  'out/renderer/assets/styles-7PG7NJkP.js': 'out/renderer/assets/styles-9JQFySi9.js',
  'out/host/chunk-V5Y4MGRO.js': 'out/host/chunk-WTXEHSQG.js',
};

function countAll(hay, needle) {
  let n = 0, i = hay.indexOf(needle);
  while (i !== -1 && n < 99) { n++; i = hay.indexOf(needle, i + 1); }
  return n;
}

for (const t of patches.targets) {
  let newFile = fixedMap[t.file];
  let how = 'fixed-name';
  if (!newFile) {
    const isMain = t.file.startsWith('out/main/chunk-');
    const isHost = t.file.startsWith('out/host/chunk-');
    if (isMain || isHost) {
      const pool = isMain ? candidates.main : candidates.host;
      for (const f of pool) {
        if (!findEntry(a.header, f)) continue; // findEntry 首参是 header；池内不存在于本版 asar 的 chunk 直接跳过
        const content = await readEntry(a, f);
        if (t.edits.every(ed => content.includes(ed.find))) { newFile = f; how = 'content-matched'; break; }
      }
      if (!newFile) {
        let best = null, bestN = -1;
        for (const f of pool) {
          if (!findEntry(a.header, f)) continue;
          const content = await readEntry(a, f);
          const n = t.edits.filter(ed => content.includes(ed.find)).length;
          if (n > bestN) { bestN = n; best = f; }
        }
        newFile = best; how = 'PARTIAL(' + bestN + '/' + t.edits.length + ')';
      }
    } else {
      newFile = t.file; how = 'same-path';
    }
  }
  console.log('=== ' + t.file + '  ->  ' + newFile + '  [' + how + ']');
  const content = await readEntry(a, newFile);
  t.edits.forEach((ed, idx) => {
    const n = countAll(content, ed.find);
    const ok = n === (ed.expect ?? 1);
    console.log('  #' + idx + ' hits=' + n + ' expect=' + (ed.expect ?? 1) + (ok ? ' OK' : ' **DRIFT**') +
      '  marker=' + (ed.marker ? (content.includes(ed.marker) ? 'PRESENT(bad-已应用?)' : 'absent(good)') : 'NO-MARKER') +
      '  find=' + JSON.stringify(ed.find.slice(0, 80)));
  });
}
await closeAsar(a);
console.log('PROBE-DONE');
