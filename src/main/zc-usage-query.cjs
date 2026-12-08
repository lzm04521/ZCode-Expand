'use strict';
/* ZCode token 用量查询体（zc-usage-query.cjs）
 * 口径唯一依据：doc/20260930-设计文档-token用量状态栏重写.md §5 + §13（裁决 D1~D8）
 * 与 doc/20261015-实施方案-子智能体用量状态栏.md（裁决 D9~D11）。
 * 上下文窗口取值：doc/20261208-设计文档-胶囊上下文窗口跟随ZCode生效配置.md（裁决 D12~D15）。
 * 双模式：worker（泵经 new Worker(src,{eval:true}) 载入，见文件尾 worker 段）+ CLI（node 本文件 <sid...> [remote]）。
 * 全程只读：DatabaseSync readOnly，打开前 existsSync 防新建空库。
 *
 * 计入规则（§5.1 + D1）：
 *   W      = query_source IN ('main_turn','target_completion_verification') AND status IN ('completed','cancelled')
 *            （cancelled 计入=钱已花；error 不计；标题类杂项 session_title/goal_summary_title 排除；
 *              target_completion_verification 是 turn_id=null 的 10 万级真实校验消耗，计入防低估）
 *   SAMPLE = query_source='main_turn' AND turn_id IS NOT NULL AND status='completed'
 *            （①② 瞬时样本只取挂轮的主循环完成行，D2）
 *   token 口径（D7 包含制）：input_tokens 已含全量上下文，cache_read 是其中命中缓存的部分；
 *            total = computed_total_tokens（= input + output）；reasoning 含于 output。
 *
 * 子代理会话（D9~D11）：有 parent 且自身无主循环行且自身有行 → 判为子代理会话；其 ④/①/② 改用
 *   Wc（subagent+compact，completed/cancelled）与 SAMPLEc（subagent completed），③ 绕过 turn_usage
 *   （对子代理是结束后补写，运行中恒 0）按 model_usage 最近 turn_id 聚合；⑦ 子代理汇总放宽含
 *   compact（D10）；today 追加独立 sub 字段、主数字不加总（D11）。主会话/辅助对话路径不变。
 */

const { DatabaseSync } = require('node:sqlite');
const { existsSync, statSync, readFileSync, readdirSync } = require('fs');
const path = require('path');
const os = require('os');

// ---- 口径常量（与上面注释一一对应，改口径先改设计文档再同步这里）----
const W = "query_source IN ('main_turn','target_completion_verification') AND status IN ('completed','cancelled')";
const SAMPLE = "query_source='main_turn' AND turn_id IS NOT NULL AND status='completed'";
const TURNS = "status IN ('completed','cancelled')";           // ③ 本轮/轮数：turn_usage 官方预聚合（D3）
const TOOLS_W = "status IN ('completed','error')";             // ⑤ 工具：running 行不计（原版同款）
const SUB_W = "query_source IN ('subagent','compact')";        // ⑦ 子代理行标记（D4；D10 放宽含 compact——6/6 落在子代理会话内，不放宽实测漏 24%）
const SID_RE = /^[A-Za-z0-9_-]{1,80}$/;                        // sid 白名单（防注入，§7）
const SUB_ACTIVE_MS = 5 * 60 * 1000;                           // 子代理"运行中"近似窗口（D4：无 running 态）
const ACTIVE_MS = 30 * 1000;                                   // 会话 active（原版口径）

/* 子代理会话自证（D9）：有 parent + 自身无主循环行 + 自身有行。
 * 双条件可区分三类有数据会话（主会话无 parent；辅助对话有 parent 但有 main_turn 行；
 * 子代理会话有 parent 且只有 subagent/compact 行）；第三条防"空辅助对话"（开了没聊，
 * 无任何 model_usage 行）被误标——对空会话两口径数字同为零，仅防 kind/文案误标。 */
function isSubagentSession(db, sid, sessRow) {
  if (!sessRow || !sessRow.parent_id) return false;
  const hit = db.prepare(
    "SELECT (SELECT COUNT(*) FROM model_usage WHERE session_id=?) n, " +
    "(SELECT COUNT(*) FROM model_usage WHERE session_id=? AND query_source IN ('main_turn','target_completion_verification')) m"
  ).get(sid, sid);
  return hit.n > 0 && hit.m === 0;
}

// ---------------------------------------------------------------------------
// 上下文窗口：ZCode 生效配置（doc/20261208-设计文档-胶囊上下文窗口跟随ZCode生效配置.md，裁决 D12~D15）
// 取值 = ZCode host 对「供应商 + 模型」实际生效的 contextWindow：服务端推荐规则
//   <数据根>/runtime/provider/<平台>/<ZCode版本>/endpoint-*/zcode-builtin.json
// 加个人配置 <数据根>/provider_config.json。个人配置含 API Key：只读、只在进程内解析，
// 任何输出与日志都不带文件内容。求值语义镜像 4.2.0 out/host/index.js 的 matchesRule /
// normalizeBaseURLForRuleMatch / ModelConfigRules.resolve：规则按「内置五类 → 个人精确规则」
// 的顺序，命中即字段级叠加。任何取不到的情况返回 null，由 lookupWindow 回落既有链路。
// ---------------------------------------------------------------------------
const ZC_DATA_ROOT = path.join(os.homedir(), '.zcode', 'v2');
const RULE_FILE = 'zcode-builtin.json';
const PERSONAL_FILE = 'provider_config.json';
/* 内置规则文件的五个类别及其类型标记，顺序即求值顺序 */
const RULE_CATEGORIES = [
  ['modelRules', 'model'],
  ['modelApiRules', 'model-api'],
  ['providerSiteRules', 'provider-site'],
  ['templateModelRules', 'template-model'],
  ['builtinProviderModelRules', 'provider-model'],
];

function isPlainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function isPositiveInt(v) { return typeof v === 'number' && Number.isInteger(v) && v > 0; }
/* 文件系统辅助：一律不抛（失败视为没有）。ctr 是可选的调用计数器 { dirs, stats, reads }，供 debug() 诊断每批查询的 IO 量 */
function listDir(dir, ctr) {
  if (ctr) ctr.dirs++;
  try { return readdirSync(dir); } catch { return []; }
}
function statOrNull(file, ctr) {
  if (!file) return null;
  if (ctr) ctr.stats++;
  try { return statSync(file); } catch { return null; }
}

/* 字段级叠加：新值 undefined 保留旧值；新值 null 或任一方不是普通对象时整体替换；两边都是普通对象则逐字段递归 */
function overlayConfig(base, extra) {
  if (extra === undefined) return base;
  if (extra === null || base === null || base === undefined) return extra;
  if (!isPlainObject(base) || !isPlainObject(extra)) return extra;
  const out = { ...base };
  for (const k of Object.keys(extra)) out[k] = overlayConfig(base[k], extra[k]);
  return out;
}

/* 与 ZCode 的 normalizeBaseURLForRuleMatch 同义：new URL 规整、去尾斜杠；非法返回 undefined */
function normalizeBaseUrlForRuleMatch(url) {
  try {
    const u = new URL(url), tail = `${u.search}${u.hash}`, full = u.toString();
    return `${(tail.length === 0 ? full : full.slice(0, -tail.length)).replace(/\/+$/, '')}${tail}`;
  } catch { return undefined; }
}

const neverMatch = () => false;
/* 整串锚定的匹配器；正则非法时返回永假函数（跳过该规则，不让一条坏规则拖垮整个求值） */
function safeMatcher(pattern, flags) {
  let re;
  try {
    if (typeof pattern !== 'string' || !pattern) return neverMatch;
    re = new RegExp(`^(?:${pattern})$`, flags);
  } catch { return neverMatch; }
  return (value) => typeof value === 'string' && re.test(value);
}

/* 读 JSON 文件并去 BOM。io = 文件读不到（瞬态：占用、写入竞态，调用方下次再试）；
 * parse = 内容不是 JSON（文件变了才会好，可按指纹缓存） */
function readJsonFile(file, ctr) {
  if (!file) return { io: true, parse: true };
  if (ctr) ctr.reads++;
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return { io: true, parse: true }; }
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);   // 去 BOM
  try { return { io: false, parse: false, value: JSON.parse(text) }; }
  catch { return { io: false, parse: true }; }
}

/* 定位当前生效的规则文件：<数据根>/runtime/provider/<平台>/<版本>/<端点>/zcode-builtin.json 里修改时间最新的一个，
 * 返回 { file, stat } 或 null。已知 ZCode 版本时先只看该版本目录（常规路径：每批查询多 2 次 readdir、1 次 stat，
 * 不随历史版本目录增多而膨胀）；该版本目录没有候选（版本号与目录名对不上）再扫全部版本。 */
function findRuleFile(dataRoot, appVersion, ctr) {
  const root = path.join(dataRoot, 'runtime', 'provider');
  const platforms = listDir(root, ctr);
  const scan = (version) => {
    let best = null;
    for (const platform of platforms) {
      const platformDir = path.join(root, platform);
      for (const v of version ? [version] : listDir(platformDir, ctr)) {
        for (const endpoint of listDir(path.join(platformDir, v), ctr)) {
          const file = path.join(platformDir, v, endpoint, RULE_FILE);
          const st = statOrNull(file, ctr);
          if (st && st.isFile() && (!best || st.mtimeMs > best.stat.mtimeMs || (st.mtimeMs === best.stat.mtimeMs && file < best.file))) best = { file, stat: st };
        }
      }
    }
    return best;
  };
  return (appVersion && scan(appVersion)) || scan();
}

/* 供应商配置里求值用得到的只有 api.type 与 api.baseUrl（条件规则要用）。投影时只留这两个字段：
 * 个人配置的 providerRules 里带着 API Key、请求头等，解析完即丢，不留在求值器状态里（设计 §5.7）。
 * api 为 null 是显式置空（叠加时清掉下层），原样保留；非对象原样保留交由后续按「取不到」处理。 */
function projectApiConfig(config) {
  if (!isPlainObject(config) || config.api === undefined) return {};
  const api = config.api;
  if (!isPlainObject(api)) return { api };
  const picked = {};
  if (api.type !== undefined) picked.type = api.type;
  if (api.baseUrl !== undefined) picked.baseUrl = api.baseUrl;
  return { api: picked };
}

/* providerRules 的一条 → { templateId, config: { api? } }；不是合法条目返回 null */
function projectProviderRule(raw) {
  if (!isPlainObject(raw) || typeof raw.providerId !== 'string' || !isPlainObject(raw.config)) return null;
  return { templateId: raw.templateId, config: projectApiConfig(raw.config) };
}

function indexProviders(list) {
  const map = new Map();
  if (Array.isArray(list)) {
    for (const r of list) {
      const projected = projectProviderRule(r);
      if (projected) map.set(r.providerId, projected);
    }
  }
  return map;
}

/* 「供应商 + 模型」精确规则（内置的与个人的同形，用 personal / manual 区分来源与叠加方式） */
function exactRule(raw, personal, manual) {
  if (!isPlainObject(raw) || !isPlainObject(raw.config)) return null;
  if (typeof raw.providerId !== 'string' || typeof raw.modelId !== 'string') return null;
  return { kind: 'exact', personal, manual, providerId: raw.providerId, modelId: raw.modelId, config: raw.config };
}

/* 规则文件 → 带匹配器的规则序列。五个类别缺任何一个都视为结构不符，返回 null（整体回落） */
function compileRuleFile(zb) {
  if (!isPlainObject(zb) || !isPlainObject(zb.config)) return null;
  const mcr = zb.config.modelConfigRules, pcr = zb.config.providerConfigRules;
  if (!isPlainObject(mcr) || !RULE_CATEGORIES.every(([key]) => Array.isArray(mcr[key]))) return null;
  const rules = [];
  for (const [key, type] of RULE_CATEGORIES) {
    for (const raw of mcr[key]) {
      if (type === 'provider-model') {
        const r = exactRule(raw, false, false);
        if (r) rules.push(r);
      } else if (type === 'template-model') {
        if (isPlainObject(raw) && isPlainObject(raw.config) && typeof raw.templateId === 'string' && typeof raw.modelId === 'string') {
          rules.push({ kind: 'template', personal: false, manual: false, templateId: raw.templateId, modelId: raw.modelId, config: raw.config });
        }
      } else if (isPlainObject(raw) && isPlainObject(raw.config)) {
        /* 条件规则：apiTypeMatch 只对 model-api / provider-site 生效；provider-site 另看 baseUrlMatch。
         * baseUrlMatch 缺失或非法 = 永不命中（同 ZCode：缺失时拿 undefined 当 pattern，匹配不上任何 URL） */
        rules.push({
          kind: 'pattern', type, personal: false, manual: false, config: raw.config,
          model: safeMatcher(raw.modelMatch, 'i'),                               // 模型名：忽略大小写
          apiType: raw.apiTypeMatch === undefined ? undefined : safeMatcher(raw.apiTypeMatch, undefined),
          baseUrl: safeMatcher(raw.baseUrlMatch, undefined),                     // 大小写敏感，同 ZCode
        });
      }
    }
  }
  const templates = new Map();
  const providers = indexProviders(pcr && pcr.providerRules);
  if (pcr && Array.isArray(pcr.templateRules)) {
    for (const t of pcr.templateRules) if (isPlainObject(t) && typeof t.templateId === 'string' && isPlainObject(t.config)) templates.set(t.templateId, projectApiConfig(t.config));
  }
  return { revision: typeof zb.revision === 'number' ? zb.revision : null, rules, templates, providers };
}

/* 个人配置 → 个人精确规则（先 providerModelRules 后 manualProviderModelRules）与个人 providerRules */
function compilePersonalFile(pc) {
  if (!isPlainObject(pc) || !isPlainObject(pc.config)) return null;
  const mcr = pc.config.modelConfigRules, pcr = pc.config.providerConfigRules;
  const rules = [];
  for (const [key, manual] of [['providerModelRules', false], ['manualProviderModelRules', true]]) {
    if (!isPlainObject(mcr) || !Array.isArray(mcr[key])) continue;
    for (const raw of mcr[key]) {
      const r = exactRule(raw, true, manual);
      if (r) rules.push(r);
    }
  }
  return { rules, providers: indexProviders(pcr && pcr.providerRules) };
}

/* 供应商上下文：templateId 取个人规则上的，没有再取内置的；config 按「模板配置 → 内置 providerRules →
 * 个人 providerRules」叠加（与 ZCode 的 effectiveProviders 合成顺序一致），API 类型与 Base URL 取叠加结果 */
function providerContext(st, providerId) {
  if (typeof providerId !== 'string' || !providerId) return null;
  const builtin = st.providers.get(providerId), personal = st.personalProviders.get(providerId);
  if (!builtin && !personal) return null;
  const templateId = (personal && personal.templateId) || (builtin && builtin.templateId) || undefined;
  const template = templateId ? st.templates.get(templateId) : undefined;
  let config = template ? overlayConfig({}, template) : {};
  if (builtin) config = overlayConfig(config, builtin.config);
  if (personal) config = overlayConfig(config, personal.config);
  const api = config.api;
  return { templateId, apiType: api && api.type, baseUrl: api && api.baseUrl };
}

function evaluateWindow(st, providerId, modelId) {
  if (typeof modelId !== 'string' || !modelId) return null;
  const ctx = providerContext(st, providerId) || {};
  const normBase = ctx.baseUrl == null ? undefined : normalizeBaseUrlForRuleMatch(ctx.baseUrl);
  let config = {}, windowSource = null;
  for (const o of st.rules) {
    let hit = false;
    if (o.kind === 'exact') hit = o.providerId === providerId && o.modelId === modelId;
    else if (o.kind === 'template') hit = o.templateId === ctx.templateId && o.modelId === modelId;
    else if (o.model(modelId)) {
      const apiBad = (o.type === 'model-api' || o.type === 'provider-site') && o.apiType !== undefined
        && (ctx.apiType === undefined || !o.apiType(ctx.apiType));
      const urlBad = o.type === 'provider-site' && (normBase === undefined || !o.baseUrl(normBase));
      hit = !(apiBad || urlBad);
    }
    if (!hit) continue;
    if (o.manual) { config = { enabled: config.enabled }; windowSource = null; }   // 对应 ZCode clearManualModelConfig：继承配置只留 enabled
    config = overlayConfig(config, o.config);
    /* 只有「自己写了 contextWindow」的规则才改写来源；值不是正整数（含 null）即视为窗口被清掉 */
    if (isPlainObject(o.config.properties) && Object.prototype.hasOwnProperty.call(o.config.properties, 'contextWindow')) {
      windowSource = isPositiveInt(config.properties.contextWindow)
        ? (o.manual ? 'zcode-manual' : o.personal ? 'zcode-override' : 'zcode-recommended') : null;
    }
  }
  const w = isPlainObject(config.properties) ? config.properties.contextWindow : undefined;
  return isPositiveInt(w) && windowSource ? { w, source: windowSource } : null;
}

/**
 * 窗口求值器（裁决 D12）。
 * opts.dataRoot    数据根，默认 <homedir>/.zcode/v2
 * opts.appVersion  ZCode 版本（未知传 undefined：在全部版本目录里取规则文件最新的）
 * opts.log         日志函数，默认 console.error（走 stderr：本地 CLI 与 SSH 远端形态的 stdout 是 JSON 输出协议，
 *                  不能混入日志）；只收到结论性文字，不带文件内容
 * 返回 {
 *   resolve(providerId, modelId) → { w, source: 'zcode-recommended'|'zcode-override'|'zcode-manual' } | null,
 *   refresh()  重新比对两份文件的指纹，变了才重读；返回是否发生了重载。每个查询批次调一次,
 *   debug()    → { ruleFile, revision, personal, personalError, loads, io:{ dirs, stats, reads } },
 * }
 * 任何取不到的情况、以及内部任何意外异常，resolve 都返回 null（不外抛），由 lookupWindow 回落既有链路——
 * 窗口取值是旁路功能，不能让它拖垮整条会话快照。
 */
function createWindowResolver(opts) {
  const o = opts || {};
  const dataRoot = o.dataRoot || ZC_DATA_ROOT;
  const appVersion = typeof o.appVersion === 'string' && o.appVersion ? o.appVersion : undefined;
  const log = typeof o.log === 'function' ? o.log : console.error;
  const personalFile = path.join(dataRoot, PERSONAL_FILE);
  const io = { dirs: 0, stats: 0, reads: 0 };   // 累计文件系统调用数（诊断用）
  let state = null;         // 已编译的规则状态；null = 还没加载过
  let fingerprint = null;   // 规则文件路径 + 两份文件各自的大小:修改时间；null = 上次加载遇到读错误或异常，下次 refresh 重试
  let personalError = false;
  let loads = 0;

  const emptyState = () => ({
    ruleFile: null, revision: null, hasRules: false, rules: [], results: new Map(),
    templates: new Map(), providers: new Map(), personalProviders: new Map(), personalLoaded: false,
  });

  function load(ruleFile, sRule, sPersonal, fp) {
    const zbRead = readJsonFile(ruleFile, io), pcRead = readJsonFile(personalFile, io);
    const zb = zbRead.parse ? null : compileRuleFile(zbRead.value);
    const pc = pcRead.parse ? null : compilePersonalFile(pcRead.value);
    personalError = !!sPersonal && !pc;   // 文件在、但读不出或结构不对：只忽略个人规则，内置照常
    if (personalError) log('[zc-usage] 个人配置解析失败，已忽略个人规则');
    state = {
      ruleFile: ruleFile || null,
      revision: zb ? zb.revision : null,
      hasRules: !!zb,
      rules: zb ? [...zb.rules, ...(pc ? pc.rules : [])] : [],
      templates: zb ? zb.templates : new Map(),
      providers: zb ? zb.providers : new Map(),
      personalProviders: pc ? pc.providers : new Map(),
      personalLoaded: !!pc,
      results: new Map(),
    };
    // 读不到文件属瞬态（占用、写入竞态）：不记指纹，下次 refresh 重试
    fingerprint = (sRule && zbRead.io) || (sPersonal && pcRead.io) ? null : fp;
    loads++;
  }

  function refresh() {
    try {
      const hit = findRuleFile(dataRoot, appVersion, io);
      const sRule = hit ? hit.stat : null, sPersonal = statOrNull(personalFile, io);
      const fp = `${hit ? hit.file : ''}|${sRule ? sRule.size + ':' + sRule.mtimeMs : '-'}|${sPersonal ? sPersonal.size + ':' + sPersonal.mtimeMs : '-'}`;
      if (state && fp === fingerprint) return false;
      load(hit ? hit.file : null, sRule, sPersonal, fp);
    } catch (err) {
      // 这一批按「求不出」处理且不记指纹，下一批再试；异常不带任何文件内容，不外抛也不打印
      personalError = false;
      state = emptyState();
      fingerprint = null;
      loads++;
    }
    return true;
  }

  return {
    resolve(providerId, modelId) {
      try {
        if (!state) refresh();
        const key = `${providerId || ''}\u0000${modelId}`;
        if (state.results.has(key)) return state.results.get(key);
        const out = state.hasRules ? evaluateWindow(state, providerId, modelId) : null;
        state.results.set(key, out);
        return out;
      } catch (err) {
        return null;
      }
    },
    refresh,
    debug() {
      if (!state) refresh();
      return { ruleFile: state.ruleFile, revision: state.revision, personal: state.personalLoaded, personalError, loads, io: { ...io } };
    },
  };
}

/* 快照缓存取用（worker 用，§5.4 的 2s TTL）：缓存过期、或规则文件/个人配置刚重载（reloaded）时重新计算，
 * 否则用户在模型设置里改的窗口会被缓存里的旧快照遮蔽到下一次查询空档。
 * cache: Map<sid, { snap, at }>；compute: () => 快照；now: 毫秒时间戳 */
function snapshotFromCache(cache, sid, ttlMs, reloaded, compute, now) {
  const c = cache.get(sid);
  const snap = !reloaded && c && now - c.at < ttlMs ? c.snap : compute();
  cache.set(sid, { snap, at: now });
  return snap;
}

let sharedResolver = null;
/* 运行形态共用的求值器：worker 里按泵传入的 workerData.appVersion 定位当前 ZCode 版本的规则文件；
 * 主线程（本地 CLI）与远端 CLI 拿不到版本，按「规则文件最新」选 */
function getWindowResolver() {
  if (!sharedResolver) {
    const { workerData } = require('node:worker_threads');
    sharedResolver = createWindowResolver({ appVersion: workerData && workerData.appVersion });
  }
  return sharedResolver;
}

// 上下文窗口降级链的后三层（§5.3 + D8 + D13）：⚙ 覆盖在 overlay localStorage，ZCode 生效配置在前（见上），
// 这里只管 [1M] 后缀 + 家族表 + 默认——仅在 ZCode 取值拿不到时生效
const DEFAULT_WINDOW = 128000;
/* 家族正则表（doc/20261107 方案 B）：model_id 小写后按序首匹配，结尾 $ 锚定防未来名误伤
 * （glm-5.35 / deepseek-v4.2-flash 不命中→回落默认，行为同现状）。覆盖 G.Workbuddy-* 等
 * 路由前缀变体；\b 防前缀路由名（如 xxxglm-5.3）被误伤之外的其余部分误配。 */
const MODEL_WINDOW_FAMILY = [
  [/\bglm-5\.4(?:-[a-z0-9.]+)?$/, 1000000],              // GLM-5.4 家族：模型真实 1M（官方文档，库内峰值 83.7 万），仅作回落；ZCode 推荐配置自 2026-12-02 起为 500K，正常取值走 ZCode 生效配置（doc/20261208-设计文档）
  [/\bglm-5\.3(?:-[a-z0-9.]+)?$/, 1000000],              // GLM-5.3 家族（-flash/-flashx 变体），依据 D8
  [/\bdeepseek-v4\.1-flash(?:-[a-z0-9.]+)?$/, 1000000],  // DeepSeek 官方 API：上下文最高 1M（1,048,576）
];
/* source 标明窗口来自哪一层：zcode-recommended / zcode-override / zcode-manual（ZCode 生效配置，D12）、
 * [1m] / family / default（回落链）。不传 resolver 时即纯回落链，行为与引入 ZCode 取值之前一致。 */
function lookupWindow(modelId, providerId, resolver) {
  if (modelId && resolver) {
    const zc = resolver.resolve(providerId, modelId);
    if (zc) return { w: zc.w, auto: true, source: zc.source };
  }
  if (!modelId) return { w: DEFAULT_WINDOW, auto: false, source: 'default' };
  if (/\[1m\]/i.test(modelId)) return { w: 1000000, auto: true, source: '[1m]' };          // [1M] 后缀命名规律（D8）
  const mid = String(modelId).toLowerCase();
  for (const [re, w] of MODEL_WINDOW_FAMILY) if (re.test(mid)) return { w, auto: true, source: 'family' };
  return { w: DEFAULT_WINDOW, auto: false, source: 'default' };
}

// 今日 0 点（本地时区）毫秒——⑥ 今日边界
function localDayStartMs(now) {
  const d = now ? new Date(now) : new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function openDb() {
  const p = path.join(os.homedir(), '.zcode', 'cli', 'db', 'db.sqlite');
  if (!existsSync(p)) return null;                              // db 不存在 → 调用方按"无数据"处理（§8）
  try {
    return new DatabaseSync(p, { readOnly: true });             // 只读优先（WAL 竞态时可能失败）
  } catch {
    return new DatabaseSync(p);                                 // 回退普通打开，仍全程只 SELECT（§4.1）
  }
}

// 会话行快照（契约表 §13.3 逐字段；零值 stub 结构完整——overlay 零值渲染依赖）
function sessionSnapshot(db, sid, resolver) {
  const now = Date.now();
  const s = db.prepare('SELECT title, parent_id, summary_additions a, summary_deletions d, summary_files f FROM session WHERE id=?').get(sid);
  // D9：子代理会话切换口径（④/①/②/③），today 与 ⑦ 不受影响；导出签名不变（worker/CLI 零改动）
  const sub = isSubagentSession(db, sid, s);
  const Wc = sub ? "query_source IN ('subagent','compact') AND status IN ('completed','cancelled')" : W;
  const SAMPLEc = sub ? "query_source='subagent' AND status='completed'" : SAMPLE;

  // ④ 会话累计：model_usage W 聚合（D1；子代理会话按 Wc，D9）
  const u = db.prepare(`SELECT COUNT(*) requests, COALESCE(SUM(input_tokens),0) input,
      COALESCE(SUM(output_tokens),0) output, COALESCE(SUM(reasoning_tokens),0) reasoning,
      COALESCE(SUM(cache_read_input_tokens),0) cache_read, COALESCE(SUM(cache_creation_input_tokens),0) cache_write,
      COALESCE(SUM(computed_total_tokens),0) total, COALESCE(SUM(tool_call_count),0) tool_calls,
      COALESCE(SUM(retry_count),0) retries, MAX(completed_at) lastAt
    FROM model_usage WHERE session_id=? AND ${Wc}`).get(sid);

  // ② 上下文样本：最近挂轮主循环完成行（D2 + D7：上下文 = input_tokens 包含制）
  const ctxRow = db.prepare(`SELECT input_tokens, model_id, provider_id FROM model_usage
    WHERE session_id=? AND ${SAMPLEc} ORDER BY completed_at DESC LIMIT 1`).get(sid);
  // ① 速度样本：另需 first_token_at 非空（D2；生成耗时 = completed-first_token 毫秒，D7 时间戳毫秒实证）
  const spRow = db.prepare(`SELECT output_tokens, completed_at, first_token_at, duration_ms,
      COALESCE(time_to_first_token_ms,0) ttft, model_id, provider_id FROM model_usage
    WHERE session_id=? AND ${SAMPLEc} AND first_token_at IS NOT NULL ORDER BY completed_at DESC LIMIT 1`).get(sid);

  // ② 超窗告警时间戳：error 行单独查（被计入规则排除，§5.2②）
  const excRow = db.prepare(`SELECT MAX(completed_at) m FROM model_usage
    WHERE session_id=? AND status='error' AND context_exceeded=1`).get(sid);

  // ③ 本轮 + 轮数：turn_usage 官方预聚合（D3）；子代理会话绕过——turn_usage 对子代理是
  // 结束后补写（运行中查询恒 0，§2.5 实证），改按 model_usage 最近 turn_id 聚合（Wc 口径，D9）
  const turnCount = db.prepare(`SELECT COUNT(*) n FROM turn_usage WHERE session_id=? AND ${TURNS}`).get(sid).n;
  let t = null;
  if (sub) {
    const lt = db.prepare(`SELECT turn_id FROM model_usage WHERE session_id=? AND ${Wc} AND turn_id IS NOT NULL
      ORDER BY completed_at DESC LIMIT 1`).get(sid);
    if (lt && lt.turn_id != null) {
      t = db.prepare(`SELECT COUNT(*) requests, COALESCE(SUM(retry_count),0) retries,
          COALESCE(SUM(tool_call_count),0) tool_calls,
          COALESCE(SUM(input_tokens),0) input, COALESCE(SUM(output_tokens),0) output,
          COALESCE(SUM(reasoning_tokens),0) reasoning, COALESCE(SUM(cache_read_input_tokens),0) cache_read,
          COALESCE(SUM(cache_creation_input_tokens),0) cache_write, COALESCE(SUM(computed_total_tokens),0) total,
          MAX(completed_at)-MIN(started_at) duration_ms, COALESCE(MAX(time_to_first_token_ms),0) ttft_ms
        FROM model_usage WHERE session_id=? AND ${Wc} AND turn_id=?`).get(sid, lt.turn_id);
      // tool_errors 在 Wc 外单算（Wc 排除 error 行；无 error 行为 0）——与 last_turn 结构对齐
      if (t) t.tool_errors = db.prepare(`SELECT COUNT(*) n FROM model_usage
        WHERE session_id=? AND turn_id=? AND status='error'`).get(sid, lt.turn_id).n;
    }
  } else {
    t = db.prepare(`SELECT COALESCE(model_request_count,0) requests, COALESCE(model_retry_count,0) retries,
        COALESCE(tool_call_count,0) tool_calls, COALESCE(tool_error_count,0) tool_errors,
        COALESCE(input_tokens,0) input, COALESCE(output_tokens,0) output, COALESCE(reasoning_tokens,0) reasoning,
        COALESCE(cache_read_input_tokens,0) cache_read, COALESCE(cache_creation_input_tokens,0) cache_write,
        COALESCE(computed_total_tokens,0) total, COALESCE(duration_ms,0) duration_ms,
        COALESCE(time_to_first_token_ms,0) ttft_ms
      FROM turn_usage WHERE session_id=? AND ${TURNS} ORDER BY completed_at DESC LIMIT 1`).get(sid);
  }

  // ⑤ 工具：tool_usage 按工具名聚合（TOOLS_W：running 不计）
  const toolRows = db.prepare(`SELECT tool_name name, COUNT(*) count, COALESCE(SUM(duration_ms),0) duration_ms,
      SUM(CASE WHEN status='error' THEN 1 ELSE 0 END) errors
    FROM tool_usage WHERE session_id=? AND ${TOOLS_W} GROUP BY tool_name ORDER BY count DESC, name`).all(sid);

  // ⑦ 子代理：model_usage subagent 行按子代理 sid 聚合（D4；独立统计不入主会话；D10 放宽含 compact）
  const subRows = db.prepare(`SELECT m.session_id sid, s.title title, MAX(m.agent) agent,
      COUNT(*) requests, COALESCE(SUM(m.computed_total_tokens),0) total,
      COALESCE(SUM(m.input_tokens),0) input, COALESCE(SUM(m.output_tokens),0) output,
      COALESCE(SUM(m.cache_read_input_tokens),0) cache_read, COALESCE(SUM(m.reasoning_tokens),0) reasoning,
      COALESCE(SUM(m.cache_creation_input_tokens),0) cache_write, MAX(m.completed_at) last
    FROM model_usage m LEFT JOIN session s ON s.id=m.session_id
    WHERE ${SUB_W} AND m.session_id IN (SELECT id FROM session WHERE parent_id=?)
    GROUP BY m.session_id ORDER BY last DESC`).all(sid);

  // 窗口跟着「上下文样本行」的供应商 + 模型走（分子 ctx 就取自这一行，D14），取不到再用速度样本行
  const win = lookupWindow((ctxRow && ctxRow.model_id) || (spRow && spRow.model_id),
    (ctxRow && ctxRow.provider_id) || (spRow && spRow.provider_id), resolver);
  const lastAt = u.lastAt || 0;
  const tps = spRow && spRow.completed_at > spRow.first_token_at
    ? Math.round(spRow.output_tokens * 1000 / (spRow.completed_at - spRow.first_token_at)) : 0;

  return {
    sid,
    title: (s && s.title) || '',
    kind: sub ? 'subagent' : 'main',   // D9：会话种类（overlay 文案/面板用；旧 overlay 忽略未知字段）
    active: !!lastAt && now - lastAt < ACTIVE_MS,
    parent: (s && s.parent_id) || null,
    // ④
    turns: turnCount, requests: u.requests,
    input: u.input, output: u.output, reasoning: u.reasoning,
    cache_read: u.cache_read, cache_write: u.cache_write, total: u.total,
    tool_calls: u.tool_calls, retries: u.retries,
    // ②（D7：ctx = input_tokens）
    ctx: ctxRow ? ctxRow.input_tokens : 0,
    context_window: win.w, context_auto: win.auto, context_source: win.source,
    ctx_exc: (excRow && excRow.m) || 0,
    // ①（无可算行全 0 + model:''，overlay 显示"—"）
    last: spRow
      ? { duration_ms: spRow.duration_ms, ttft_ms: spRow.ttft, model: spRow.model_id || '', tps }
      : { duration_ms: 0, ttft_ms: 0, model: (ctxRow && ctxRow.model_id) || '', tps: 0 },
    // ③（无轮 = _EMPTY_TURN 结构）
    last_turn: t
      ? { requests: t.requests, retries: t.retries, tool_calls: t.tool_calls, tool_errors: t.tool_errors,
          input: t.input, output: t.output, reasoning: t.reasoning, cache_read: t.cache_read,
          cache_write: t.cache_write, total: t.total, duration_ms: t.duration_ms, ttft_ms: t.ttft_ms }
      : { requests: 0, retries: 0, tool_calls: 0, tool_errors: 0, input: 0, output: 0, reasoning: 0,
          cache_read: 0, cache_write: 0, total: 0, duration_ms: 0, ttft_ms: 0 },
    // ⑤
    tools: {
      total: toolRows.reduce((a, r) => a + r.count, 0),
      errors: toolRows.reduce((a, r) => a + (r.errors || 0), 0),
      list: toolRows,
    },
    // ⑦（task 恒空串：§12 边界，不解析任务名）
    sub: {
      requests: subRows.reduce((a, r) => a + r.requests, 0),
      total: subRows.reduce((a, r) => a + r.total, 0),
      input: subRows.reduce((a, r) => a + r.input, 0),
      output: subRows.reduce((a, r) => a + r.output, 0),
      cache_read: subRows.reduce((a, r) => a + r.cache_read, 0),
      reasoning: subRows.reduce((a, r) => a + r.reasoning, 0),
      cache_write: subRows.reduce((a, r) => a + r.cache_write, 0),
      active: subRows.some((r) => r.last && now - r.last < SUB_ACTIVE_MS),
      list: subRows.map((r) => ({
        sid: r.sid, agent: String(r.agent || 'subagent').replace(/^zcode-/, ''), title: r.title || '', task: '',
        requests: r.requests, total: r.total, input: r.input, output: r.output,
        cache_read: r.cache_read, reasoning: r.reasoning, cache_write: r.cache_write,
        last: r.last || 0, active: !!(r.last && now - r.last < SUB_ACTIVE_MS),
      })),
    },
    // 代码变更（④ 明细，session 表 summary 三列）
    code: s ? { add: s.a, del: s.d, files: s.f } : { add: null, del: null, files: null },
    // 时间
    updated: lastAt ? new Date(lastAt).toTimeString().slice(0, 8) : '',
    last_at: lastAt,
  };
}

// ⑥ 今日合计：W + 今日 0 点（本地时区）起，跨会话（D1/D7）；主口径不变。
// D11：追加独立字段 sub（今日子代理行合计，SUB_W 与 ⑦ 同口径——"今日其中子代理"须与 ⑦ 对得上），不并入主数字。
function todayUsage(db) {
  const day0 = localDayStartMs();
  const r = db.prepare(`SELECT COUNT(*) requests, COALESCE(SUM(input_tokens),0) input,
      COALESCE(SUM(output_tokens),0) output, COALESCE(SUM(reasoning_tokens),0) reasoning,
      COALESCE(SUM(cache_read_input_tokens),0) cache_read, COALESCE(SUM(cache_creation_input_tokens),0) cache_write,
      COALESCE(SUM(computed_total_tokens),0) total
    FROM model_usage WHERE ${W} AND started_at >= ?`).get(day0);
  r.sub = db.prepare(`SELECT COUNT(*) requests, COALESCE(SUM(input_tokens),0) input,
      COALESCE(SUM(output_tokens),0) output, COALESCE(SUM(reasoning_tokens),0) reasoning,
      COALESCE(SUM(cache_read_input_tokens),0) cache_read, COALESCE(SUM(cache_creation_input_tokens),0) cache_write,
      COALESCE(SUM(computed_total_tokens),0) total
    FROM model_usage WHERE ${SUB_W} AND started_at >= ?`).get(day0);
  return r;
}

// 组装 payload：按需查询——pane 报什么 sid 算什么 sid，无快照池无轻量行（R1 根除）
function buildPayload(db, sids, resolver) {
  const legal = [], dropped = [];
  for (const s of Array.isArray(sids) ? sids : []) {
    if (typeof s === 'string' && SID_RE.test(s) && !legal.includes(s)) legal.push(s);
    else dropped.push(s);
  }
  const recent = db ? legal.map((sid) => sessionSnapshot(db, sid, resolver)) : [];
  return { recent, today: db ? todayUsage(db) : null, dropped };
}

module.exports = { openDb, sessionSnapshot, todayUsage, buildPayload, lookupWindow, createWindowResolver, getWindowResolver, snapshotFromCache, projectProviderRule, W, SAMPLE, TURNS };

// ---- CLI 模式：node zc-usage-query.cjs <sid...> [remote] ----
// 输出与 worker result.payload 同构；尾参 remote 时 recent 各行带 remote:true（远端部署形态，泵直接合并 §4.1）
if (require.main === module) {
  const argv = process.argv.slice(2);
  const remote = argv[argv.length - 1] === 'remote';
  const sids = (remote ? argv.slice(0, -1) : argv).filter((s) => SID_RE.test(s));
  const db = openDb();
  if (!db) {
    console.log(JSON.stringify({ recent: [], today: null, dropped: argv, error: 'db not found' }));
    process.exit(0);
  }
  const payload = buildPayload(db, sids, getWindowResolver());
  if (remote) for (const r of payload.recent) r.remote = true;
  console.log(JSON.stringify(payload));
}

// ---- worker 模式（泵 readFileSync 本文件后 new Worker(src,{eval:true}) 载入）----
// 消息协议（Task 4 泵侧依赖）：泵→worker {type:'query', sids:[...], seq}；
// worker→泵 {type:'result', seq, payload:{recent,today}} 或 {type:'error', seq, message}。
// 单会话快照与 today 各 2s TTL 缓存（§5.4，扛 fs.watch 抖动期的重复聚合）。
const { isMainThread, parentPort } = require('worker_threads');
if (!isMainThread && parentPort) {
  let db = null;
  const snapCache = new Map();        // sid -> { snap, at }
  // 窗口求值器（D12）：每批查询前比对规则文件与个人配置的指纹，变了才重读
  const resolver = getWindowResolver();
  let todayCache = null;              // { v, at }
  const TTL_MS = 2000;
  parentPort.on('message', (m) => {
    if (!m || m.type !== 'query') return;
    try {
      const reloaded = resolver.refresh();   // 规则文件 / 个人配置刚变过 → 下面的快照缓存全部失效
      if (!db) db = openDb();         // db 尚未建库时逐次重试打开（ZCode 首启竞态）
      let recent = [];
      let today = null;
      const seen = new Set();
      if (db) {
        recent = [];
        for (const sid of Array.isArray(m.sids) ? m.sids : []) {
          if (typeof sid !== 'string' || !SID_RE.test(sid) || seen.has(sid)) continue;
          seen.add(sid);
          const snap = snapshotFromCache(snapCache, sid, TTL_MS, reloaded, () => sessionSnapshot(db, sid, resolver), Date.now());
          recent.push(snap);
        }
        if (!todayCache || Date.now() - todayCache.at > TTL_MS) todayCache = { v: todayUsage(db), at: Date.now() };
        today = todayCache.v;
      }
      // known：legal sids 中本地真实存在的（session 表或 model_usage 有行，§7 双重白名单）——泵侧 SSH 分流依据
      const known = [];
      if (db) for (const sid of seen) {
        const hit = db.prepare('SELECT (SELECT COUNT(*) FROM session WHERE id=?) a, (SELECT COUNT(*) FROM model_usage WHERE session_id=?) b').get(sid, sid);
        if (hit.a + hit.b > 0) known.push(sid);
      }
      parentPort.postMessage({ type: 'result', seq: m.seq, payload: { recent, today, known } });
    } catch (e) {
      parentPort.postMessage({ type: 'error', seq: m.seq, message: String((e && e.stack) || e) });
    }
  });
}
