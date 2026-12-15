// 标识符粒度终审：上一版补丁集平移生成新版 patches.json 后，检查 replace/marker 中的旧版标识符残留。
// 规则：改名对旧侧标识符（OLD_IDS，按上一版→新版映射手工提炼）出现在 replace/marker 中、
//       且同编辑 find 中没有该名（find 已对照新版验证=合法）→ 残留嫌疑。
// 用法：node scripts/ident-audit.mjs（读 patches/<新版>/patches.json，需先改本文件中的版本路径与 OLD_IDS）。
// 由来：3.18.2 适配实证——半串残留的 `_r` 在注册链处 TDZ，host 启动即崩，语法门禁/探针/verify 三道全放行，
//       仅此审计能拦。压缩名轮回会误报（如 Fe），按「文件 #序号 字段::名」加白名单。
import { readFileSync } from 'node:fs';

const p = JSON.parse(readFileSync('D:/GitHub/Zcode-Expand/patches/4.2.1/patches.json', 'utf8'));

// 从 4.2.0 → 4.2.1 平移改名对提炼的旧标识符（4.2.0 侧），按风险列出。
// 4.2.1 的特点：账号组件压缩名多数轮回成 4.1.2 时期的形态（update 又叫 Ce、refreshAll 又叫 Re），
// 卡片组件内 oauthProviderId 与 canDisconnect 局部名互换（4.2.0：W=oauthProviderId、ue=canDisconnect；
// 4.2.1：ue=oauthProviderId、W=canDisconnect），旧名在新版仍在但换了含义，所以旧侧表必须全部列进来。
const OLD_IDS = [
  // styles：账号组件 + 卡片
  'vd','we','ze','Ie','Re','De','Le','vi','Oi','ue','W',
  // styles：项目树 / 分区 / 任务行 / 远程控制
  'mtr','OF','HLt','ULt','bl','nRt','JLt','Cc','U','fun','So','rmt','Pa','Jzt','wL',
  // host settings 服务（单字母整套换名）
  'c','d','T','v','b','N','Xr','Li',
  // host/index.js
  'EF','W','xr',
  // main/index.js
  'ny','c_','Cg','F3','Ig',
  // 旧 chunk 名 / 旧入口哈希（防只改了一半路径）
  'HB6RLGT7','LKOZGWCO','CeHInorA','Cwfo78n0','CT5CTCKE','E2UC4RQT','G8ezV2ru',
];

// 白名单：旧侧名字在 4.2.1 仍是合法引用（定义级实证），按编辑+字段豁免
// styles #1 的 c / v = 账号组件（日志标记 [ModelProviderSection]）内新旧同名未改，只是不在该编辑的 find 里：
//   c = 桌面桥：s=zN(),c=Gs(),{modelSelectionService:l,oauthService:u}=Nd()；v = 模型供应商刷新：refresh:v
// styles #1 的 Re / Le / Ie = 压缩名轮回误报，三者正是 4.2.1 的新绑定（与 4.2.0 的旧名同形但对应别的旧名）：
//   Re = 官方 refreshAll（4.2.0 的 ze）：Re=(0,Q.useCallback)(async({refreshPlanSnapshots:e=!0,refreshReason:t=`auth`})=>{await Qir({refreshModelProviders:v,…
//   Le = 官方 refreshPurchaseTokenState（4.2.0 的 Re）：Le=(0,Q.useCallback)(async(e={})=>{let t=++de.current,n=await u.getAccountAvailability();…
//   Ie = 官方 refreshCodingPlanProducts（4.2.0 的 Le）：let Ie=(0,Q.useCallback)(()=>{H(e=>e+1)},[])
//   （依据：Re 体内官方刷新序列 refreshModelProviders:v / refreshCodingPlanEntitlements:()=>Fe({force:!0,reason:t}) /
//    refreshTeamPlanProducts:Ee / refreshCodingPlanProducts:Ie / refreshPurchaseTokenState:Le；新旧原文词元对齐确认旧声明位 ↔ 新声明位）
// styles #2 的 ue = 卡片组件内局部名互换后的新绑定（4.2.1：ue=oauthProviderId、W=canDisconnect）：
//   ue=Ki(e)?.oauthProviderId??null,W=!le&&!!b&&!re&&!ie&&!ae&&!oe
// styles #17 的 T = 任务行活动对象，新旧同名未改，只是不在该编辑的 find 里（列入 OLD_IDS 是因为 host settings 的旧侧 T→w）：
//   T=EA(e),E=nst(e)…j=lTt(e,T)
const WHITELIST = new Set([
  'out/renderer/assets/styles-7PG7NJkP.js #1 replace :: c',
  'out/renderer/assets/styles-7PG7NJkP.js #1 replace :: v',
  'out/renderer/assets/styles-7PG7NJkP.js #1 replace :: Re',
  'out/renderer/assets/styles-7PG7NJkP.js #1 replace :: Le',
  'out/renderer/assets/styles-7PG7NJkP.js #1 replace :: Ie',
  'out/renderer/assets/styles-7PG7NJkP.js #2 replace :: ue',
  'out/renderer/assets/styles-7PG7NJkP.js #2 marker :: ue',
  'out/renderer/assets/styles-7PG7NJkP.js #17 replace :: T',
  'out/renderer/assets/styles-7PG7NJkP.js #17 marker :: T',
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
