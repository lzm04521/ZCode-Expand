/* ZCode-Expand · 项目备注 + 任务运行状态点
 * ---------------------------------------------------------------------------
 * 本文件由 ZCode-Expand 注入到渲染层（out/renderer/zcode-expand/zc-remarks.js）。
 * 包内补丁只通过 window.__ZC_EXPAND__ 与本文件交互，业务逻辑全部在这里，
 * 因此调整行为/样式只需改本文件并重新 apply，不必重新定位压缩代码。
 *
 * 对外契约：
 *   label(folderName, workspacePath, remarks) -> string
 *       项目行显示文本。remarks 即数据真身（host 进程读点已把
 *       ~/.zcode/v2/zcode-expand.json 的 projectRemarks 并进 settings）。
 *       有备注只显示备注本身，无备注时原样返回 folderName。
 *   remoteLabel(folderName, workspacePath, remarks) -> string
 *       web-remote-control（手机网页）项目列表用，数据同上；手机屏幕小、
 *       不拼接：有备注返回备注本身，无备注返回 folderName。
 *   migrate(settingsHook) -> 0|1
 *       一次性迁移：把 v1.4 存在 localStorage（zcode-expand.remarks.data）的
 *       备注并进 settings.projectRemarks（经官方 update IPC 落到 host 进程的
 *       zcode-expand.json），成功后删除 localStorage key。settings 未加载完
 *       （loading）时跳过待下次，失败保留数据下次启动重试。
 *   remarks() -> map
 *       返回 localStorage 迁移源的余量（调试用；v1.5 起真身在 JSON 文件）。
 *   edit({ name, current, onSave }) -> void
 *       弹出编辑对话框；onSave(next) 在用户保存时调用（next 为空串表示清除）。
 *   isTaskListBusy(taskItems) -> boolean
 *       父路径（项目行、对话/项目分区标题行）是否有正在执行的任务：
 *       任一 task 的 __zcodeSessionActivity.phase 处于 prewarming/running，
 *       或该任务有正在运行的子任务/后台活动（getRunningSubtaskCount > 0）
 *       均返回 true。当前任务行自身（#14/#17 的 zcXpStatus）不调用本函数，
 *       因此主任务收工后任务行只显示金色旋转数字角标、不亮自身绿 spinner。
 *       输入是 WorkspaceSidebarItem 的 taskItems prop。优先级最低：存在
 *       跑完未读时优先显示未读蓝点，等待确认红点更优先。
 *   isTaskListDone(taskItems) -> boolean
 *       项目行蓝点（完成待查看，7px）：任一任务不在运行且带未读标记
 *       （unreadAt 为数字，与官方 hasUnread 同源）。刻意不用官方
 *       taskListHasUnread——它的清除时机随版本变化（3.12.2 点击项目即清），
 *       自判定只跟随任务本身的未读状态：点开任务查看（官方清 unreadAt）或
 *       下一轮开跑才消失。优先级高于运行 spinner：同一项目同时有跑完未读与
 *       运行中任务时显示未读蓝点。颜色与官方未读指示同色（bg-icon-blue /
 *       bg-sky-500 dark:bg-sky-400，手机版原生 UI 一致）。
 *   isTaskListWaiting(taskItems) -> boolean
 *       项目行红点（等待确认，7px，优先级最高，覆盖蓝点与 spinner）：任一任务带待处理
 *       的权限/输入确认。与官方任务行「等待确认」标签同源判定（Pce）：
 *       __zcodeSessionActivity.pendingInteractions 的 permissionCount +
 *       userInputCount > 0（taskList.permissionTag/userInputTag 都算）。
 *   setRunningSubagents(parentSessionId, childSessionIds) -> void
 *       整组替换某父会话的实时运行直接子代理 ID 集合（自动去重，空数组清除）。
 *       写入 bridge 基线表；若该父当前被胶囊 setCapsuleSubagents 认领，显示值仍以
 *       胶囊为准，胶囊释放后立即回退到此基线表，避免卸载瞬间闪 0。
 *   setCapsuleSubagents(parentSessionId, childSessionIdsOrNull) -> void
 *       会话活动胶囊（Y4t）专用实时入口：传数组认领并覆盖该父显示集合；
 *       传 null 释放认领，回退到 bridge 基线表最近一次结果。
 *   getRunningSubtaskCount(parentSessionId) -> number
 *       某父会话当前运行的直接子代理数；缺失 key 或非法入参返回 0。
 *   subscribeRunningSubagents(listener) -> () => void
 *   getRunningSubagentsVersion() -> number
 *       供压缩层 useSyncExternalStore 订阅运行子代理映射变化。
 *   runningSubtaskBadge(jsxOrRuntime, count) -> vnode | null
 *       外圈圆弧旋转、内嵌粗体数字正立的角标节点（count <= 0、非法数值或 enabled:false 返回 null）。
 *   fetchSidebarActivity(agentService, task) -> Promise<{ activityIds: string[] } | null>
 *       只读组合查询子代理 + 后台 Bash + 后台 Workflow（对齐「活跃中 N」），零订阅、不冷恢复。
 *   syncSidebarSubagents(tasks, queryFn) -> void
 *   disposeSidebarSubagents() -> void
 *       侧栏根组件驱动的只读兜底调度：仅对活跃候选（prewarming/running/
 *       hasBackgroundWork）及仍残留计数的任务调 queryFn(task)（底层为官方只读
 *       listSessionSubagents，零订阅、不触发会话冷恢复），带防抖、并发上限与退避。
 *   diag() -> object
 *       自检信息，便于确认注入是否生效。
 * ---------------------------------------------------------------------------
 */
(function () {
  'use strict';

  var VERSION = '1.11.3';

  // v1.4 遗留的 localStorage 存储键：现在只作迁移源（真身在 host 进程的
  // ~/.zcode/v2/zcode-expand.json，由包内补丁的读/写挂钩提供）。migrate() 成功
  // 后会删除该 key。
  var STORE_KEY = 'zcode-expand.remarks.data';

  // localStorage 覆盖：可在不改包、不重新 apply 的情况下临时调参或整体关掉。
  //   localStorage.setItem('zcode-expand.remarks', JSON.stringify({enabled:false}))
  //   localStorage.setItem('zcode-expand.remarks', JSON.stringify({runningDot:{color:'#1e8a3e'}}))
  // 改完执行 window.__ZC_EXPAND__.reload() 生效（或刷新窗口）。
  var OVERRIDE_KEY = 'zcode-expand.remarks';

  var CONFIG = {
    // 总开关。false 时显示名回退为原名、菜单项点击无反应、运行状态点不再渲染
    enabled: true,
    // 有备注时的显示格式：只显示备注本身（无备注时 label() 直接回退文件夹名，
    // 不进 format）。想恢复「备注 · 文件夹名」拼接或改「文件夹名 (备注)」，只改这一行。
    format: function (remark, folderName) {
      return remark;
    },
    dialogTitle: '编辑项目备注',
    dialogHint: '留空保存即清除备注。备注写入设置文件，随应用设置一起保存。',
    placeholder: '例如：生产环境',
    maxLength: 80,
    // 运行中绿色 spinner（zc-xp-spin，官方 loader 图标，14px / strokeWidth 3 /
    // animate-spin）。颜色由本模块注入 var(--color-success)——不依赖 JIT 产物
    // 类名；显式配置 color 时注入覆盖规则。
    runningDot: {
      color: '',
    },
    // 完成待查看蓝点（zc-xp-done，静态 7px）。默认走补丁里复用的官方类
    // bg-icon-blue（项目行/分区头/任务行A）与 bg-sky-500 dark:bg-sky-400
    // （任务行B），与官方未读指示同色。
    doneDot: {
      color: '',
    },
    // 等待确认红点（zc-xp-waiting，静态 7px，优先级最高：覆盖未读蓝点与运行
    // spinner）。默认走官方类 bg-destructive（官方 error 指示点同款）。
    waitingDot: {
      color: '',
    },
    // 运行中直接子任务角标（外圈旋转圆弧 + 正立粗体数字，zc-xp-subbadge/zc-xp-subring/zc-xp-subnum）。
    // 默认色走主题变量 var(--color-amber-400,#fbbf24)（已在 4.2.4 styles CSS 核实存在），
    // 黑底对比度高且不与绿 spinner / 蓝未读点 / 红等待点撞色；不依赖 Tailwind JIT 类名。
    subagentBadge: {
      color: '',
    },
    // 兜底配色：优先使用应用自身的主题变量，取不到时用这些值
    fallback: {
      surface: '#1f1f22',
      text: '#e8e8ea',
      subtle: '#9aa0a6',
      border: '#3a3a40',
      accent: '#4f8cff',
    },
  };

  function applyOverrides() {
    var raw = null;
    try {
      raw = window.localStorage.getItem(OVERRIDE_KEY);
    } catch (err) {
      console.warn('[ZCode-Expand] 读取 localStorage 覆盖配置失败：', err);
      return '';
    }
    if (!raw) return '';
    try {
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return raw;
      if (typeof parsed.enabled === 'boolean') CONFIG.enabled = parsed.enabled;
      if (typeof parsed.maxLength === 'number' && parsed.maxLength > 0) CONFIG.maxLength = parsed.maxLength;
      if (typeof parsed.dialogTitle === 'string') CONFIG.dialogTitle = parsed.dialogTitle;
      if (typeof parsed.dialogHint === 'string') CONFIG.dialogHint = parsed.dialogHint;
      if (typeof parsed.placeholder === 'string') CONFIG.placeholder = parsed.placeholder;
      if (parsed.runningDot && typeof parsed.runningDot === 'object') {
        if (typeof parsed.runningDot.color === 'string') CONFIG.runningDot.color = parsed.runningDot.color;
      }
      if (parsed.doneDot && typeof parsed.doneDot === 'object') {
        if (typeof parsed.doneDot.color === 'string') CONFIG.doneDot.color = parsed.doneDot.color;
      }
      if (parsed.waitingDot && typeof parsed.waitingDot === 'object') {
        if (typeof parsed.waitingDot.color === 'string') CONFIG.waitingDot.color = parsed.waitingDot.color;
      }
      if (parsed.subagentBadge && typeof parsed.subagentBadge === 'object') {
        if (typeof parsed.subagentBadge.color === 'string') CONFIG.subagentBadge.color = parsed.subagentBadge.color;
      }
      if (parsed.fallback && typeof parsed.fallback === 'object') {
        Object.keys(parsed.fallback).forEach(function (key) {
          if (typeof parsed.fallback[key] === 'string') CONFIG.fallback[key] = parsed.fallback[key];
        });
      }
      return raw;
    } catch (err) {
      console.warn('[ZCode-Expand] localStorage 覆盖配置不是合法 JSON，已忽略：', err);
      return raw;
    }
  }

  function pick(name, fallback) {
    // 应用用 Tailwind v4 的 --color-* 变量；读不到就用兜底色
    var v = getComputedStyle(document.documentElement).getPropertyValue(name);
    v = (v || '').trim();
    return v || fallback;
  }

  function normalizeRemark(value) {
    if (typeof value !== 'string') return '';
    return value.replace(/[\r\n\t]+/g, ' ').trim();
  }

  // ---------------------------------------------------------------------------
  // 显示名（remarks 参数即真身：host 读点已并入 zcode-expand.json）
  // ---------------------------------------------------------------------------

  /** v1.4 遗留的 localStorage 数据（迁移源），仅供 migrate 与调试读取 */
  function readMigrationSource() {
    try {
      var raw = window.localStorage.getItem(STORE_KEY);
      if (!raw) return {};
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return parsed;
    } catch (err) {
      console.warn('[ZCode-Expand] 读取 localStorage 迁移源失败：', err);
      return {};
    }
  }

  function remarks() {
    return readMigrationSource();
  }

  function label(folderName, workspacePath, remarks) {
    var base = typeof folderName === 'string' ? folderName : '';
    if (!CONFIG.enabled) return base;
    if (!workspacePath || !remarks || typeof remarks !== 'object') return base;
    var remark = normalizeRemark(remarks[workspacePath]);
    if (!remark) return base;
    try {
      return CONFIG.format(remark, base);
    } catch (err) {
      // 自定义 format 抛错时退回原始名，避免整行渲染失败
      console.warn('[ZCode-Expand] format() 抛错，已退回原始名称：', err);
      return base;
    }
  }

  function remoteLabel(folderName, workspacePath, remarks) {
    var base = typeof folderName === 'string' ? folderName : '';
    if (!CONFIG.enabled) return base;
    if (!workspacePath || !remarks || typeof remarks !== 'object') return base;
    // 手机网页屏幕小，不与文件夹名拼接：有备注给备注，没有给原名
    return normalizeRemark(remarks[workspacePath]) || base;
  }

  // ---------------------------------------------------------------------------
  // v1.4 → v1.5 存储迁移（localStorage → host 的 zcode-expand.json）
  // ---------------------------------------------------------------------------

  var migrationDone = false;

  /**
   * 把 localStorage 里的旧备注并进 settings.projectRemarks（走官方 update IPC，
   * host 写点会拆出落到 ~/.zcode/v2/zcode-expand.json），成功后清除 localStorage。
   * settings 未加载完（loading）时不置完成标记，等下一次渲染重试。
   */
  function migrate(settingsHook) {
    if (migrationDone || !CONFIG.enabled) return 0;
    if (!settingsHook || typeof settingsHook.update !== 'function') return 0;
    var settings = settingsHook.settings;
    if (!settings || typeof settings !== 'object') return 0;

    var legacy = readMigrationSource();
    var legacyKeys = Object.keys(legacy);
    var current = settings.projectRemarks && typeof settings.projectRemarks === 'object'
      ? settings.projectRemarks
      : {};
    var merged = {};
    Object.keys(current).forEach(function (key) {
      var value = normalizeRemark(current[key]);
      if (value) merged[key] = value;
    });
    var changed = false;
    legacyKeys.forEach(function (key) {
      var value = normalizeRemark(legacy[key]);
      if (value && merged[key] !== value) {
        merged[key] = value;
        changed = true;
      }
    });
    migrationDone = true;
    if (!changed && legacyKeys.length === 0) return 0;

    // setTimeout 避开 render 阶段同步触发 settings 更新
    window.setTimeout(function () {
      settingsHook.update({ projectRemarks: merged }).then(function () {
        try { window.localStorage.removeItem(STORE_KEY); } catch (err) { /* ignore */ }
        console.info('[ZCode-Expand] localStorage 备注已迁移到 ~/.zcode/v2/zcode-expand.json');
      }).catch(function (err) {
        console.warn('[ZCode-Expand] 备注迁移失败（localStorage 数据保留，下次启动重试）：', err);
        migrationDone = false;
      });
    }, 0);
    return 1;
  }

  // ---------------------------------------------------------------------------
  // 运行中直接子代理映射（按父会话 ID 隔离）与侧栏只读兜底调度
  //
  // 双槽模型：
  //   bridgeSubMap  —— setRunningSubagents / bridge 查询回写写入的基线表；
  //   capsuleSubMap —— 胶囊 Y4t 经 setCapsuleSubagents 认领的实时表（存在即优先）。
  // 有效集合 = capsuleSubMap 有 key 时取 capsuleSubMap，否则取 bridgeSubMap。
  // 胶囊卸载（传 null）只删 capsuleSubMap 的 key，立刻回退到 bridgeSubMap 最新值，
  // 既不闪 0，也不会因 bridge 的迟到回写覆盖胶囊当前实时显示。
  // ---------------------------------------------------------------------------

  var bridgeSubMap = new Map();
  var capsuleSubMap = new Map();
  var subVersion = 0;
  var subListeners = new Set();

  function validParentKey(parentSessionId) {
    return typeof parentSessionId === 'string' && parentSessionId.length > 0;
  }

  // 过滤非字符串/空串并去重、排序（排序后同集合比较与输入顺序无关）
  function normalizeChildIds(childSessionIds) {
    if (!Array.isArray(childSessionIds) || childSessionIds.length === 0) return null;
    var seen = new Set();
    for (var i = 0; i < childSessionIds.length; i++) {
      var id = childSessionIds[i];
      if (typeof id === 'string' && id.length > 0) seen.add(id);
    }
    if (seen.size === 0) return null;
    var out = Array.from(seen);
    out.sort();
    return out;
  }

  function effectiveChildIds(parentSessionId) {
    if (capsuleSubMap.has(parentSessionId)) return capsuleSubMap.get(parentSessionId);
    return bridgeSubMap.get(parentSessionId) || null;
  }

  function sameIdArray(a, b) {
    if (a === b) return true;
    if (!a || !b) return !a && !b;
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function notifySubListeners() {
    subVersion++;
    subListeners.forEach(function (listener) {
      try {
        listener();
      } catch (err) {
        console.warn('[ZCode-Expand] 子任务计数订阅回调异常：', err);
      }
    });
  }

  // bridge 槽整组替换：空数组 / 非数组清空基线（删 key）
  function setRunningSubagents(parentSessionId, childSessionIds) {
    if (!validParentKey(parentSessionId)) return;
    var before = effectiveChildIds(parentSessionId);
    var next = normalizeChildIds(childSessionIds);
    if (next === null) bridgeSubMap.delete(parentSessionId);
    else bridgeSubMap.set(parentSessionId, next);
    var after = effectiveChildIds(parentSessionId);
    if (!sameIdArray(before, after)) notifySubListeners();
  }

  // 胶囊槽：`null` 释放认领（删 key 回退 bridge）；数组（含空数组 []）为权威实时值；
  // 其它非数组非 null 入参忽略，不误清认领。
  function setCapsuleSubagents(parentSessionId, childSessionIdsOrNull) {
    if (!validParentKey(parentSessionId)) return;
    if (childSessionIdsOrNull !== null && !Array.isArray(childSessionIdsOrNull)) return;
    var before = effectiveChildIds(parentSessionId);
    if (childSessionIdsOrNull === null) capsuleSubMap.delete(parentSessionId);
    else capsuleSubMap.set(parentSessionId, normalizeChildIds(childSessionIdsOrNull) || []);
    var after = effectiveChildIds(parentSessionId);
    if (!sameIdArray(before, after)) notifySubListeners();
  }

  function getRunningSubtaskCount(parentSessionId) {
    if (!CONFIG.enabled || !validParentKey(parentSessionId)) return 0;
    var ids = effectiveChildIds(parentSessionId);
    return ids ? ids.length : 0;
  }

  function subscribeRunningSubagents(listener) {
    if (typeof listener !== 'function') return function () {};
    subListeners.add(listener);
    var active = true;
    return function () {
      if (!active) return;
      active = false;
      subListeners.delete(listener);
    };
  }

  function getRunningSubagentsVersion() {
    return subVersion;
  }

  // --- 侧栏只读兜底查询调度器（候选初筛 + 防抖 + 并发上限 + 最小间隔 + 失败退避） ---
  var BRIDGE_DEBOUNCE_MS = 150;
  var BRIDGE_POLL_MS = 2000;
  var BRIDGE_MIN_INTERVAL_MS = 2000;
  var BRIDGE_MAX_CONCURRENT = 3;
  var BRIDGE_BASE_BACKOFF_MS = 2000;
  var BRIDGE_MAX_BACKOFF_MS = 15000;
  var BRIDGE_NON_CANDIDATE_MAX_FAILS = 3;

  var defaultBridgeEnv = {
    now: function () { return Date.now(); },
    setTimeout: function (fn, ms) { return window.setTimeout(fn, ms); },
    clearTimeout: function (id) { window.clearTimeout(id); },
  };
  var bridgeEnv = defaultBridgeEnv;
  var bridgeTasks = null;
  var bridgeQueryFn = null;
  var bridgeStates = new Map(); // taskId -> state
  var bridgeInFlightCount = 0;
  var bridgeTimer = null;
  var bridgeTimerAt = 0;

  function getBridgeState(taskId) {
    var st = bridgeStates.get(taskId);
    if (!st) {
      st = {
        lastStartAt: -1e12,
        failures: 0,
        retryNotBefore: 0,
        inFlight: false,
        dirty: false,
        abandoned: false,
        wasActiveCand: false,
      };
      bridgeStates.set(taskId, st);
    }
    return st;
  }

  function isBridgeActiveCandidate(task) {
    var activity = task && typeof task === 'object' ? task.__zcodeSessionActivity : null;
    if (!activity || typeof activity !== 'object') return false;
    var phase = activity.phase;
    return phase === 'prewarming' || phase === 'running' || activity.hasBackgroundWork === true;
  }

  function clearBridgeTimer() {
    if (bridgeTimer !== null) {
      bridgeEnv.clearTimeout(bridgeTimer);
      bridgeTimer = null;
      bridgeTimerAt = 0;
    }
  }

  function scheduleBridgeAt(wakeAt, nowMs) {
    if (!Number.isFinite(wakeAt)) return;
    // 已有更早或同时刻的定时器时保留它，避免新防抖把退避/复核往后无限推迟
    if (bridgeTimer !== null && bridgeTimerAt <= wakeAt) return;
    clearBridgeTimer();
    bridgeTimerAt = wakeAt;
    var delay = Math.max(0, wakeAt - nowMs);
    bridgeTimer = bridgeEnv.setTimeout(runBridgePass, delay);
  }

  function extractRunningChildIds(result) {
    if (!result || typeof result !== 'object') return null;
    var ids = [];
    if (Array.isArray(result.activityIds)) {
      for (var k = 0; k < result.activityIds.length; k++) {
        var a = result.activityIds[k];
        if (typeof a === 'string' && a.length > 0) ids.push(a);
      }
      return ids;
    }
    if (!Array.isArray(result.running)) return null;
    for (var i = 0; i < result.running.length; i++) {
      var item = result.running[i];
      if (item && typeof item.childSessionId === 'string' && item.childSessionId.length > 0) {
        ids.push(item.childSessionId);
      }
    }
    return ids;
  }

  // 只读查询单会话活跃工作 ID 集合（对齐聊天底部「活跃中 N」口径）：
  // 子代理（Agent/Task 工具派生 childSessionId）+ 后台 Bash + 后台 Workflow（按 workId 去重）。
  // 只调用官方只读接口（listSessionSubagents + readSession runtimePolicy:'existing-only'），
  // 不订阅事件、不触发会话冷恢复、不启动 runtime。任一路成功即返回 { activityIds }；
  // 两路都失败返回 null 交给 bridge 原有退避处理。
  function fetchSidebarActivity(agentService, task) {
    if (!agentService || !task || !validParentKey(task.taskId)) return Promise.resolve(null);
    var baseArgs = {
      workspacePath: task.workspacePath,
      sessionId: task.taskId,
    };
    if (task.workspaceIdentity) baseArgs.workspaceIdentity = task.workspaceIdentity;
    if (task.remoteSessionId) baseArgs.remoteSessionId = task.remoteSessionId;

    var subPromise = typeof agentService.listSessionSubagents === 'function'
      ? Promise.resolve().then(function () { return agentService.listSessionSubagents(baseArgs); }).then(function (r) {
          if (!r || typeof r !== 'object' || !Array.isArray(r.running)) return null;
          var list = [];
          for (var i = 0; i < r.running.length; i++) {
            var item = r.running[i];
            if (item && typeof item.childSessionId === 'string' && item.childSessionId.length > 0) {
              list.push(item.childSessionId);
            }
          }
          return list;
        }, function () { return null; })
      : Promise.resolve(null);

    var jobsPromise = typeof agentService.readSession === 'function'
      ? Promise.resolve().then(function () {
          var readArgs = {};
          for (var k in baseArgs) {
            if (Object.prototype.hasOwnProperty.call(baseArgs, k)) readArgs[k] = baseArgs[k];
          }
          readArgs.runtimePolicy = 'existing-only';
          readArgs.messageLimit = 1;
          readArgs.contentProfile = 'index';
          return agentService.readSession(readArgs);
        }).then(function (r) {
          var jobs = r && r.projection && Array.isArray(r.projection.backgroundJobs)
            ? r.projection.backgroundJobs
            : null;
          return jobs;
        }, function () { return null; })
      : Promise.resolve(null);

    return Promise.all([subPromise, jobsPromise]).then(function (pair) {
      var subIds = pair[0];
      var jobs = pair[1];
      if (subIds === null && jobs === null) return null;

      var out = [];
      function pushUnique(id) {
        if (out.indexOf(id) === -1) out.push(id);
      }

      if (subIds) {
        for (var i = 0; i < subIds.length; i++) {
          pushUnique('agent:' + subIds[i]);
        }
      }

      if (jobs) {
        for (var j = 0; j < jobs.length; j++) {
          var job = jobs[j];
          if (!job || job.status !== 'running') continue;
          var kind = job.taskKind;
          if (kind !== 'bash' && kind !== 'workflow' && kind !== 'subagent') {
            // 兼容未带 taskKind 的旧快照条目：按 toolName 粗分
            if (job.toolName === 'Workflow' || job.toolName === 'CreateWorkflow' || job.toolName === 'AmendWorkflow') kind = 'workflow';
            else if (job.toolName === 'Agent' || job.toolName === 'Task' || job.childSessionId) kind = 'subagent';
            else kind = 'bash';
          }
          if (kind === 'subagent') {
            var cid = (typeof job.childSessionId === 'string' && job.childSessionId) ? job.childSessionId : (job.taskId || '');
            if (!cid) continue;
            // 若 listSessionSubagents 已成功，它已覆盖全部直接子代理（含前台/后台），job 条目只作交叉去重；
            // 若 listSessionSubagents 失败，则从 backgroundJobs 补充子代理计数。
            if (subIds === null) pushUnique('agent:' + cid);
            continue;
          }
          var workId = (typeof job.taskId === 'string' && job.taskId.length > 0) ? job.taskId : '';
          if (!workId) continue;
          pushUnique((kind === 'workflow' ? 'workflow:' : 'bash:') + workId);
        }
      }

      return { activityIds: out };
    });
  }

  function runBridgePass() {
    clearBridgeTimer();
    if (!CONFIG.enabled || !bridgeQueryFn || !Array.isArray(bridgeTasks)) return;

    var nowMs = bridgeEnv.now();
    var nextWakeAt = Infinity;
    var anyActiveCand = false;

    for (var i = 0; i < bridgeTasks.length; i++) {
      var task = bridgeTasks[i];
      if (!task || typeof task !== 'object') continue;
      var taskId = task.taskId;
      if (typeof taskId !== 'string' || taskId.length === 0 || task.archived) continue;

      var st = getBridgeState(taskId);
      var isActiveCand = isBridgeActiveCandidate(task);
      // 从非活跃恢复为活跃的新一轮运行：重置失败计数与放弃标记
      if (isActiveCand && !st.wasActiveCand) {
        st.failures = 0;
        st.retryNotBefore = 0;
        st.abandoned = false;
      }
      st.wasActiveCand = isActiveCand;
      if (isActiveCand) anyActiveCand = true;

      // bridge 基线表残留计数（不看胶囊覆盖值）：即使 phase 已回空闲也需复核清零一次
      var rawIds = bridgeSubMap.get(taskId);
      var hasRawResidual = !!(rawIds && rawIds.length > 0);
      var needQuery = isActiveCand || (hasRawResidual && !st.abandoned);
      if (!needQuery) continue;

      if (st.inFlight) {
        st.dirty = true;
        continue;
      }

      // 单会话最小查询间隔与失败退避时间窗
      var earliest = Math.max(st.lastStartAt + BRIDGE_MIN_INTERVAL_MS, st.retryNotBefore || 0);
      if (nowMs < earliest) {
        if (earliest < nextWakeAt) nextWakeAt = earliest;
        continue;
      }

      if (bridgeInFlightCount >= BRIDGE_MAX_CONCURRENT) continue;

      st.lastStartAt = nowMs;
      st.inFlight = true;
      st.dirty = false;
      bridgeInFlightCount++;
      (function (curTask, curId, curState, curIsActiveCand) {
        var queryFn = bridgeQueryFn;
        Promise.resolve()
          .then(function () { return queryFn(curTask); })
          .then(function (result) {
            var ids = extractRunningChildIds(result);
            curState.inFlight = false;
            bridgeInFlightCount--;
            if (ids === null) {
              handleBridgeFailure(curId, curState, curIsActiveCand);
              return;
            }
            curState.failures = 0;
            curState.retryNotBefore = 0;
            curState.abandoned = false;
            setRunningSubagents(curId, ids);
            scheduleFollowupAfterSettle();
          }, function (err) {
            curState.inFlight = false;
            bridgeInFlightCount--;
            handleBridgeFailure(curId, curState, curIsActiveCand);
          });
      })(task, taskId, st, isActiveCand);
    }

    if (bridgeInFlightCount > 0 || anyActiveCand) {
      // 有在途请求或活跃候选时保底轮询间隔兜底；所有非在途候选若因间隔/退避推迟上面已给更早 wakeAt
      var pollAt = nowMs + BRIDGE_POLL_MS;
      if (pollAt < nextWakeAt) nextWakeAt = pollAt;
    }
    if (Number.isFinite(nextWakeAt)) scheduleBridgeAt(nextWakeAt, nowMs);
  }

  function scheduleFollowupAfterSettle() {
    // 请求完成立刻补一次调度（dirty 补查与新让出的并发槽位），间隔限制仍由 runBridgePass 把关
    if (!CONFIG.enabled || !bridgeQueryFn) return;
    runBridgePass();
  }

  function handleBridgeFailure(taskId, st, isActiveCand) {
    st.failures++;
    var nowMs = bridgeEnv.now();
    if (!isActiveCand && st.failures >= BRIDGE_NON_CANDIDATE_MAX_FAILS) {
      // 非活跃候选（仅为清零残留计数而复核）连续失败达到阈值：放弃并清掉可能过期的残留计数
      st.abandoned = true;
      setRunningSubagents(taskId, []);
      return;
    }
    var delay = BRIDGE_BASE_BACKOFF_MS * Math.pow(2, Math.max(0, st.failures - 1));
    if (delay > BRIDGE_MAX_BACKOFF_MS) delay = BRIDGE_MAX_BACKOFF_MS;
    st.retryNotBefore = nowMs + delay;
    scheduleFollowupAfterSettle();
  }

  function syncSidebarSubagents(tasks, queryFn) {
    if (!Array.isArray(tasks) || typeof queryFn !== 'function') {
      bridgeTasks = null;
      bridgeQueryFn = null;
      clearBridgeTimer();
      return;
    }
    bridgeTasks = tasks;
    bridgeQueryFn = queryFn;
    if (!CONFIG.enabled) {
      clearBridgeTimer();
      return;
    }
    scheduleBridgeAt(bridgeEnv.now() + BRIDGE_DEBOUNCE_MS, bridgeEnv.now());
  }

  function disposeSidebarSubagents() {
    clearBridgeTimer();
    bridgeTasks = null;
    bridgeQueryFn = null;
  }

  // 仅供离线测试注入受控时钟/定时器；生产代码不调用
  function __setSubagentBridgeEnvForTest(env) {
    disposeSidebarSubagents();
    bridgeEnv = env && typeof env.now === 'function' && typeof env.setTimeout === 'function' && typeof env.clearTimeout === 'function'
      ? env
      : defaultBridgeEnv;
  }

  // ---------------------------------------------------------------------------
  // 任务运行状态点
  // ---------------------------------------------------------------------------

  function isTaskListBusy(taskItems) {
    if (!CONFIG.enabled) return false;
    if (!Array.isArray(taskItems)) return false;
    for (var i = 0; i < taskItems.length; i++) {
      var task = taskItems[i];
      if (!task || typeof task !== 'object') continue;
      var activity = task.__zcodeSessionActivity;
      if (activity && typeof activity === 'object') {
        var phase = activity.phase;
        if (phase === 'prewarming' || phase === 'running') return true;
      }
      // 父路径继承 loading：主任务收工后仅剩子代理或后台 Bash/Workflow 在跑时，
      // 项目行、分区标题行仍亮绿 spinner；当前任务行不走本函数，只亮金色角标。
      if (getRunningSubtaskCount(task.taskId) > 0) return true;
    }
    return false;
  }

  // 运行中子任务角标：外圈金色圆弧旋转表示「正在运行」，中间数字正立不动显示实际数量。
  // 结构为两个并列子节点：.zc-xp-subring（绝对定位铺底、CSS 类驱动旋转）+ .zc-xp-subnum
  // （relative 居中层叠在圆环上、带轻微同色衬底保证数字可读、本身不旋转）。
  // 动画放在 CSS 类里（非内联），与官方绿 spinner（animate-spin）行为对齐：
  // 不受系统 prefers-reduced-motion 停转（Windows「窗口内的动画效果」关闭时会触发该媒体查询）。
  // count 非正数 / 非有限数 / 总开关关闭时返回 null（React 不生成 DOM，不占 flex gap）。
  function runningSubtaskBadge(jsx, count) {
    if (!CONFIG.enabled) return null;
    var render = typeof jsx === 'function' ? jsx : (jsx && typeof jsx.jsx === 'function' ? jsx.jsx : null);
    if (!render) return null;
    if (typeof count !== 'number' || !isFinite(count) || count <= 0) return null;
    var value = Math.floor(count);
    if (value <= 0) return null;
    var color = (CONFIG.subagentBadge && CONFIG.subagentBadge.color)
      ? CONFIG.subagentBadge.color
      : 'var(--color-amber-400,#fbbf24)';
    var ringColor = color.indexOf('var(') === 0 ? 'var(--color-amber-400,#fbbf24)' : color;
    var trackColor = color.indexOf('var(') === 0 ? 'rgba(251,191,36,0.25)' : 'color-mix(in srgb,' + color + ' 25%,transparent)';
    var bg = color.indexOf('var(') === 0 ? 'rgba(24,24,27,0.85)' : 'color-mix(in srgb,' + color + ' 14%,transparent)';

    var ringProps = {
      className: 'zc-xp-subring',
      'aria-hidden': 'true',
      style: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        boxSizing: 'border-box',
        borderRadius: '50%',
        border: '1.5px solid ' + trackColor,
        borderTopColor: ringColor,
      },
    };
    var numProps = {
      className: 'zc-xp-subnum',
      style: {
        position: 'relative',
        zIndex: 1,
        boxSizing: 'border-box',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '0 1px',
        borderRadius: '999px',
        background: bg,
        color: ringColor,
        fontSize: '11px',
        lineHeight: '12px',
        fontWeight: '700',
        fontVariantNumeric: 'tabular-nums',
      },
      children: value,
    };
    var callProps = {
      className: 'zc-xp-subbadge',
      'aria-hidden': 'true',
      style: {
        position: 'relative',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: '0',
        width: '20px',
        height: '20px',
        minWidth: '20px',
      },
      children: [render('span', ringProps), render('span', numProps)],
    };
    // 支持双参 jsx(type, props)（React jsx 接受第三参 key 可选，children 直接放 props.children 也能用）
    return render('span', callProps);
  }

  // 完成待查看（未读蓝点，7px）：任务不在运行且带未读标记。未读判定与官方 hasUnread
  // 同源（typeof unreadAt === 'number'），先看 taskMeta.unreadAt（官方数据层
  // 优先写这里），回退顶层 unreadAt。
  function isTaskListDone(taskItems) {
    if (!CONFIG.enabled) return false;
    if (!Array.isArray(taskItems)) return false;
    for (var i = 0; i < taskItems.length; i++) {
      var task = taskItems[i];
      if (!task || typeof task !== 'object') continue;
      var activity = task.__zcodeSessionActivity;
      var phase = activity && typeof activity === 'object' ? activity.phase : undefined;
      if (phase === 'prewarming' || phase === 'running') continue;
      var meta = task.taskMeta && typeof task.taskMeta === 'object' ? task.taskMeta : null;
      var unreadAt = meta && typeof meta.unreadAt === 'number'
        ? meta.unreadAt
        : (typeof task.unreadAt === 'number' ? task.unreadAt : undefined);
      if (typeof unreadAt === 'number') return true;
    }
    return false;
  }

  // 等待确认（红点）：与官方任务行「等待确认」标签同源判定（Pce）——
  // pendingInteractions.permissionCount + userInputCount > 0，权限确认和
  // 用户输入都算。优先级最高：补丁里排在最前，其后依次为完成蓝点与运行 spinner。
  function isTaskListWaiting(taskItems) {
    if (!CONFIG.enabled) return false;
    if (!Array.isArray(taskItems)) return false;
    for (var i = 0; i < taskItems.length; i++) {
      var task = taskItems[i];
      if (!task || typeof task !== 'object') continue;
      var activity = task.__zcodeSessionActivity;
      if (!activity || typeof activity !== 'object') continue;
      var pending = activity.pendingInteractions;
      if (!pending || typeof pending !== 'object') continue;
      var permission = typeof pending.permissionCount === 'number' ? pending.permissionCount : 0;
      var userInput = typeof pending.userInputCount === 'number' ? pending.userInputCount : 0;
      if (permission + userInput > 0) return true;
    }
    return false;
  }

  // 运行 spinner/完成点/等待点的可选配色覆盖（class zc-xp-spin /
  // zc-xp-done / zc-xp-waiting；zc-xp-running 为 3.16.2 之前的脉冲点，
  // 规则保留以兼容旧版本补丁）。未读蓝点默认走补丁里复用的官方类
  // （bg-icon-blue / bg-sky-500 dark:bg-sky-400，与官方未读指示同色），等待
  // 红点走 bg-destructive；spinner 颜色由本模块注入——不依赖 JIT 产物类名
  // （svg stroke 走 currentColor），保证类名缺位时也有确定颜色。只有显式
  // 配置了颜色才注入 done/waiting 的覆盖规则（非 layer 规则可覆盖 Tailwind
  // utilities）。
  function ensureRunningDotStyle() {
    var STYLE_ID = 'zc-xp-running-style';
    // 已存在时先移除，保证 reload() 改配置后能按新参数重建
    var existing = document.getElementById(STYLE_ID);
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    if (!CONFIG.enabled) return;
    var rules = [
      '.zc-xp-running{animation:zc-xp-pulse 2s cubic-bezier(.4,0,.6,1) infinite}',
      '@keyframes zc-xp-pulse{50%{opacity:.35}}',
      '@media (prefers-reduced-motion: reduce){.zc-xp-running{animation:none;opacity:.85}}',
      // spinner 默认色：官方主题变量 success（四主题均有定义），取不到用 zai-light 绿 #1e8a3e
      '.zc-xp-spin{color:var(--color-success,#1e8a3e)}',
      // 分区头状态点存续期间标题不置灰：官方触发按钮默认 text-foreground-subtlest、
      // hover 才 text-foreground，标题 span 继承按钮 color。用 :has() 命中带状态点
      // （data-zcxp-conv-* 三个属性仅补丁注入的点持有）的分区头按钮强制前景色；
      // 点消失后不命中，自动回官方置灰。非 layer 规则可覆盖 Tailwind utilities，
      // 无需 !important；hover/focus-visible 官方语义本就是前景色，无回归。
      // 另外 text-foreground-subtlest 类会同时设置 lucide 图标的降透明度滤镜
      // （--lucide-filter:opacity(--lucide-subtlest-opacity)，深浅主题 .3/.4），
      // 被 spinner/chevron 等按钮内 svg 继承——只改 color 不够，图标仍被压暗。
      // 追加官方 .text-foreground 同款变量重置（--lucide-stroke:currentColor;
      // --lucide-filter:initial），svg 的 filter 回退 none、描边回 currentColor。
      'button:has(>[data-zcxp-conv-waiting]),button:has(>[data-zcxp-conv-done]),button:has(>[data-zcxp-conv-running]){color:var(--color-foreground,' + CONFIG.fallback.text + ');--lucide-stroke:currentColor;--lucide-filter:initial}',
      // 运行中子任务角标：外圈圆弧旋转（.zc-xp-subring）、内数字正立不动（.zc-xp-subnum）
      '@keyframes zc-xp-subspin{to{transform:rotate(360deg)}}',
      '.zc-xp-subbadge{position:relative;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;width:20px;height:20px;min-width:20px}',
      '.zc-xp-subring{position:absolute;inset:0;border-radius:50%;border:1.5px solid rgba(251,191,36,0.25);border-top-color:var(--color-amber-400,#fbbf24);animation:zc-xp-subspin 1s linear infinite}',
      '.zc-xp-subnum{position:relative;z-index:1;padding:0 1px;border-radius:999px;color:var(--color-amber-400,#fbbf24);font-size:11px;line-height:12px;font-weight:700;font-variant-numeric:tabular-nums}',
    ];
    if (CONFIG.subagentBadge && CONFIG.subagentBadge.color) {
      rules.push('.zc-xp-subring{border-color:color-mix(in srgb,' + CONFIG.subagentBadge.color + ' 25%,transparent);border-top-color:' + CONFIG.subagentBadge.color + '}');
      rules.push('.zc-xp-subnum{color:' + CONFIG.subagentBadge.color + '}');
    }
    if (CONFIG.runningDot.color) {
      // spinner 用 color（描边随 currentColor），旧版脉冲点用 background
      rules.push('.zc-xp-spin{color:' + CONFIG.runningDot.color + '}');
      rules.push('.zc-xp-running{background:' + CONFIG.runningDot.color + '}');
    }
    if (CONFIG.doneDot && CONFIG.doneDot.color) {
      rules.push('.zc-xp-done{background:' + CONFIG.doneDot.color + '}');
    }
    if (CONFIG.waitingDot && CONFIG.waitingDot.color) {
      rules.push('.zc-xp-waiting{background:' + CONFIG.waitingDot.color + '}');
    }
    var el = document.createElement('style');
    el.id = STYLE_ID;
    el.textContent = rules.join('\n');
    document.head.appendChild(el);
  }

  var openDialog = null;

  function edit(options) {
    var opts = options || {};
    if (!CONFIG.enabled) return;
    if (openDialog) {
      openDialog.close();
      openDialog = null;
    }

    var fallback = CONFIG.fallback;
    var surface = pick('--color-card', fallback.surface);
    var text = pick('--color-foreground', fallback.text);
    var subtle = pick('--color-foreground-subtle', fallback.subtle);
    var border = pick('--color-border', fallback.border);
    var accent = pick('--color-brand', fallback.accent);

    var overlay = document.createElement('div');
    overlay.setAttribute('data-zc-expand', 'remarks-dialog');
    overlay.style.cssText = [
      'position:fixed', 'inset:0', 'z-index:2147483646',
      'display:flex', 'align-items:center', 'justify-content:center',
      'background:rgba(0,0,0,0.42)',
    ].join(';');

    var panel = document.createElement('div');
    panel.style.cssText = [
      'box-sizing:border-box', 'width:420px', 'max-width:calc(100vw - 48px)',
      'padding:18px', 'border-radius:14px',
      'background:' + surface, 'color:' + text,
      'border:1px solid ' + border,
      'box-shadow:0 18px 48px rgba(0,0,0,0.35)',
      'font:13px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif',
    ].join(';');

    var titleId = 'zc-expand-remarks-title';
    var title = document.createElement('div');
    title.id = titleId;
    title.textContent = CONFIG.dialogTitle;
    title.style.cssText = 'font-size:14px;font-weight:600;margin-bottom:6px';

    var target = document.createElement('div');
    target.textContent = opts.name || '';
    target.style.cssText = [
      'font-family:ui-monospace,Consolas,monospace', 'font-size:12px',
      'color:' + subtle, 'margin-bottom:12px',
      'word-break:break-all', 'max-height:44px', 'overflow:hidden',
    ].join(';');

    var input = document.createElement('input');
    input.type = 'text';
    input.maxLength = CONFIG.maxLength;
    input.value = normalizeRemark(opts.current);
    input.placeholder = CONFIG.placeholder;
    input.setAttribute('aria-labelledby', titleId);
    input.style.cssText = [
      'box-sizing:border-box', 'width:100%', 'height:34px', 'padding:0 10px',
      'border-radius:8px', 'outline:none',
      'background:transparent', 'color:' + text,
      'border:1px solid ' + border,
    ].join(';');

    var hint = document.createElement('div');
    hint.textContent = CONFIG.dialogHint;
    hint.style.cssText = 'font-size:12px;color:' + subtle + ';margin-top:8px';

    var toolbar = document.createElement('div');
    toolbar.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;margin-top:16px';

    function button(textContent, kind) {
      var el = document.createElement('button');
      el.type = 'button';
      el.textContent = textContent;
      var baseCss = [
        'height:30px', 'padding:0 14px', 'border-radius:8px', 'cursor:pointer',
        'font:inherit', 'border:1px solid ' + border, 'background:transparent', 'color:' + text,
      ];
      if (kind === 'primary') {
        baseCss = [
          'height:30px', 'padding:0 14px', 'border-radius:8px', 'cursor:pointer',
          'font:inherit', 'border:1px solid ' + accent, 'background:' + accent,
          // 文字色跟随主题反色变量：zai-dark 下 brand 为 #fff，foreground-inverse
          // 为 #000，官方实心按钮同样用这对组合（bg-brand text-foreground-inverse）
          'color:var(--color-foreground-inverse,#fff)',
        ];
      }
      el.style.cssText = baseCss.join(';');
      return el;
    }

    var cancelBtn = button('取消');
    var clearBtn = button('清除');
    var saveBtn = button('保存', 'primary');
    toolbar.appendChild(clearBtn);
    toolbar.appendChild(cancelBtn);
    toolbar.appendChild(saveBtn);

    panel.appendChild(title);
    panel.appendChild(target);
    panel.appendChild(input);
    panel.appendChild(hint);
    panel.appendChild(toolbar);
    overlay.appendChild(panel);
    document.body.appendChild(overlay);

    // 弹窗期间把应用主树设为 inert（不可点击/聚焦/按键），杜绝底层 UI
    // 误响应弹窗内的操作；关闭时恢复。浏览器不支持 inert 时静默跳过。
    var appRoot = document.getElementById('root');
    if (appRoot) {
      try { appRoot.inert = true; } catch (err) { /* ignore */ }
    }

    var finished = false;

    function close() {
      if (finished) return;
      finished = true;
      document.removeEventListener('keydown', onKeyDown, true);
      if (appRoot) {
        try { appRoot.inert = false; } catch (err) { /* ignore */ }
      }
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      if (openDialog && openDialog.close === close) openDialog = null;
    }

    function commit(value) {
      if (finished) return;
      var next = normalizeRemark(value);
      close();
      try {
        if (typeof opts.onSave === 'function') opts.onSave(next);
      } catch (err) {
        console.error('[ZCode-Expand] 保存备注失败：', err);
      }
    }

    function onKeyDown(ev) {
      // 拦截冒泡，避免触发应用自身的快捷键（如 Esc 关闭面板、字母键进命令面板）
      ev.stopPropagation();
      if (ev.key === 'Escape') {
        ev.preventDefault();
        close();
      } else if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        commit(input.value);
      }
    }

    function focusInput() {
      if (finished || !overlay.parentNode) return;
      if (document.activeElement !== input) {
        input.focus();
        // 光标放到文本末尾，不做全选（select() 全选容易导致一次输入覆盖全部旧内容）
        var len = input.value.length;
        input.setSelectionRange(len, len);
      }
    }

    // 拦截弹窗内指针事件的冒泡（含 pointerdown 等现代事件类型），
    // 防止应用挂在 document/window 上的全局监听器响应弹窗内的点击。
    ['pointerdown', 'mousedown', 'mouseup', 'click', 'contextmenu', 'wheel'].forEach(function (type) {
      overlay.addEventListener(type, function (ev) {
        if (ev.type === 'mousedown' && ev.target === overlay) close();
        ev.stopPropagation();
      });
      panel.addEventListener(type, function (ev) {
        ev.stopPropagation();
      });
    });
    cancelBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      close();
    });
    clearBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      commit('');
    });
    saveBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      commit(input.value);
    });
    document.addEventListener('keydown', onKeyDown, true);

    openDialog = { close: close };
    // Radix 菜单收起时会把焦点异步归还给触发按钮，时序晚于本函数里的
    // input.focus()，会把输入框焦点抢走。三段式抢回：立即 focus，再在
    // 60/180ms 各校验一次，焦点不在输入框上就抢回来（对话框已关闭则放弃）。
    focusInput();
    setTimeout(focusInput, 60);
    setTimeout(focusInput, 180);
  }

  function diag() {
    return {
      module: 'zcode-expand/remarks',
      version: VERSION,
      injected: true,
      override: {
        key: OVERRIDE_KEY,
        raw: currentOverrideRaw,
      },
      storage: {
        jsonFile: '~/.zcode/v2/zcode-expand.json',
        migrationSourceEntries: Object.keys(readMigrationSource()).length,
      },
      config: {
        enabled: CONFIG.enabled,
        maxLength: CONFIG.maxLength,
        dialogTitle: CONFIG.dialogTitle,
        runningDotColor: CONFIG.runningDot.color || '(official success spinner)',
        doneDotColor: CONFIG.doneDot.color || '(official icon-blue)',
        waitingDotColor: CONFIG.waitingDot.color || '(official destructive)',
        subagentBadgeColor: (CONFIG.subagentBadge && CONFIG.subagentBadge.color) || 'var(--color-amber-400,#fbbf24)',
      },
      runningSubagents: {
        bridgeParents: bridgeSubMap.size,
        capsuleParents: capsuleSubMap.size,
        subscribers: subListeners.size,
        subVersion: subVersion,
      },
    };
  }

  // 读取一次覆盖配置；之后可用 reload() 重新读取
  var currentOverrideRaw = applyOverrides();
  ensureRunningDotStyle();

  window.__ZC_EXPAND__ = {
    version: VERSION,
    config: CONFIG,
    label: label,
    remoteLabel: remoteLabel,
    migrate: migrate,
    remarks: remarks,
    edit: edit,
    isTaskListBusy: isTaskListBusy,
    isTaskListDone: isTaskListDone,
    isTaskListWaiting: isTaskListWaiting,
    runningSubtaskBadge: runningSubtaskBadge,
    fetchSidebarActivity: fetchSidebarActivity,
    setRunningSubagents: setRunningSubagents,
    setCapsuleSubagents: setCapsuleSubagents,
    getRunningSubtaskCount: getRunningSubtaskCount,
    subscribeRunningSubagents: subscribeRunningSubagents,
    getRunningSubagentsVersion: getRunningSubagentsVersion,
    syncSidebarSubagents: syncSidebarSubagents,
    disposeSidebarSubagents: disposeSidebarSubagents,
    __setSubagentBridgeEnvForTest: __setSubagentBridgeEnvForTest,
    diag: diag,
    reload: function () {
      currentOverrideRaw = applyOverrides();
      ensureRunningDotStyle();
      return diag();
    },
  };

  console.log('[ZCode-Expand] 项目备注/运行状态模块已注入 v' + VERSION + '，自检：__ZC_EXPAND__.diag()');
})();
