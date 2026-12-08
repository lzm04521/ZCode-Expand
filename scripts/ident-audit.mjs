// 标识符粒度终审：上一版补丁集平移生成新版 patches.json 后，检查 replace/marker 中的旧版标识符残留。
// 规则：改名对旧侧标识符（OLD_IDS，按上一版→新版映射手工提炼）出现在 replace/marker 中、
//       且同编辑 find 中没有该名（find 已对照新版验证=合法）→ 残留嫌疑。
// 用法：node scripts/ident-audit.mjs（读 patches/<新版>/patches.json，需先改本文件中的版本路径与 OLD_IDS）。
// 由来：3.18.2 适配实证——半串残留的 `_r` 在注册链处 TDZ，host 启动即崩，语法门禁/探针/verify 三道全放行，
//       仅此审计能拦。压缩名轮回会误报（如 Fe），按「文件 #序号 字段::名」加白名单。
import { readFileSync } from 'node:fs';

const p = JSON.parse(readFileSync('D:/GitHub/Zcode-Expand/patches/4.2.0/patches.json', 'utf8'));

// 从 4.1.2 → 4.2.0 平移改名对提炼的旧标识符（4.1.2 侧），按风险列出。
// 4.2.0 的特点：账号组件压缩名整体轮换，旧名在新版全部还在但换了含义（Ce=error、Fe=entitlements、
// Re=购买令牌态、Le=Coding Plan 产品刷新、Ie=entitlements 刷新、Ee=zai 团队套餐 hook、ue=canDisconnect），
// 所以这一版的旧侧表必须把这些「同名换义」的名字全部列进来。
const OLD_IDS = [
  // styles：账号组件 + 卡片
  'hd','Je','Ce','Re','Fe','Le','Ee','Ie','xr','Fr','Zer','de','ue',
  // styles：项目树 / 分区 / 任务行 / 远程控制
  'sI','ZIt','QIt','vl','dLt','rLt','xc','vcn','xo','Tpt','Ca','fe','rzt','rR',
  // host settings 服务（单字母整套换名）
  'i','_','c','d','p','f','A','R','C','D',
  // host/index.js
  'or','pF','pa','_r','jt',
  // main/index.js
  'Kb','YT','ug','z3','fg',
  // 旧 chunk 名 / 旧入口哈希（防只改了一半路径）
  'EQ22FDVW','V4RAHBWM','2UP6ZT6J','LKZBOKT2','GPGA9dEi','CcuRr74i','C_aBzxsu',
];

// 白名单：旧侧名字在 4.2.0 仍是合法引用（定义级实证），按编辑+字段豁免
// styles #1 的 c = 桌面桥 Ns()（账号组件 Hrr 内 `c=Ns()`），新旧同名未改，只是不在该编辑的 find 里
// styles #1 的 Re / Le / Ie = 压缩名轮回误报，三者正是 4.2.0 的新绑定（与 4.1.2 的旧名同形但对应别的旧名）：
//   Re = 官方 refreshPurchaseTokenState（4.1.2 的 Le）：Re=(0,Q.useCallback)(async(e={})=>{let t=++de.current,n=await u.getAccountAvailability();…
//   Le = 官方 refreshCodingPlanProducts（4.1.2 的 Ie）：Le=(0,Q.useCallback)(()=>{H(e=>e+1)},[])
//   Ie = 官方 refreshCodingPlanEntitlements（4.1.2 的 Fe）：{entitlements:Fe,refresh:Ie}=HB({providerSettingsView:A,…})
//   （依据：Hrr 内官方刷新序列 refreshModelProviders:v / refreshCodingPlanEntitlements:()=>Ie(…) / refreshTeamPlanProducts:De /
//    refreshCodingPlanProducts:Le / refreshPurchaseTokenState:Re；新旧原文词元对齐确认旧声明位 ↔ 新声明位）
// renderer schema 的 D = 顶层 zod object 工厂，新旧同名未改，只是不在该编辑的 find 里：
//   function D(e,t){return new Tc({type:`object`,shape:e??{},...m(t)})}（列入 OLD_IDS 是因为 host settings 的旧侧 D→N）
const WHITELIST = new Set([
  'out/renderer/assets/styles-Cwfo78n0.js #1 replace :: c',
  'out/renderer/assets/styles-Cwfo78n0.js #1 replace :: Re',
  'out/renderer/assets/styles-Cwfo78n0.js #1 replace :: Le',
  'out/renderer/assets/styles-Cwfo78n0.js #1 replace :: Ie',
  'out/renderer/assets/media-preview-CeHInorA.js #0 replace :: D',
  'out/renderer/assets/media-preview-CeHInorA.js #0 marker :: D',
  'out/renderer/assets/media-preview-CeHInorA.js #1 replace :: D',
  'out/renderer/assets/media-preview-CeHInorA.js #1 marker :: D',
]);
// （find 中出现 = 该编辑的官方上下文里此名仍是新版合法符号）
const report = [];
for (const t of p.targets) {
  t.edits.forEach((ed, i) => {
    const findIds = new Set((ed.find.match(/[A-Za-z_$][\w$]*/g) || []));
    for (const id of OLD_IDS) {
      for (const f of ['replace', 'marker']) {
        const val = ed[f];
        if (typeof val !== 'string') continue;
        const re = new RegExp('(?<![\\w$])' + id.replace(/[$]/g, '\\$') + '(?![\\w$])');
        if (re.test(val) && !findIds.has(id)) {
          const key = `${t.file} #${i} ${f} :: ${id}`;
          if (!WHITELIST.has(key)) report.push(`${t.file} #${i} ${f} :: 残留嫌疑 '${id}'（find 中无此名）`);
        }
      }
    }
  });
}
console.log(report.length === 0 ? 'IDENT-AUDIT-CLEAN' : report.join('\n'));
