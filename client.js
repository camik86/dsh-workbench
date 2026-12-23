/**
 * Client 半边：@local/dsh-workbench —— 整个应用里**唯一**的功能页。
 *
 * 用户拍板的方针：主界面保持原版、越干净越好；皮肤/余额/快捷提示词这些功能
 * 只许出现在工作台这一页。因此本插件只做两件事：
 *   1. 往 `main` 槽位注册一个 keyed 面板（key = 'workbench'），由侧边栏图标点进来；
 *   2. 往 `sidebar.panellist` 注册同一 id 的图标，点击即切到该面板。
 * 两个 id 必须一模一样（框架就是靠 id === key 把侧栏入口和主面板对上的）。
 *
 * 数据全部来自已注入的客户端服务，不联网（余额接口除外）、不碰别人的 DOM：
 *   · 会话概览  ← ctx.sessions.list / ctx.workspaces.list 的 ObservableSnapshot
 *   · 快捷操作  ← ctx.layout / ctx.uiWorkspace
 *   · 主题皮肤  ← 从主题皮肤包拉取的 `skins` 客户端服务（可能不存在）
 *   · 账户余额  ← 本机插件路由 /dsh-balance-lan → /dsh-sidebar-balance
 *   · 便签/提示词 ← localStorage
 *
 * 所有定时器、订阅、监听都在组件卸载 / 插件卸载时清理（见每处 cleanup）。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-workbench',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useMemo, useCallback } = React;

    /** locale 命名空间：全局唯一，和 locale/*.json 的 meta 是两套东西（后者给插件管理页看）。 */
    const NS = 'dsh-workbench';
    /** 主面板 key 与侧栏图标 id：必须一致，否则点图标切不过去。 */
    const PANEL_ID = 'workbench';
    /** 样式表 id：同 id 只注入一次；卸载时按 id 精确移除，避免热重载叠层。 */
    const STYLE_ID = 'dsh-workbench-style';

    /** 便签 key：BRIEF 第 7 节约定（统一 dsh-studio. 前缀）。 */
    const NOTES_KEY = 'dsh-studio.workbench.notes';
    /** 快捷提示词 key：沿用已停用的输入框胶囊条的同一份数据，不丢用户存量。 */
    const PROMPTS_KEY = 'dsh-studio.quick-prompts';
    const MAX_PROMPTS = 20;
    const PROMPT_MAX_LEN = 400;

    const MINUTE = 60 * 1000;
    const HOUR = 60 * MINUTE;
    const DAY = 24 * HOUR;

    const FOCUS_MS = 25 * MINUTE;
    const BREAK_MS = 5 * MINUTE;
    const RECENT_LIMIT = 5;

    /** 番茄钟圆环几何：半径 79 时周长固定，进度只改 dashoffset。 */
    const RING_RADIUS = 79;
    const RING_SIZE = 168;
    const RING_CENTER = RING_SIZE / 2;
    const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

    const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

    /** 余额接口：web profile 用局域网桥，桌面版直连自家路由；依次回退。 */
    const BALANCE_ENDPOINTS = ['/dsh-balance-lan', '/dsh-sidebar-balance'];
    /** 峰价窗口（北京时间，工作日）：09:00–12:00、14:00–18:00，其余谷价。 */
    const PEAK_WINDOWS = [[9 * 60, 12 * 60], [14 * 60, 18 * 60]];
    const WEEKDAY_INDEX = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

    /** 提示词读不到 / 存坏时的兜底：和旧胶囊条的预置保持一致。 */
    const DEFAULT_PROMPTS = ['总结这段对话', '解释这段代码', '帮我写单元测试', '翻译成英文', '继续，别停'];

    /**
     * 空快照占位：服务还没就绪 / 读快照抛异常时用它兜底。
     * 必须是模块级常量——useSource 的 effect 依赖它，做成每次新建的对象会无限重订阅。
     */
    const EMPTY_SESSIONS = Object.freeze({ ids: [], byId: {}, phase: 'pending', projectionsBySession: {} });
    const EMPTY_WORKSPACES = Object.freeze({
      items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'pending', error: null,
    });

    // ════════════════════════════════════════════════════════════════
    // 0. 皮肤服务桥（theme-pack 提供的 `skins`，可能被停用）
    // ════════════════════════════════════════════════════════════════

    /**
     * 为什么不用写死的 inject 数组：theme-pack 是独立插件，用户可能停用；
     * 写死会让本插件永远等不到服务而启动不了。改成运行时按需等待：
     * 服务哪天出现，`ctx.inject` 的回调就哪天执行；没出现就一直是 null。
     */
    let skinsApi = null;
    /** 皮肤服务就绪 / 离开的通知集合：组件靠它从「没有卡」切到「有卡」。 */
    const skinWaiters = new Set();

    function notifySkinWaiters() {
      for (const fn of [...skinWaiters]) {
        try {
          fn();
        } catch (_error) {
          /* 单个订阅者出错不能连累别的 */
        }
      }
    }

    /** 服务缺失时整张卡不渲染，所以这里的「不可用」不是错误，只是事实。 */
    const SKINS_ABSENT = Object.freeze({ available: false, skinId: null, ambient: false });

    function readSkinState() {
      const api = skinsApi;
      if (!api || typeof api.getState !== 'function') return SKINS_ABSENT;
      try {
        const state = api.getState() || {};
        return {
          available: true,
          skinId: typeof state.skinId === 'string' ? state.skinId : null,
          ambient: state.ambient === true,
        };
      } catch (_error) {
        return SKINS_ABSENT;
      }
    }

    /** 目录与默认色卡是纯读操作，渲染时现取即可（6 个对象，成本可忽略）。 */
    function readSkinCatalog() {
      const api = skinsApi;
      if (!api) return { skins: [], defaultPreview: '' };
      try {
        const list = typeof api.list === 'function' ? api.list() : [];
        const preview = typeof api.defaultPreview === 'function' ? api.defaultPreview() : '';
        return {
          skins: Array.isArray(list) ? list.filter((skin) => skin && typeof skin.id === 'string') : [],
          defaultPreview: typeof preview === 'string' ? preview : '',
        };
      } catch (_error) {
        return { skins: [], defaultPreview: '' };
      }
    }

    /**
     * 组件侧的皮肤状态订阅。
     *
     * 两种「到位」都要处理：
     *   · 挂载时服务已在 → 直接 subscribe；
     *   · 挂载后才就绪 → 先挂在 skinWaiters 上，被唤醒后再补 subscribe。
     * 卸载时两边都退订，不留 listener。
     */
    function useSkins() {
      const [state, setState] = useState(readSkinState);
      useEffect(() => {
        let offApi = null;
        const sync = () => {
          if (offApi === null && skinsApi && typeof skinsApi.subscribe === 'function') {
            try {
              offApi = skinsApi.subscribe(sync);
            } catch (_error) {
              offApi = null;
            }
          }
          setState(readSkinState());
        };
        skinWaiters.add(sync);
        sync();
        return () => {
          skinWaiters.delete(sync);
          if (typeof offApi === 'function') {
            try {
              offApi();
            } catch (_error) {
              /* 服务先走一步也没关系 */
            }
            offApi = null;
          }
        };
      }, []);
      return state;
    }

    /** 应用皮肤：id 为 null 表示恢复官方默认配色。服务不在就静默忽略。 */
    function applySkin(id) {
      const api = skinsApi;
      if (!api || typeof api.apply !== 'function') return;
      try {
        api.apply(id === null ? null : String(id));
      } catch (_error) {
        /* 皮肤包内部失败不该影响工作台本身 */
      }
    }

    function setSkinAmbient(on) {
      const api = skinsApi;
      if (!api || typeof api.setAmbient !== 'function') return;
      try {
        api.setAmbient(on === true);
      } catch (_error) {
        /* 同上 */
      }
    }

    // ════════════════════════════════════════════════════════════════
    // 1. 词典
    // ════════════════════════════════════════════════════════════════
    const zh = {
      panel: '工作台',
      'hero.subtitle': '会话、专注、外观和零碎念头，都收在这一页。',
      'hero.back': '返回对话',
      'greet.lateNight': '深夜好',
      'greet.dawn': '凌晨好',
      'greet.morning': '早上好',
      'greet.forenoon': '上午好',
      'greet.afternoon': '下午好',
      'greet.evening': '晚上好',

      'quick.title': '快捷操作',
      'quick.newSession': '新会话',
      'quick.newSessionDesc': '开一段新的对话',
      'quick.plugins': '插件市场',
      'quick.pluginsDesc': '浏览、安装与开关插件',
      'quick.schedules': '定时任务',
      'quick.schedulesDesc': '管理自动触发的任务',
      'quick.sidebar': '收起侧栏',
      'quick.sidebarDesc': '给正文腾出更多空间',
      'quick.clock': '刷新时间',
      'quick.clockDesc': '重新读取本地时间',

      'sessions.title': '会话概览',
      'sessions.statTotal': '会话',
      'sessions.statWorkspace': '工作区',
      'sessions.statRunning': '进行中',
      'sessions.recent': '最近会话',
      'sessions.moreHint': '仅显示最近 {n} 个',
      'sessions.loading': '正在读取会话…',
      'sessions.empty': '还没有会话',
      'sessions.emptyHint': '点上方「新会话」，开始第一段对话。',
      'sessions.unavailable': '暂时读不到会话列表',
      'sessions.unavailableHint': '会话服务恢复后这里会自动刷新。',
      'sessions.untitled': '未命名会话',
      'sessions.ungrouped': '未分组',
      'sessions.openFailed': '这个会话现在打不开',
      'sessions.now': '刚刚',
      'sessions.minutesAgo': '{n} 分钟前',
      'sessions.hoursAgo': '{n} 小时前',
      'sessions.daysAgo': '{n} 天前',

      'pomo.title': '番茄钟',
      'pomo.cycle': '25 / 5 分钟',
      'pomo.focus': '专注',
      'pomo.break': '休息',
      'pomo.start': '开始',
      'pomo.pause': '暂停',
      'pomo.resume': '继续',
      'pomo.reset': '重置',
      'pomo.idle': '准备好就按开始。',
      'pomo.running': '只做这一件事。',
      'pomo.paused': '已暂停，随时继续。',
      'pomo.focusDone': '这轮专注完成了，去休息一下。',
      'pomo.breakDone': '休息结束，回来继续。',

      'notes.title': '便签',
      'notes.placeholder': '随手记点什么…（自动保存）',
      'notes.saving': '保存中…',
      'notes.saved': '已保存 · {time}',
      'notes.saveFailed': '保存失败（浏览器不允许本地存储）',
      'notes.chars': '{n} 字',

      'quote.title': '今日一言',
      'quote.today': '今日',
      'quote.next': '换一条',

      'skins.title': '主题皮肤',
      'skins.default': '默认',
      'skins.ambient': '氛围光效',
      'skins.ambientHint': '选中一套皮肤后可单独开关背景光效。',

      'balance.title': '账户余额',
      'balance.refresh': '刷新余额',
      'balance.peak': '峰价',
      'balance.offpeak': '谷价',
      'balance.updated': '更新于 {time}',
      'balance.never': '尚未读取',

      'prompts.title': '快捷提示词',
      'prompts.placeholder': '输入一条常用提示词…',
      'prompts.add': '添加',
      'prompts.copied': '已复制',
      'prompts.copyHint': '点击复制',
      'prompts.copyFailed': '复制失败，请手动选择文本',
      'prompts.duplicate': '已经在列表里了',
      'prompts.limit': '最多 20 条',
      'prompts.delete': '删除',
      'prompts.empty': '还没有词条，添加一条试试。',
      'prompts.saveFailed': '无法保存（浏览器不允许本地存储）',

      'footer.note': '便签只保存在这台设备的浏览器里。',
    };

    const en = {
      panel: 'Workbench',
      'hero.subtitle': 'Sessions, focus, appearance and loose thoughts — all on this page.',
      'hero.back': 'Back to chat',
      'greet.lateNight': 'Still up',
      'greet.dawn': 'Early hours',
      'greet.morning': 'Good morning',
      'greet.forenoon': 'Good morning',
      'greet.afternoon': 'Good afternoon',
      'greet.evening': 'Good evening',

      'quick.title': 'Quick actions',
      'quick.newSession': 'New session',
      'quick.newSessionDesc': 'Start a fresh conversation',
      'quick.plugins': 'Plugin market',
      'quick.pluginsDesc': 'Browse, install and toggle plugins',
      'quick.schedules': 'Scheduled tasks',
      'quick.schedulesDesc': 'Manage automatic runs',
      'quick.sidebar': 'Collapse sidebar',
      'quick.sidebarDesc': 'Give the content more room',
      'quick.clock': 'Refresh clock',
      'quick.clockDesc': 'Re-read the local time',

      'sessions.title': 'Sessions',
      'sessions.statTotal': 'sessions',
      'sessions.statWorkspace': 'workspaces',
      'sessions.statRunning': 'running',
      'sessions.recent': 'Recent',
      'sessions.moreHint': 'Showing the latest {n}',
      'sessions.loading': 'Reading sessions…',
      'sessions.empty': 'No sessions yet',
      'sessions.emptyHint': 'Use “New session” above to start the first one.',
      'sessions.unavailable': 'Session list unavailable',
      'sessions.unavailableHint': 'This page refreshes itself once the service is back.',
      'sessions.untitled': 'Untitled session',
      'sessions.ungrouped': 'Ungrouped',
      'sessions.openFailed': 'That session cannot be opened right now',
      'sessions.now': 'just now',
      'sessions.minutesAgo': '{n} min ago',
      'sessions.hoursAgo': '{n} h ago',
      'sessions.daysAgo': '{n} d ago',

      'pomo.title': 'Pomodoro',
      'pomo.cycle': '25 / 5 min',
      'pomo.focus': 'Focus',
      'pomo.break': 'Break',
      'pomo.start': 'Start',
      'pomo.pause': 'Pause',
      'pomo.resume': 'Resume',
      'pomo.reset': 'Reset',
      'pomo.idle': 'Press start when you are ready.',
      'pomo.running': 'Only this one thing.',
      'pomo.paused': 'Paused — resume any time.',
      'pomo.focusDone': 'Focus done. Take a short break.',
      'pomo.breakDone': 'Break over. Back to work.',

      'notes.title': 'Notes',
      'notes.placeholder': 'Jot something down… (auto-saved)',
      'notes.saving': 'Saving…',
      'notes.saved': 'Saved · {time}',
      'notes.saveFailed': 'Save failed (storage is blocked)',
      'notes.chars': '{n} chars',

      'quote.title': 'Daily line',
      'quote.today': 'Today',
      'quote.next': 'Another',

      'skins.title': 'Theme skins',
      'skins.default': 'Default',
      'skins.ambient': 'Ambient glow',
      'skins.ambientHint': 'Available once a skin is selected.',

      'balance.title': 'Balance',
      'balance.refresh': 'Refresh balance',
      'balance.peak': 'Peak',
      'balance.offpeak': 'Off-peak',
      'balance.updated': 'Updated {time}',
      'balance.never': 'Not loaded yet',

      'prompts.title': 'Quick prompts',
      'prompts.placeholder': 'Add a prompt you use often…',
      'prompts.add': 'Add',
      'prompts.copied': 'Copied',
      'prompts.copyHint': 'Click to copy',
      'prompts.copyFailed': 'Copy failed — select the text instead',
      'prompts.duplicate': 'Already in the list',
      'prompts.limit': 'Up to 20 items',
      'prompts.delete': 'Delete',
      'prompts.empty': 'No prompts yet — add one below.',
      'prompts.saveFailed': 'Cannot save (storage is blocked)',

      'footer.note': 'Notes stay in this browser on this device.',
    };

    // ════════════════════════════════════════════════════════════════
    // 2. 每日一言
    // ════════════════════════════════════════════════════════════════
    /** 中文 20 条：鼓励 / 哲思 / 程序梗混着来，别太说教。 */
    const QUOTES_ZH = [
      '慢慢来，比较快。',
      '先把今天过好，明天会自己找上门。',
      '写代码前先想清楚，比写完再想省一半时间。',
      '你不是没有时间，你只是没有决定。',
      '完成比完美更重要，先让它跑起来。',
      '所有伟大的东西，都是从一个很小的提交开始的。',
      '遇到问题先复现，复现了就解决了一半。',
      '休息不是偷懒，是给下一轮专注充电。',
      '别怕删代码，怕的是留下不敢删的代码。',
      '今天多做一件小事，明天就少一件心事。',
      '你已经走了很远，回头看看再继续。',
      '把复杂拆成简单，是程序员最像工程师的时刻。',
      '情绪会过去，提交记录会留下。',
      '不要和别人的进度比，和自己的昨天比。',
      '一次只做一件事，做完再挑下一件。',
      '真正的效率，是知道什么可以先不做。',
      '灵感不等人，先记下来再说。',
      '代码会骗人，日志不会。',
      '早睡也是一种生产力。',
      '明天也要好好吃饭。',
    ];

    /** 英文 20 条：同一批意思，英文界面下不至于只有中文。 */
    const QUOTES_EN = [
      'Slow is smooth, smooth is fast.',
      'Do today well; tomorrow will find you.',
      'Think before you type — it saves half the time.',
      'You are not out of time, you are out of decisions.',
      'Done beats perfect. Make it run first.',
      'Every great thing starts with a tiny commit.',
      'Reproduce first; half the bug dies there.',
      'Rest is not laziness — it is recharging focus.',
      'Do not fear deleting code; fear code nobody dares delete.',
      'One small thing today removes one worry tomorrow.',
      'You have come far. Look back, then keep going.',
      'Splitting complexity into simplicity is engineering.',
      'Feelings pass; commit history stays.',
      'Compare with yesterday-you, not with someone else.',
      'One thing at a time, then pick the next.',
      'Real efficiency is knowing what not to do.',
      'Ideas are impatient. Write them down.',
      'Code lies; logs do not.',
      'Sleeping early is a productivity tool.',
      'Eat properly tomorrow too.',
    ];

    // ════════════════════════════════════════════════════════════════
    // 3. 小工具
    // ════════════════════════════════════════════════════════════════
    /** 安全调用：任何「可能不存在」的能力都不该把整页搞崩。 */
    function safeCall(fn) {
      try {
        fn();
        return true;
      } catch (_error) {
        return false;
      }
    }

    /** localStorage 读：隐私模式 / 禁用存储会抛，统一降级成 null。 */
    function readStorage(key) {
      try {
        return window.localStorage.getItem(key);
      } catch (_error) {
        return null;
      }
    }

    /** localStorage 写：返回是否真的写成功，UI 据此显示「保存失败」而不是假装成功。 */
    function writeStorage(key, value) {
      try {
        window.localStorage.setItem(key, value);
        return true;
      } catch (_error) {
        return false;
      }
    }

    /**
     * 真写一次再删掉，判断存储是否可用。
     * 只读 getItem 无法区分「键不存在」和「存储被禁用」，所以必须写探针。
     */
    function storageAvailable() {
      const probe = 'dsh-studio.workbench.probe';
      try {
        window.localStorage.setItem(probe, '1');
        window.localStorage.removeItem(probe);
        return true;
      } catch (_error) {
        return false;
      }
    }

    function pad2(value) {
      return value < 10 ? '0' + value : String(value);
    }

    function formatClock(date) {
      return pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds());
    }

    /** 头图日期：中文按「M月D日 周X」，其它语言交给 Intl。 */
    function formatDay(date, lang) {
      if (String(lang || '').toLowerCase().startsWith('zh')) {
        return (date.getMonth() + 1) + '月' + date.getDate() + '日 ' + WEEKDAY_ZH[date.getDay()];
      }
      try {
        return new Intl.DateTimeFormat(lang || 'en', { month: 'short', day: 'numeric', weekday: 'short' }).format(date);
      } catch (_error) {
        return (date.getMonth() + 1) + '/' + date.getDate();
      }
    }

    function formatStamp(timestamp) {
      const date = new Date(timestamp);
      return pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds());
    }

    /** 按小时给问候语：6 段覆盖全天，23 点后回落到「深夜」。 */
    function greetingKey(hour) {
      if (hour < 5) return 'greet.lateNight';
      if (hour < 8) return 'greet.dawn';
      if (hour < 11) return 'greet.morning';
      if (hour < 13) return 'greet.forenoon';
      if (hour < 18) return 'greet.afternoon';
      if (hour < 23) return 'greet.evening';
      return 'greet.lateNight';
    }

    /** 相对时间：超过一周就退回「月/日」，避免出现「37 天前」这种没信息量的说法。 */
    function relativeTime(timestamp, t) {
      if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
      const diff = Date.now() - timestamp;
      if (diff < MINUTE) return t('sessions.now');
      if (diff < HOUR) return t('sessions.minutesAgo', { n: Math.floor(diff / MINUTE) });
      if (diff < DAY) return t('sessions.hoursAgo', { n: Math.floor(diff / HOUR) });
      if (diff < 7 * DAY) return t('sessions.daysAgo', { n: Math.floor(diff / DAY) });
      const date = new Date(timestamp);
      return (date.getMonth() + 1) + '/' + date.getDate();
    }

    /** 路径比较用：Windows / POSIX 分隔符和大小写差异不该影响工作区归属。 */
    function normalizePath(value) {
      return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    }

    /** 余额展示：拿不到或非法数字统一显示 `--`，不要显示 NaN。 */
    function formatMoney(currency, value) {
      if (!Number.isFinite(value)) return '--';
      const symbol = currency === 'CNY' ? '\u00A5' : currency === 'USD' ? '$' : '';
      return symbol ? symbol + value.toFixed(2) : value.toFixed(2) + ' ' + currency;
    }

    /** 取北京时间的「当天第几分钟 + 星期」，用于峰谷判定（不依赖浏览器时区）。 */
    function beijingClock(date) {
      try {
        const formatter = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Shanghai',
          year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
        });
        const bag = {};
        for (const part of formatter.formatToParts(date)) bag[part.type] = part.value;
        const hour = Number(bag.hour) % 24; // 某些 ICU 版本会把午夜给成 "24"
        return { minutes: hour * 60 + Number(bag.minute), weekday: WEEKDAY_INDEX[bag.weekday] ?? 0 };
      } catch (_error) {
        return { minutes: date.getHours() * 60 + date.getMinutes(), weekday: date.getDay() + 1 };
      }
    }

    /** 工作日两个高峰窗口 → 峰价；周末和夜间一律谷价。 */
    function pricePeriod(date) {
      const { minutes, weekday } = beijingClock(date);
      if (weekday === 0 || weekday === 6) return 'offpeak';
      for (const [start, end] of PEAK_WINDOWS) {
        if (minutes >= start && minutes < end) return 'peak';
      }
      return 'offpeak';
    }

    /**
     * 把 SessionListState + WorkspaceSnapshot 折成这个页面需要的形状。
     * 字段以类型定义为准：SessionSummary.displayTitle / updatedAt / running / cwd；
     * WorkspaceView.title / path / sessionIds；归档会话用 archivedSessionIds 过滤。
     */
    function buildSessionModel(sessions, workspaces) {
      const ids = sessions && Array.isArray(sessions.ids) ? sessions.ids : [];
      const byId = sessions && sessions.byId && typeof sessions.byId === 'object' ? sessions.byId : {};
      const items = workspaces && Array.isArray(workspaces.items) ? workspaces.items : [];
      const archived = workspaces && Array.isArray(workspaces.archivedSessionIds)
        ? new Set(workspaces.archivedSessionIds)
        : new Set();

      const titleBySession = new Map();
      const titleByPath = new Map();
      for (const item of items) {
        if (!item) continue;
        if (item.path) titleByPath.set(normalizePath(item.path), item.title || '');
        const members = Array.isArray(item.sessionIds) ? item.sessionIds : [];
        for (const sessionId of members) titleBySession.set(sessionId, item.title || '');
      }

      const rows = [];
      for (const id of ids) {
        const summary = byId[id];
        if (!summary) continue;                                   // 快照里 id 与 byId 不齐时跳过，不让页面炸
        if (archived.has(id)) continue;                           // 归档会话不算「最近会话」
        let workspace = titleBySession.get(id) || '';
        if (!workspace && summary.cwd) {
          workspace = titleByPath.get(normalizePath(summary.cwd)) || '';
          if (!workspace) {
            const segments = String(summary.cwd).split(/[\\/]+/).filter(Boolean);
            workspace = segments.length > 0 ? segments[segments.length - 1] : '';
          }
        }
        rows.push({
          id,
          title: String(summary.displayTitle || summary.title || id),
          workspace,
          updatedAt: Number(summary.updatedAt) || 0,
          running: summary.running === true,
        });
      }
      rows.sort((left, right) => right.updatedAt - left.updatedAt);

      return {
        total: ids.length,
        workspaceCount: items.length,
        running: rows.filter((row) => row.running).length,
        recent: rows.slice(0, RECENT_LIMIT),
      };
    }

    /** 快捷提示词：把任意存储内容归一化成 `[{id,text}]`；坏数据返回 null 交给调用方兜底。 */
    function normalizePrompts(raw) {
      if (typeof raw !== 'string' || raw.length === 0) return null;
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (_error) {
        return null;
      }
      if (!Array.isArray(parsed)) return null;
      const seen = new Set();
      const items = [];
      for (const entry of parsed) {
        if (!entry || typeof entry.text !== 'string') continue;
        const text = entry.text.trim().slice(0, PROMPT_MAX_LEN);
        if (!text || seen.has(text.toLowerCase())) continue;       // 去重时忽略大小写，中文不受影响
        seen.add(text.toLowerCase());
        items.push({
          id: typeof entry.id === 'string' && entry.id ? entry.id : makePromptId(),
          text,
        });
        if (items.length >= MAX_PROMPTS) break;
      }
      return items;
    }

    /** 提示词 id：只需要在本机稳定区分，时间戳 + 随机后缀足够。 */
    function makePromptId() {
      return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    }

    // ════════════════════════════════════════════════════════════════
    // 4. Store / 语言订阅
    // ════════════════════════════════════════════════════════════════
    function readSnapshot(source, fallback) {
      try {
        const snapshot = source && typeof source.getSnapshot === 'function' ? source.getSnapshot() : null;
        return snapshot && typeof snapshot === 'object' ? snapshot : fallback;
      } catch (_error) {
        return fallback;
      }
    }

    /**
     * 订阅一个 ObservableSnapshot（会话 / 工作区列表都是这种 store）。
     * 没有用 useSyncExternalStore：不同 DSH 版本打包的 React 小版本不一定带它，
     * 而 useState + subscribe 的清理路径看得见、也和其它插件保持一致。
     */
    function useSource(source, fallback) {
      const [value, setValue] = useState(() => readSnapshot(source, fallback));
      useEffect(() => {
        if (!source || typeof source.subscribe !== 'function') return undefined;
        setValue(readSnapshot(source, fallback));
        let off;
        try {
          off = source.subscribe(() => setValue(readSnapshot(source, fallback)));
        } catch (_error) {
          off = undefined;
        }
        return () => {
          try {
            if (typeof off === 'function') off();
          } catch (_error) {
            /* 已经断开就无所谓了 */
          }
        };
      }, [source, fallback]);
      return value;
    }

    /** 当前语言快照：优先 getLocale（新接口），退回 getSnapshot（老接口）。 */
    function readLocale(face) {
      try {
        if (face && typeof face.getLocale === 'function') {
          const value = face.getLocale();
          if (value && typeof value.active === 'string' && value.active) return value;
        }
      } catch (_error) {
        /* 继续试下一种读法 */
      }
      try {
        if (face && typeof face.getSnapshot === 'function') {
          const value = face.getSnapshot();
          if (value && typeof value.active === 'string' && value.active) return value;
        }
      } catch (_error) {
        /* 都不行就按中文兜底 */
      }
      return null;
    }

    /** 当前语言：只用于日期格式、每日一言和皮肤名，文案本身由 t() 负责。 */
    function useActiveLang(localeFace, fallback) {
      const [lang, setLang] = useState(() => {
        const value = readLocale(localeFace);
        return value ? value.active : fallback;
      });
      useEffect(() => {
        if (!localeFace || typeof localeFace.subscribe !== 'function') return undefined;
        const read = () => {
          const value = readLocale(localeFace);
          setLang(value ? value.active : fallback);
        };
        read();
        let off;
        try {
          off = localeFace.subscribe(read);
        } catch (_error) {
          off = undefined;
        }
        return () => {
          try {
            if (typeof off === 'function') off();
          } catch (_error) {
            /* noop */
          }
        };
      }, [localeFace, fallback]);
      return lang;
    }

    // ════════════════════════════════════════════════════════════════
    // 5. 图标
    // ════════════════════════════════════════════════════════════════
    /**
     * 统一图标的线宽 / 端点 / 尺寸骨架。
     * children 用展开传进 createElement，避免 React 对静态数组报警告。
     */
    function svgIcon(size, children) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        focusable: 'false',
        style: { display: 'block' },
      }, ...children);
    }

    function iconPlus(size) {
      return svgIcon(size, [h('path', { d: 'M12 5v14' }), h('path', { d: 'M5 12h14' })]);
    }

    /** 插件：购物袋轮廓 —— 比「拼图」好画，也一眼能认出是「市场」。 */
    function iconMarket(size) {
      return svgIcon(size, [
        h('path', { d: 'M5.5 8h13l-1 12.5h-11L5.5 8z' }),
        h('path', { d: 'M9 8V6.6a3 3 0 0 1 6 0V8' }),
        h('path', { d: 'M9.5 11.5h5' }),
      ]);
    }

    function iconClock(size) {
      return svgIcon(size, [
        h('circle', { cx: 12, cy: 12, r: 8.2 }),
        h('path', { d: 'M12 7.4V12l3.1 1.9' }),
      ]);
    }

    /** 收起侧栏：一个带左轨的版式图标，比箭头更贴近「布局」语义。 */
    function iconPanel(size) {
      return svgIcon(size, [
        h('rect', { x: 3.2, y: 4.6, width: 17.6, height: 14.8, rx: 3 }),
        h('path', { d: 'M9.6 4.6v14.8' }),
        h('path', { d: 'M5.9 9.4h1.8M5.9 12h1.8' }),
      ]);
    }

    function iconRefresh(size) {
      return svgIcon(size, [
        h('path', { d: 'M20.4 12a8.4 8.4 0 1 1-2.5-6' }),
        h('path', { d: 'M20.6 4.4v5.2h-5.2' }),
      ]);
    }

    function iconBack(size) {
      return svgIcon(size, [h('path', { d: 'M14.5 6.5 9 12l5.5 5.5' })]);
    }

    function iconPlay(size) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'currentColor',
        'aria-hidden': true,
        focusable: 'false',
        style: { display: 'block' },
      }, h('path', { d: 'M8.5 5.6 19 12 8.5 18.4z' }));
    }

    function iconPause(size) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'currentColor',
        'aria-hidden': true,
        focusable: 'false',
        style: { display: 'block' },
      }, h('rect', { x: 7.5, y: 5.5, width: 3.4, height: 13, rx: 1.2 }), h('rect', { x: 13.1, y: 5.5, width: 3.4, height: 13, rx: 1.2 }));
    }

    function iconReset(size) {
      return svgIcon(size, [
        h('path', { d: 'M4 12a8 8 0 1 0 8-8' }),
        h('path', { d: 'M4 4.6V10h5.4' }),
      ]);
    }

    function iconChat(size) {
      return svgIcon(size, [
        h('rect', { x: 3.4, y: 4.8, width: 17.2, height: 12.6, rx: 3 }),
        h('path', { d: 'M8.4 17.4v3.4l4.4-3.4' }),
        h('circle', { cx: 8.6, cy: 11.1, r: 0.95, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 12.2, cy: 11.1, r: 0.95, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 15.8, cy: 11.1, r: 0.95, fill: 'currentColor', stroke: 'none' }),
      ]);
    }

    function iconOffline(size) {
      return svgIcon(size, [
        h('circle', { cx: 12, cy: 12, r: 8.2 }),
        h('path', { d: 'M6.4 6.4l11.2 11.2' }),
      ]);
    }

    /** 主面板侧栏图标：四宫格 + 右下角一个光点；选中时用品牌色。 */
    function WorkbenchIcon({ size, active }) {
      const edge = typeof size === 'number' && size > 0 ? size : 20;
      const color = active ? 'var(--dsw-alias-brand-primary, currentColor)' : 'currentColor';
      return h('svg', {
        width: edge,
        height: edge,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: color,
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        focusable: 'false',
        style: { display: 'block' },
      },
        h('rect', { x: 3.2, y: 3.2, width: 7.2, height: 7.2, rx: 2.1 }),
        h('rect', { x: 13.6, y: 3.2, width: 7.2, height: 7.2, rx: 2.1 }),
        h('rect', { x: 3.2, y: 13.6, width: 7.2, height: 7.2, rx: 2.1 }),
        h('circle', { cx: 17.2, cy: 17.2, r: 2.5, fill: active ? color : 'none', stroke: color }),
      );
    }

    // ════════════════════════════════════════════════════════════════
    // 6. 通用外壳
    // ════════════════════════════════════════════════════════════════
    /** 所有区块共用同一张卡片外壳，视觉层次只由内容决定。 */
    function Card({ title, extra, children, className }) {
      const head = title || extra
        ? h('header', { className: 'dshwb-card-head' },
          title ? h('h2', { className: 'dshwb-card-title' }, title) : null,
          extra ? h('div', { className: 'dshwb-card-extra' }, extra) : null)
        : null;
      return h('section', { className: 'dshwb-card' + (className ? ' ' + className : '') }, head, children);
    }

    function EmptyBlock({ title, hint, icon }) {
      return h('div', { className: 'dshwb-empty' },
        h('div', { className: 'dshwb-empty-icon', 'aria-hidden': true }, icon),
        h('div', { className: 'dshwb-empty-title' }, title),
        hint ? h('div', { className: 'dshwb-empty-hint' }, hint) : null,
      );
    }

    // ════════════════════════════════════════════════════════════════
    // 7. 头图（极简版：一张普通卡片 + 左侧品牌色竖条）
    // ════════════════════════════════════════════════════════════════
    /**
     * 为什么去掉渐变：用户要求主界面之外也只保留原版观感，大面积青紫 banner
     * 会像宣传页。这里退化成「和别处一样的卡片」，只留一条 3px 品牌色竖条
     * 作为身份标记，文字全部走 label-primary / label-secondary。
     */
    function Hero({ t, lang, onBack }) {
      const [now, setNow] = useState(() => new Date());
      useEffect(() => {
        // 每秒只重绘头图这一小块：秒针要动，但没必要让整页跟着重渲染
        const id = window.setInterval(() => setNow(new Date()), 1000);
        return () => window.clearInterval(id);
      }, []);

      return h('section', { className: 'dshwb-hero', 'aria-label': t('panel') },
        h('div', { className: 'dshwb-hero-bar', 'aria-hidden': true }),
        h('div', { className: 'dshwb-hero-left' },
          h('h1', { className: 'dshwb-hero-title' }, t(greetingKey(now.getHours()))),
          h('p', { className: 'dshwb-hero-sub' }, t('hero.subtitle')),
        ),
        h('div', { className: 'dshwb-hero-right' },
          h('div', { className: 'dshwb-clock', role: 'timer', 'aria-live': 'off' }, formatClock(now)),
          h('div', { className: 'dshwb-date' }, formatDay(now, lang)),
          h('button', {
            type: 'button',
            className: 'dshwb-btn dshwb-hero-back',
            onClick: onBack,
            title: t('hero.back'),
            'aria-label': t('hero.back'),
          }, iconBack(13), h('span', null, t('hero.back'))),
        ),
      );
    }

    // ════════════════════════════════════════════════════════════════
    // 8. 快捷操作（5 格；「切换明暗」已并入主题皮肤卡，去重）
    // ════════════════════════════════════════════════════════════════
    function QuickActions({ t, services, onClockRefresh }) {
      const layout = services.layout;
      const uiWorkspace = services.uiWorkspace;

      // 「刷新时间」给个转一圈的反馈；定时器自己收尾，组件卸载时也清掉
      const [spinning, setSpinning] = useState(false);
      const spinTimer = useRef(0);
      useEffect(() => () => {
        if (spinTimer.current) window.clearTimeout(spinTimer.current);
      }, []);
      const refreshClock = () => {
        onClockRefresh();
        setSpinning(true);
        if (spinTimer.current) window.clearTimeout(spinTimer.current);
        spinTimer.current = window.setTimeout(() => {
          spinTimer.current = 0;
          setSpinning(false);
        }, 640);
      };

      const actions = [
        {
          key: 'new-session',
          title: t('quick.newSession'),
          desc: t('quick.newSessionDesc'),
          icon: iconPlus,
          run: () => safeCall(() => {
            if (uiWorkspace && typeof uiWorkspace.startSession === 'function') uiWorkspace.startSession();
          }),
        },
        {
          key: 'plugins',
          title: t('quick.plugins'),
          desc: t('quick.pluginsDesc'),
          icon: iconMarket,
          run: () => safeCall(() => {
            if (layout && typeof layout.selectPanel === 'function') layout.selectPanel('plugins');
          }),
        },
        {
          key: 'schedules',
          title: t('quick.schedules'),
          desc: t('quick.schedulesDesc'),
          icon: iconClock,
          run: () => safeCall(() => {
            if (layout && typeof layout.selectPanel === 'function') layout.selectPanel('schedules');
          }),
        },
        {
          key: 'sidebar',
          title: t('quick.sidebar'),
          desc: t('quick.sidebarDesc'),
          icon: iconPanel,
          run: () => safeCall(() => {
            if (layout && typeof layout.toggleSidebar === 'function') layout.toggleSidebar();
          }),
        },
        {
          key: 'clock',
          title: t('quick.clock'),
          desc: t('quick.clockDesc'),
          icon: iconRefresh,
          run: refreshClock,
        },
      ];

      return h(Card, { title: t('quick.title') },
        h('div', { className: 'dshwb-quick' }, actions.map((action) => h('button', {
          key: action.key,
          type: 'button',
          className: 'dshwb-quick-tile',
          onClick: action.run,
          title: action.title + ' · ' + action.desc,
          'aria-label': action.title + '，' + action.desc,
        },
          h('span', {
            className: 'dshwb-quick-icon' + (action.key === 'clock' && spinning ? ' dshwb-spin' : ''),
            'aria-hidden': true,
          }, action.icon(16)),
          h('span', { className: 'dshwb-quick-body' },
            h('span', { className: 'dshwb-quick-title' }, action.title),
            h('span', { className: 'dshwb-quick-desc' }, action.desc),
          ),
        ))),
      );
    }

    // ════════════════════════════════════════════════════════════════
    // 9. 会话概览
    // ════════════════════════════════════════════════════════════════
    function SessionRow({ t, row, onOpen }) {
      const meta = row.workspace || t('sessions.ungrouped');
      const metaText = row.running ? meta + ' · ' + t('sessions.statRunning') : meta;
      return h('li', { className: 'dshwb-session-item' },
        h('button', {
          type: 'button',
          className: 'dshwb-session',
          onClick: () => onOpen(row.id),
          title: row.title + ' · ' + metaText,
          'aria-label': row.title + '，' + metaText,
        },
          h('span', {
            className: 'dshwb-session-dot' + (row.running ? ' dshwb-session-dot-live' : ''),
            'aria-hidden': true,
          }),
          h('span', { className: 'dshwb-session-body' },
            h('span', { className: 'dshwb-session-title' }, row.title || t('sessions.untitled')),
            h('span', { className: 'dshwb-session-meta' }, metaText),
          ),
          h('span', { className: 'dshwb-session-time' }, relativeTime(row.updatedAt, t)),
        ),
      );
    }

    function SessionsCard({ t, sessions, workspaces, uiWorkspace, available }) {
      // 相对时间不会因为快照没变就自己变，这里每分钟推一拍；卸载即清
      const [, forceTick] = useState(0);
      useEffect(() => {
        const id = window.setInterval(() => forceTick((value) => value + 1), MINUTE);
        return () => window.clearInterval(id);
      }, []);

      // 「打不开」的提示 2.6 秒后自己消失，定时器同样要清
      const [openFailed, setOpenFailed] = useState(false);
      const failTimer = useRef(0);
      useEffect(() => () => {
        if (failTimer.current) window.clearTimeout(failTimer.current);
      }, []);
      const reportOpenFailed = () => {
        setOpenFailed(true);
        if (failTimer.current) window.clearTimeout(failTimer.current);
        failTimer.current = window.setTimeout(() => {
          failTimer.current = 0;
          setOpenFailed(false);
        }, 2600);
      };

      const model = useMemo(() => buildSessionModel(sessions, workspaces), [sessions, workspaces]);
      const pending = Boolean(sessions && sessions.phase === 'pending');
      const openSession = (sessionId) => {
        if (!uiWorkspace || typeof uiWorkspace.openSession !== 'function') {
          reportOpenFailed();
          return;
        }
        if (!safeCall(() => uiWorkspace.openSession(sessionId))) reportOpenFailed();
      };

      const body = [];

      if (available) {
        body.push(h('div', { className: 'dshwb-stats', key: 'stats' },
          h('div', { className: 'dshwb-stat' },
            h('div', { className: 'dshwb-stat-value' }, String(model.total)),
            h('div', { className: 'dshwb-stat-label' }, t('sessions.statTotal')),
          ),
          h('div', { className: 'dshwb-stat' },
            h('div', { className: 'dshwb-stat-value' }, String(model.workspaceCount)),
            h('div', { className: 'dshwb-stat-label' }, t('sessions.statWorkspace')),
          ),
          h('div', { className: 'dshwb-stat' },
            h('div', {
              className: 'dshwb-stat-value' + (model.running > 0 ? ' dshwb-stat-value-live' : ''),
            }, String(model.running)),
            h('div', { className: 'dshwb-stat-label' }, t('sessions.statRunning')),
          ),
        ));
      }

      if (!available) {
        body.push(h(EmptyBlock, {
          key: 'unavailable',
          title: t('sessions.unavailable'),
          hint: t('sessions.unavailableHint'),
          icon: iconOffline(26),
        }));
      } else if (model.total === 0) {
        body.push(pending
          ? h('div', { className: 'dshwb-loading', key: 'loading' },
            h('span', { className: 'dshwb-loader', 'aria-hidden': true }),
            h('span', null, t('sessions.loading')))
          : h(EmptyBlock, {
            key: 'empty',
            title: t('sessions.empty'),
            hint: t('sessions.emptyHint'),
            icon: iconChat(26),
          }));
      } else {
        body.push(h('div', { className: 'dshwb-recent-label', key: 'label' }, t('sessions.recent')));
        body.push(h('ul', { className: 'dshwb-sessions', key: 'list' },
          model.recent.map((row) => h(SessionRow, { key: row.id, t, row, onOpen: openSession })),
        ));
        if (model.total > model.recent.length) {
          body.push(h('div', { className: 'dshwb-more', key: 'more' },
            t('sessions.moreHint', { n: model.recent.length })));
        }
      }

      if (openFailed) {
        body.push(h('div', { className: 'dshwb-inline-warn', key: 'warn', role: 'status' },
          t('sessions.openFailed')));
      }

      return h(Card, {
        title: t('sessions.title'),
        extra: h('span', { className: 'dshwb-chip' }, t('sessions.recent')),
      }, body);
    }

    // ════════════════════════════════════════════════════════════════
    // 10. 番茄钟
    // ════════════════════════════════════════════════════════════════
    function PomodoroCard({ t }) {
      const [mode, setMode] = useState('focus');
      const [running, setRunning] = useState(false);
      const [remainingMs, setRemainingMs] = useState(FOCUS_MS);
      const [finished, setFinished] = useState(null);

      // 绝对截止时间：setInterval 本身会漂，用 deadline 计算剩余才不会越走越慢
      const deadlineRef = useRef(0);
      const remainingRef = useRef(FOCUS_MS);
      const modeRef = useRef('focus');
      remainingRef.current = remainingMs;
      modeRef.current = mode;

      useEffect(() => {
        if (!running) return undefined;
        deadlineRef.current = Date.now() + remainingRef.current;
        const id = window.setInterval(() => {
          const left = deadlineRef.current - Date.now();
          if (left > 0) {
            setRemainingMs(left);
            return;
          }
          // 结束：切到另一种模式并停住，让用户自己决定什么时候继续下一轮
          const done = modeRef.current;
          setRemainingMs(done === 'focus' ? BREAK_MS : FOCUS_MS);
          setMode(done === 'focus' ? 'break' : 'focus');
          setFinished(done);
          setRunning(false);
        }, 200);
        return () => window.clearInterval(id);
      }, [running]);

      const totalMs = mode === 'focus' ? FOCUS_MS : BREAK_MS;
      const ratio = Math.max(0, Math.min(1, remainingMs / totalMs));
      const totalSeconds = Math.ceil(remainingMs / 1000);
      const minutes = Math.floor(totalSeconds / 60);
      const seconds = totalSeconds % 60;

      const start = () => {
        setFinished(null);
        if (remainingRef.current <= 0) setRemainingMs(totalMs);
        setRunning(true);
      };
      const pause = () => setRunning(false);
      const reset = () => {
        setRunning(false);
        setFinished(null);
        setRemainingMs(totalMs);
      };
      const switchMode = (nextMode) => {
        if (nextMode === mode) return;
        setRunning(false);
        setFinished(null);
        setMode(nextMode);
        setRemainingMs(nextMode === 'focus' ? FOCUS_MS : BREAK_MS);
      };

      // 提示语优先级：刚结束 > 运行中 > 暂停过 > 待机
      let hint = t('pomo.idle');
      if (finished === 'focus') hint = t('pomo.focusDone');
      else if (finished === 'break') hint = t('pomo.breakDone');
      else if (running) hint = t('pomo.running');
      else if (remainingMs < totalMs - 1000) hint = t('pomo.paused');

      const primaryLabel = running
        ? t('pomo.pause')
        : (remainingMs < totalMs - 1000 && remainingMs > 0 ? t('pomo.resume') : t('pomo.start'));
      // 用主题 token 直接给描边上色：换皮肤时圆环跟着换，不需要额外配置
      const arcColor = mode === 'focus'
        ? 'var(--dsw-alias-brand-primary,#4d6bfe)'
        : 'var(--dsw-alias-state-success-primary,#22c55e)';

      return h(Card, {
        title: t('pomo.title'),
        extra: h('span', { className: 'dshwb-chip' }, t('pomo.cycle')),
      },
        h('div', { className: 'dshwb-pomo' },
          h('div', { className: 'dshwb-modes', role: 'group', 'aria-label': t('pomo.title') },
            h('button', {
              type: 'button',
              className: 'dshwb-mode',
              'data-active': mode === 'focus' ? 'true' : 'false',
              onClick: () => switchMode('focus'),
              title: t('pomo.focus'),
              'aria-label': t('pomo.focus'),
              'aria-pressed': mode === 'focus' ? 'true' : 'false',
            }, t('pomo.focus')),
            h('button', {
              type: 'button',
              className: 'dshwb-mode',
              'data-active': mode === 'break' ? 'true' : 'false',
              onClick: () => switchMode('break'),
              title: t('pomo.break'),
              'aria-label': t('pomo.break'),
              'aria-pressed': mode === 'break' ? 'true' : 'false',
            }, t('pomo.break')),
          ),
          h('div', { className: 'dshwb-ring-wrap' },
            h('svg', {
              className: 'dshwb-ring',
              width: RING_SIZE,
              height: RING_SIZE,
              viewBox: '0 0 ' + RING_SIZE + ' ' + RING_SIZE,
              'aria-hidden': true,
            },
              h('circle', {
                className: 'dshwb-ring-track',
                cx: RING_CENTER,
                cy: RING_CENTER,
                r: RING_RADIUS,
                fill: 'none',
                strokeWidth: 9,
              }),
              h('circle', {
                className: 'dshwb-ring-arc',
                cx: RING_CENTER,
                cy: RING_CENTER,
                r: RING_RADIUS,
                fill: 'none',
                strokeWidth: 9,
                strokeLinecap: 'round',
                stroke: arcColor,
                strokeDasharray: RING_CIRCUMFERENCE,
                strokeDashoffset: RING_CIRCUMFERENCE * (1 - ratio),
              }),
            ),
            h('div', { className: 'dshwb-ring-text' },
              h('div', { className: 'dshwb-ring-time' }, pad2(minutes) + ':' + pad2(seconds)),
              h('div', { className: 'dshwb-ring-label' }, t(mode === 'focus' ? 'pomo.focus' : 'pomo.break')),
            ),
          ),
          h('div', { className: 'dshwb-pomo-hint', role: 'status' }, hint),
          h('div', { className: 'dshwb-controls' },
            h('button', {
              type: 'button',
              className: 'dshwb-btn dshwb-btn-primary',
              onClick: running ? pause : start,
              title: primaryLabel,
              'aria-label': primaryLabel,
            }, running ? iconPause(12) : iconPlay(12), h('span', null, primaryLabel)),
            h('button', {
              type: 'button',
              className: 'dshwb-btn',
              onClick: reset,
              title: t('pomo.reset'),
              'aria-label': t('pomo.reset'),
            }, iconReset(12), h('span', null, t('pomo.reset'))),
          ),
        ),
      );
    }

    // ════════════════════════════════════════════════════════════════
    // 11. 便签
    // ════════════════════════════════════════════════════════════════
    function NotesCard({ t }) {
      const [initial] = useState(() => {
        const stored = readStorage(NOTES_KEY);
        return {
          text: typeof stored === 'string' ? stored : '',
          blocked: !storageAvailable(),
        };
      });

      const [text, setText] = useState(initial.text);
      const [status, setStatus] = useState(initial.blocked ? 'blocked' : 'idle');
      const [savedAt, setSavedAt] = useState(0);

      const timerRef = useRef(0);
      const dirtyRef = useRef(false);
      const textRef = useRef(text);
      textRef.current = text;

      /** 真正落盘：只在有脏数据时写，写失败就如实显示「保存失败」。 */
      const persist = useCallback(() => {
        if (timerRef.current) {
          window.clearTimeout(timerRef.current);
          timerRef.current = 0;
        }
        if (!dirtyRef.current) return;
        dirtyRef.current = false;
        const ok = writeStorage(NOTES_KEY, textRef.current);
        setSavedAt(ok ? Date.now() : 0);
        setStatus(ok ? 'saved' : 'blocked');
      }, []);

      useEffect(() => () => {
        // 卸载前把还没落盘的输入写掉：停在 500ms 消抖窗口里的修改否则会丢
        if (timerRef.current) window.clearTimeout(timerRef.current);
        if (dirtyRef.current) {
          dirtyRef.current = false;
          writeStorage(NOTES_KEY, textRef.current);
        }
      }, []);

      const onChange = (event) => {
        const value = event.target.value;
        setText(value);
        dirtyRef.current = true;
        setStatus('saving');
        if (timerRef.current) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
          timerRef.current = 0;
          persist();
        }, 500);
      };

      let saveText = '';
      if (status === 'blocked') saveText = t('notes.saveFailed');
      else if (status === 'saving') saveText = t('notes.saving');
      else if (status === 'saved' && savedAt > 0) saveText = t('notes.saved', { time: formatStamp(savedAt) });

      return h(Card, {
        title: t('notes.title'),
        extra: h('span', { className: 'dshwb-chip' }, t('notes.chars', { n: text.length })),
      },
        h('textarea', {
          className: 'dshwb-textarea',
          value: text,
          onChange,
          placeholder: t('notes.placeholder'),
          spellCheck: false,
          rows: 5,
          'aria-label': t('notes.title'),
        }),
        h('div', { className: 'dshwb-notes-foot' },
          h('span', {
            className: 'dshwb-saved',
            'data-state': status,
            role: 'status',
          }, saveText),
          h('span', { className: 'dshwb-notes-hint' }, t('footer.note')),
        ),
      );
    }

    // ════════════════════════════════════════════════════════════════
    // 12. 每日一言
    // ════════════════════════════════════════════════════════════════
    function QuoteCard({ t, lang }) {
      const isZh = String(lang || '').toLowerCase().startsWith('zh');
      const pool = isZh ? QUOTES_ZH : QUOTES_EN;
      const [index, setIndex] = useState(() => Math.floor(Math.random() * pool.length));

      // 语言切换后 index 可能越界，取模兜底而不是崩掉
      const safeIndex = index % pool.length;
      const next = () => setIndex((previous) => {
        if (pool.length < 2) return previous;
        let candidate = Math.floor(Math.random() * pool.length);
        if (candidate === previous % pool.length) candidate = (candidate + 1) % pool.length;
        return candidate;
      });

      return h(Card, {
        title: t('quote.title'),
        extra: h('span', { className: 'dshwb-chip' }, t('quote.today')),
      },
        h('div', { className: 'dshwb-quote' },
          h('div', { className: 'dshwb-quote-mark', 'aria-hidden': true }, '“'),
          h('p', {
            key: isZh ? 'zh-' + safeIndex : 'en-' + safeIndex,
            className: 'dshwb-quote-text dshwb-fade',
          }, pool[safeIndex]),
          h('div', { className: 'dshwb-quote-foot' },
            h('span', { className: 'dshwb-quote-count' }, (safeIndex + 1) + ' / ' + pool.length),
            h('button', {
              type: 'button',
              className: 'dshwb-btn',
              onClick: next,
              title: t('quote.next'),
              'aria-label': t('quote.next'),
            }, iconRefresh(12), h('span', null, t('quote.next'))),
          ),
        ),
      );
    }

    // ════════════════════════════════════════════════════════════════
    // 13. 主题皮肤（服务来自 theme-pack；不在就整张卡不渲染）
    // ════════════════════════════════════════════════════════════════
    /**
     * 7 个色卡：默认 + 6 套皮肤。
     * 色卡背景直接用服务给的 `preview` / `defaultPreview()`（已经是可用的 CSS background），
     * 本页不提任何皮肤细节，皮肤包升级加皮肤时这里自动多一格。
     */
    function SkinsCard({ t, lang, state }) {
      const isZh = String(lang || '').toLowerCase().startsWith('zh');
      const catalog = readSkinCatalog();
      const cards = [];

      cards.push(h('button', {
        key: 'default',
        type: 'button',
        className: 'dshwb-skin',
        'data-active': state.skinId === null ? 'true' : 'false',
        'aria-pressed': state.skinId === null ? 'true' : 'false',
        title: t('skins.default'),
        onClick: () => applySkin(null),
      },
        h('span', {
          className: 'dshwb-skin-swatch',
          style: catalog.defaultPreview ? { background: catalog.defaultPreview } : undefined,
          'aria-hidden': true,
        }),
        h('span', { className: 'dshwb-skin-label' },
          h('span', { className: 'dshwb-skin-name' }, t('skins.default')),
        ),
        state.skinId === null ? h('span', { className: 'dshwb-skin-check', 'aria-hidden': true }, '\u2713') : null,
      ));

      for (const skin of catalog.skins) {
        const name = skin.name && typeof skin.name === 'object'
          ? (isZh ? skin.name.zh : skin.name.en) || skin.name.zh || skin.id
          : skin.id;
        const active = state.skinId === skin.id;
        cards.push(h('button', {
          key: skin.id,
          type: 'button',
          className: 'dshwb-skin',
          'data-active': active ? 'true' : 'false',
          'aria-pressed': active ? 'true' : 'false',
          title: String(name),
          onClick: () => applySkin(skin.id),
        },
          h('span', {
            className: 'dshwb-skin-swatch',
            style: typeof skin.preview === 'string' && skin.preview ? { background: skin.preview } : undefined,
            'aria-hidden': true,
          }),
          h('span', { className: 'dshwb-skin-label' },
            skin.emoji ? h('span', { className: 'dshwb-skin-emoji', 'aria-hidden': true }, String(skin.emoji)) : null,
            h('span', { className: 'dshwb-skin-name' }, String(name)),
          ),
          active ? h('span', { className: 'dshwb-skin-check', 'aria-hidden': true }, '\u2713') : null,
        ));
      }

      return h(Card, { title: t('skins.title') },
        h('div', { className: 'dshwb-skins' }, cards),
        h('div', { className: 'dshwb-skin-foot' },
          h('span', { className: 'dshwb-skin-foot-label' }, t('skins.ambient')),
          h('button', {
            type: 'button',
            role: 'switch',
            className: 'dshwb-switch',
            'aria-checked': state.ambient ? 'true' : 'false',
            'aria-label': t('skins.ambient'),
            title: state.skinId === null ? t('skins.ambientHint') : t('skins.ambient'),
            disabled: state.skinId === null,
            onClick: () => setSkinAmbient(!state.ambient),
          },
            h('span', {
              className: 'dshwb-switch-track',
              'data-on': state.ambient ? 'true' : 'false',
              'aria-hidden': true,
            }, h('span', { className: 'dshwb-switch-thumb' })),
          ),
        ),
      );
    }

    // ════════════════════════════════════════════════════════════════
    // 14. 账户余额（极简：挂载拉一次 + 手动刷新，不做轮询）
    // ════════════════════════════════════════════════════════════════
    function BalanceCard({ t }) {
      const [state, setState] = useState({ loading: true, data: null, fetchedAt: 0 });
      const aliveRef = useRef(true);
      const inflightRef = useRef(false);
      // 峰谷标签只在渲染时算；用户切回标签页时重算一次（不是定时器）
      const [, bumpPeriod] = useState(0);

      const load = useCallback(async (fresh) => {
        if (inflightRef.current) return;                          // 在途去重：点快了也只打一次
        inflightRef.current = true;
        setState((previous) => ({ ...previous, loading: true }));
        let payload = null;
        const query = fresh ? '?fresh=1' : '';
        for (const endpoint of BALANCE_ENDPOINTS) {
          try {
            const response = await window.fetch(endpoint + query, { cache: 'no-store' });
            const body = await response.json();
            payload = body && typeof body === 'object' ? body : null;
            if (payload && payload.ok) break;                     // 第一个通的就够
          } catch (_error) {
            payload = null;                                       // 网络失败继续试下一个
          }
        }
        inflightRef.current = false;
        if (!aliveRef.current) return;
        if (payload && payload.ok) {
          setState({
            loading: false,
            data: {
              currency: typeof payload.currency === 'string' ? payload.currency : 'CNY',
              total: Number(payload.total),
              granted: Number(payload.granted),
              topped: Number(payload.topped),
            },
            fetchedAt: Date.now(),
          });
        } else {
          // 失败静默：保留上一次成功值，从没成功过就显示 --
          setState((previous) => ({ ...previous, loading: false }));
        }
      }, []);

      useEffect(() => {
        aliveRef.current = true;
        void load(false);
        return () => {
          aliveRef.current = false;
        };
      }, [load]);

      // 跨过峰谷边界时不刷新数据、只重算标签：切回标签页顺手更新
      useEffect(() => {
        const onVisible = () => {
          if (document.visibilityState === 'visible') bumpPeriod((value) => value + 1);
        };
        document.addEventListener('visibilitychange', onVisible);
        return () => document.removeEventListener('visibilitychange', onVisible);
      }, []);

      const data = state.data;
      const amount = data ? formatMoney(data.currency, data.total) : '--';
      const period = pricePeriod(new Date());
      const periodLabel = period === 'peak' ? t('balance.peak') : t('balance.offpeak');
      const updatedText = state.fetchedAt > 0 ? t('balance.updated', { time: formatStamp(state.fetchedAt) }) : t('balance.never');

      return h(Card, {
        title: t('balance.title'),
        extra: h('button', {
          type: 'button',
          className: 'dshwb-icon-btn',
          onClick: () => void load(true),
          title: t('balance.refresh'),
          'aria-label': t('balance.refresh'),
          disabled: state.loading,
          'data-spin': state.loading ? 'true' : 'false',
        }, iconRefresh(14)),
      },
        h('div', { className: 'dshwb-balance' },
          h('div', { className: 'dshwb-balance-value' }, amount),
          h('div', { className: 'dshwb-balance-row' },
            h('span', { className: 'dshwb-balance-tags' },
              h('span', { className: 'dshwb-chip' }, periodLabel),
            ),
            h('span', { className: 'dshwb-balance-time' }, updatedText),
          ),
        ),
      );
    }

    // ════════════════════════════════════════════════════════════════
    // 15. 快捷提示词
    // ════════════════════════════════════════════════════════════════
    function PromptsCard({ t }) {
      const [items, setItems] = useState(() => {
        const stored = readStorage(PROMPTS_KEY);
        const parsed = normalizePrompts(stored);
        if (parsed !== null) return parsed;                       // 空数组也算有效：用户可能就是全删了
        return DEFAULT_PROMPTS.map((text) => ({ id: makePromptId(), text }));
      });
      const [draft, setDraft] = useState('');
      const [notice, setNotice] = useState(null);                 // { kind: 'copied'|'failed'|'duplicate'|'limit'|'storage' }
      const [storageBroken, setStorageBroken] = useState(false);

      const noticeTimer = useRef(0);
      const bufferRef = useRef(null);
      const itemsRef = useRef(items);
      itemsRef.current = items;

      useEffect(() => () => {
        if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
      }, []);

      const flash = useCallback((kind) => {
        setNotice(kind);
        if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
        noticeTimer.current = window.setTimeout(() => {
          noticeTimer.current = 0;
          setNotice(null);
        }, 1600);
      }, []);

      const persist = useCallback((next) => {
        const ok = writeStorage(PROMPTS_KEY, JSON.stringify(next));
        if (!ok) {
          setStorageBroken(true);
          flash('storage');
        } else {
          setStorageBroken(false);
        }
      }, [flash]);

      /**
       * 复制：优先 navigator.clipboard（安全上下文），
       * 局域网 http 下这个 API 往往不存在，于是退回隐藏 textarea + execCommand。
       * 两条路都失败才提示「复制失败」，不假装成功。
       */
      const copyPrompt = useCallback(async (text) => {
        let ok = false;
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(text);
            ok = true;
          }
        } catch (_error) {
          ok = false;
        }
        if (!ok) {
          try {
            const buffer = bufferRef.current;
            if (buffer) {
              const active = document.activeElement;
              buffer.value = text;
              buffer.focus();
              buffer.select();
              ok = document.execCommand('copy');
              buffer.blur();
              if (active && typeof active.focus === 'function') active.focus();
            }
          } catch (_error) {
            ok = false;
          }
        }
        flash(ok ? 'copied' : 'failed');
      }, [flash]);

      const addPrompt = () => {
        const text = draft.trim().slice(0, PROMPT_MAX_LEN);
        if (!text) return;
        const current = itemsRef.current;
        if (current.some((item) => item.text.toLowerCase() === text.toLowerCase())) {
          flash('duplicate');
          return;
        }
        if (current.length >= MAX_PROMPTS) {
          flash('limit');
          return;
        }
        const next = [...current, { id: makePromptId(), text }];
        setItems(next);
        setDraft('');
        persist(next);
      };

      const removePrompt = (id) => {
        const next = itemsRef.current.filter((item) => item.id !== id);
        setItems(next);
        persist(next);
      };

      const onDraftKeyDown = (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          addPrompt();
        }
      };

      const noticeText = notice === 'copied' ? t('prompts.copied')
        : notice === 'failed' ? t('prompts.copyFailed')
          : notice === 'duplicate' ? t('prompts.duplicate')
            : notice === 'limit' ? t('prompts.limit')
              : notice === 'storage' || storageBroken ? t('prompts.saveFailed')
                : '';

      return h(Card, {
        title: t('prompts.title'),
        extra: h('span', { className: 'dshwb-chip' }, String(items.length) + ' / ' + MAX_PROMPTS),
      },
        items.length === 0
          ? h('div', { className: 'dshwb-prompts-empty' }, t('prompts.empty'))
          : h('div', { className: 'dshwb-prompts' }, items.map((item) => h('span', { className: 'dshwb-prompt', key: item.id },
            h('button', {
              type: 'button',
              className: 'dshwb-prompt-text',
              onClick: () => void copyPrompt(item.text),
              title: item.text,
              'aria-label': item.text + '，' + t('prompts.copyHint'),
            }, item.text),
            h('button', {
              type: 'button',
              className: 'dshwb-prompt-del',
              onClick: () => removePrompt(item.id),
              title: t('prompts.delete'),
              'aria-label': t('prompts.delete'),
            }, '\u00D7'),
          ))),
        // 复制兜底用的隐藏缓冲：放在卡片自己的 DOM 里，不碰 document.body
        h('textarea', {
          ref: bufferRef,
          className: 'dshwb-copy-buffer',
          'aria-hidden': true,
          tabIndex: -1,
          readOnly: true,
        }),
        h('div', { className: 'dshwb-prompt-form' },
          h('input', {
            className: 'dshwb-input',
            type: 'text',
            value: draft,
            maxLength: PROMPT_MAX_LEN,
            placeholder: t('prompts.placeholder'),
            'aria-label': t('prompts.placeholder'),
            onChange: (event) => setDraft(event.target.value),
            onKeyDown: onDraftKeyDown,
          }),
          h('button', {
            type: 'button',
            className: 'dshwb-btn',
            onClick: addPrompt,
            title: t('prompts.add'),
            'aria-label': t('prompts.add'),
            disabled: draft.trim().length === 0 || items.length >= MAX_PROMPTS,
          }, t('prompts.add')),
        ),
        noticeText
          ? h('div', {
            className: 'dshwb-inline-note',
            'data-kind': notice === 'copied' ? 'ok' : 'warn',
            role: 'status',
          }, noticeText)
          : null,
      );
    }

    // ════════════════════════════════════════════════════════════════
    // ════════════════════════════════════════════════════════════════
    // 15.5 系统脉搏卡片（对接 @local/dsh-sys-pulse 的 /api/sys-pulse）
    // ════════════════════════════════════════════════════════════════
    function fmtPulseBytes(bytes) {
      if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return '--';
      const gb = bytes / (1024 * 1024 * 1024);
      if (gb >= 1) return gb.toFixed(2) + ' GB';
      return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    }

    function fmtPulseUptime(sec) {
      if (typeof sec !== 'number' || !Number.isFinite(sec)) return '--';
      const hrs = Math.floor(sec / 3600);
      const mins = Math.floor((sec % 3600) / 60);
      const s = sec % 60;
      if (hrs > 0) return hrs + 'h ' + mins + 'm';
      if (mins > 0) return mins + 'm ' + s + 's';
      return s + 's';
    }

    function readPulseRendererMem() {
      const mem = typeof performance !== 'undefined' ? performance.memory : undefined;
      if (!mem) return null;
      const pct = mem.jsHeapSizeLimit > 0 ? (mem.usedJSHeapSize / mem.jsHeapSizeLimit) * 100 : 0;
      return {
        used: mem.usedJSHeapSize,
        total: mem.totalJSHeapSize,
        limit: mem.jsHeapSizeLimit,
        percent: Number(pct.toFixed(1)),
      };
    }

    function SysPulseBar({ percent }) {
      const safe = Math.max(0, Math.min(100, Number(percent) || 0));
      const level = safe >= 80 ? 'danger' : safe >= 60 ? 'warn' : 'ok';
      return h('div', { className: 'dshwb-pulse-bar' },
        h('div', { className: 'dshwb-pulse-fill', 'data-level': level, style: { width: safe + '%' } }),
      );
    }

    function SysPulseCard() {
      const [hostData, setHostData] = useState(null);
      const [rendererMem, setRendererMem] = useState(readPulseRendererMem);
      const [paused, setPaused] = useState(false);
      const [error, setError] = useState(null);

      const refresh = useCallback(async () => {
        setRendererMem(readPulseRendererMem());
        try {
          const res = await fetch('/api/sys-pulse', { cache: 'no-store' });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const json = await res.json();
          setHostData(json);
          setError(null);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }, []);

      useEffect(() => {
        refresh();
        if (paused) return;
        const timer = setInterval(() => {
          if (typeof document === 'undefined' || document.visibilityState === 'visible') {
            refresh();
          }
        }, 3000);
        return () => clearInterval(timer);
      }, [paused, refresh]);

      const extra = h('div', { className: 'dshwb-pulse-actions' },
        h('button', {
          type: 'button',
          className: 'dshwb-btn',
          onClick: () => setPaused((v) => !v),
        }, paused ? '继续' : '暂停'),
        h('button', {
          type: 'button',
          className: 'dshwb-btn',
          onClick: refresh,
        }, '刷新'),
      );

      const item = (label, value, sub, pct) => h('div', { className: 'dshwb-pulse-item' },
        h('div', { className: 'dshwb-pulse-label' }, label),
        h('div', { className: 'dshwb-pulse-val' }, value),
        h('div', { className: 'dshwb-pulse-sub' }, sub),
        pct !== undefined ? h(SysPulseBar, { percent: pct }) : null,
      );

      return h(Card, { title: '系统脉搏 · Sys Pulse', extra },
        error
          ? h('div', { className: 'dshwb-pulse-warn' }, '宿主接口暂不可用（' + error + '），当前仅展示渲染进程 V8 堆内存')
          : null,
        h('div', { className: 'dshwb-pulse-grid' },
          item(
            'Renderer V8 堆内存',
            rendererMem ? fmtPulseBytes(rendererMem.used) : '--',
            rendererMem ? '红线 ' + fmtPulseBytes(rendererMem.limit) + ' (' + rendererMem.percent + '%)' : '不可用',
            rendererMem ? rendererMem.percent : 0,
          ),
          item(
            '系统 CPU',
            hostData ? hostData.cpu.percent + '%' : '--',
            hostData ? hostData.cpu.cores + ' 核' : '等待宿主数据',
            hostData ? hostData.cpu.percent : 0,
          ),
          item(
            '系统物理内存',
            hostData ? fmtPulseBytes(hostData.systemMemory.usedBytes) : '--',
            hostData ? '总计 ' + fmtPulseBytes(hostData.systemMemory.totalBytes) + ' (' + hostData.systemMemory.percent + '%)' : '等待宿主数据',
            hostData ? hostData.systemMemory.percent : 0,
          ),
          item(
            'DSH Host 进程',
            hostData ? fmtPulseBytes(hostData.hostProcess.rssBytes) : '--',
            hostData ? 'Heap ' + fmtPulseBytes(hostData.hostProcess.heapUsedBytes) + ' · ' + fmtPulseUptime(hostData.hostProcess.uptimeSec) : '等待宿主数据',
          ),
        ),
      );
    }

    // 16. 主页面
    // ════════════════════════════════════════════════════════════════
    /**
     * 主面板根组件。
     * 注册时写了 `locale: NS`，所以框架自动注入 `t`；
     * `inject` 额外给了两样东西：
     *   · sources —— 会话/工作区列表的 ObservableSnapshot，自己订阅、自己清
     *   · services —— 布局跳转 / 打开会话
     * 皮肤服务不在这里 inject：它可能被停用，交由 useSkins 运行时等待。
     */
    function WorkbenchPage(props) {
      const t = typeof props.t === 'function' ? props.t : ((key) => key);
      const services = props.services && typeof props.services === 'object' ? props.services : {};
      const sources = props.sources && typeof props.sources === 'object' ? props.sources : {};

      const sessions = useSource(sources.sessions, EMPTY_SESSIONS);
      const workspaces = useSource(sources.workspaces, EMPTY_WORKSPACES);
      const lang = useActiveLang(props.localeFace, 'zh');
      const skins = useSkins();
      const available = Boolean(sources.sessions);

      // 「刷新时间」= 重挂头图，让时钟立刻以此刻为起点重新读秒
      const [clockNonce, setClockNonce] = useState(0);
      const refreshClock = useCallback(() => setClockNonce((value) => value + 1), []);

      const backToChat = () => safeCall(() => {
        if (services.layout && typeof services.layout.selectPanel === 'function') services.layout.selectPanel(null);
      });

      // 分组：概览/提示词 + 专注 → 外观/余额 → 记录
      const firstRow = h('div', { className: 'dshwb-split' },
        h('div', { className: 'dshwb-col' },
          h(SessionsCard, { t, sessions, workspaces, uiWorkspace: services.uiWorkspace, available }),
          h(PromptsCard, { t }),
        ),
        h('div', { className: 'dshwb-col' },
          h(PomodoroCard, { t }),
        ),
      );
      // 皮肤服务缺失时整张卡不渲染，余额卡顺势占满整行
      const secondRow = skins.available
        ? h('div', { className: 'dshwb-split' },
          h(SkinsCard, { t, lang, state: skins }),
          h(BalanceCard, { t }),
        )
        : h('div', { className: 'dshwb-split dshwb-split-wide' }, h(BalanceCard, { t }));
      const thirdRow = h('div', { className: 'dshwb-split' },
        h(NotesCard, { t }),
        h(QuoteCard, { t, lang }),
      );
      const pulseRow = h('div', { className: 'dshwb-split dshwb-split-wide' },
        h(SysPulseCard, null),
      );

      return h('main', { className: 'dshwb-root', 'data-dsh-workbench': '' },
        h('div', { className: 'dshwb-page' },
          h(Hero, { key: 'hero-' + clockNonce, t, lang, onBack: backToChat }),
          h(QuickActions, { t, services, onClockRefresh: refreshClock }),
          firstRow,
          secondRow,
          pulseRow,
          thirdRow,
        ),
      );
    }

    // ════════════════════════════════════════════════════════════════
    // 17. 样式
    // ════════════════════════════════════════════════════════════════
    /**
     * 极简视觉：只用 token + 细边框 + 小圆角，不写渐变按钮/发光边框。
     * 所有类名以 dshwb- 开头，只作用于本插件的节点，不碰别的插件。
     */
    const CSS = `
.dshwb-root{
  --dshwb-ink:var(--dsw-alias-label-primary,#e8eaed);
  --dshwb-dim:var(--dsw-alias-label-secondary,#9aa0aa);
  --dshwb-line:var(--dsw-alias-border-l1,rgba(255,255,255,.10));
  --dshwb-line-strong:var(--dsw-alias-border-l2,rgba(255,255,255,.18));
  --dshwb-brand:var(--dsw-alias-brand-primary,#4d6bfe);
  --dshwb-brand-hover:var(--dsw-alias-button-primary-hover,var(--dsw-alias-brand-primary,#4d6bfe));
  --dshwb-on-brand:var(--dsw-alias-label-primary-foreground,#fff);
  --dshwb-surface:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.05));
  --dshwb-surface-strong:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2,rgba(255,255,255,.08)));
  flex:1 1 auto;
  height:100%;
  max-height:100dvh;
  min-height:0;
  min-width:0;
  overflow-y:auto;
  overflow-x:hidden;
  overscroll-behavior-y:contain;
  color:var(--dshwb-ink);
  background:var(--dsw-alias-bg-base,transparent);
  scrollbar-width:thin;
  -webkit-overflow-scrolling:touch;
}
.dshwb-root *{box-sizing:border-box}
.dshwb-root :is(button,input,textarea):focus-visible{
  outline:2px solid var(--dsw-focus-ring-color,var(--dshwb-brand));
  outline-offset:2px;
}
.dshwb-page{
  width:100%;
  max-width:1080px;
  margin:0 auto;
  padding:28px 28px calc(44px + env(safe-area-inset-bottom,0px));
  display:flex;
  flex-direction:column;
  gap:16px;
}

/* ── 卡片：全站统一一种壳 ─────────────────────────────────────── */
.dshwb-card{
  position:relative;
  min-width:0;
  padding:16px 18px 18px;
  border-radius:14px;
  border:1px solid var(--dshwb-line);
  background:var(--dsw-alias-bg-layer-1,#1b1c1f);
  box-shadow:0 1px 2px rgba(0,0,0,.05);
}
.dshwb-card-head{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:12px;
  margin-bottom:14px;
}
.dshwb-card-title{
  display:flex;
  align-items:center;
  gap:8px;
  margin:0;
  font-size:13px;
  font-weight:600;
  letter-spacing:.4px;
  color:var(--dshwb-ink);
}
.dshwb-card-title::before{
  content:"";
  width:3px;
  height:12px;
  border-radius:2px;
  background:var(--dshwb-brand);
  flex:none;
}
.dshwb-card-extra{display:flex;align-items:center;gap:8px;flex:none}
.dshwb-chip{
  display:inline-flex;
  align-items:center;
  height:20px;
  padding:0 8px;
  border-radius:999px;
  background:var(--dshwb-surface);
  border:1px solid var(--dshwb-line);
  color:var(--dshwb-dim);
  font-size:10px;
  letter-spacing:.3px;
  white-space:nowrap;
}

/* ── 头图：一张普通卡片，只留左侧 3px 品牌色 ────────────────── */
.dshwb-hero{
  position:relative;
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:24px;
  flex-wrap:wrap;
  padding:20px 22px 20px 26px;
  border-radius:14px;
  border:1px solid var(--dshwb-line);
  background:var(--dsw-alias-bg-layer-1,#1b1c1f);
}
.dshwb-hero-bar{
  position:absolute;
  left:0;
  top:20px;
  bottom:20px;
  width:3px;
  border-radius:0 3px 3px 0;
  background:var(--dshwb-brand);
}
.dshwb-hero-left{min-width:0}
.dshwb-hero-title{
  margin:0;
  font-size:26px;
  font-weight:600;
  line-height:1.25;
  letter-spacing:.2px;
  color:var(--dshwb-ink);
}
.dshwb-hero-sub{
  margin:6px 0 0;
  max-width:46ch;
  font-size:12.5px;
  line-height:1.6;
  color:var(--dshwb-dim);
}
.dshwb-hero-right{
  display:flex;
  flex-direction:column;
  align-items:flex-end;
  gap:4px;
  flex:none;
}
.dshwb-clock{
  font-size:38px;
  font-weight:600;
  line-height:1.05;
  letter-spacing:.5px;
  font-variant-numeric:tabular-nums;
  color:var(--dshwb-ink);
}
.dshwb-date{
  font-size:12px;
  color:var(--dshwb-dim);
  font-variant-numeric:tabular-nums;
}
.dshwb-hero-back{margin-top:8px}

/* ── 快捷操作 ─────────────────────────────────────────────────── */
.dshwb-quick{
  display:grid;
  grid-template-columns:repeat(auto-fit,minmax(150px,1fr));
  gap:10px;
}
.dshwb-quick-tile{
  display:flex;
  align-items:center;
  gap:10px;
  min-width:0;
  padding:10px 12px;
  border-radius:10px;
  border:1px solid var(--dshwb-line);
  background:var(--dshwb-surface);
  color:var(--dshwb-ink);
  font:inherit;
  text-align:left;
  cursor:pointer;
  transition:border-color .15s ease,transform .15s ease;
}
.dshwb-quick-tile:hover{
  border-color:var(--dshwb-line-strong);
  transform:translateY(-1px);
}
.dshwb-quick-icon{
  display:grid;
  place-items:center;
  width:24px;
  height:24px;
  flex:none;
  color:var(--dshwb-brand);
}
.dshwb-quick-body{display:flex;flex-direction:column;gap:1px;min-width:0}
.dshwb-quick-title{
  font-size:12.5px;
  font-weight:600;
  line-height:1.3;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.dshwb-quick-desc{
  font-size:10.5px;
  line-height:1.4;
  color:var(--dshwb-dim);
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}

/* ── 两列布局 ─────────────────────────────────────────────────── */
.dshwb-split{
  display:grid;
  grid-template-columns:minmax(0,1.08fr) minmax(0,.92fr);
  gap:16px;
  align-items:start;
}
/* 皮肤服务缺失时余额卡独占整行：不能让它在两列网格里只占左半边 */
.dshwb-split-wide{grid-template-columns:minmax(0,1fr)}
.dshwb-col{display:flex;flex-direction:column;gap:16px;min-width:0}

/* ── 会话概览 ─────────────────────────────────────────────────── */
.dshwb-stats{
  display:grid;
  grid-template-columns:repeat(3,minmax(0,1fr));
  gap:8px;
  margin-bottom:14px;
}
.dshwb-stat{
  min-width:0;
  padding:9px 11px;
  border-radius:10px;
  border:1px solid var(--dshwb-line);
  background:var(--dshwb-surface);
}
.dshwb-stat-value{
  font-size:18px;
  font-weight:600;
  line-height:1.15;
  font-variant-numeric:tabular-nums;
}
.dshwb-stat-value-live{color:var(--dsw-alias-state-success-primary,#22c55e)}
.dshwb-stat-label{
  margin-top:2px;
  font-size:10.5px;
  letter-spacing:.3px;
  color:var(--dshwb-dim);
}
.dshwb-recent-label{
  margin:0 0 4px 2px;
  font-size:10.5px;
  letter-spacing:.4px;
  color:var(--dshwb-dim);
}
.dshwb-sessions{
  display:flex;
  flex-direction:column;
  gap:2px;
  margin:0;
  padding:0;
  list-style:none;
}
.dshwb-session-item{margin:0;padding:0}
.dshwb-session{
  display:flex;
  align-items:center;
  gap:10px;
  width:100%;
  padding:8px;
  border-radius:8px;
  border:1px solid transparent;
  background:transparent;
  color:inherit;
  font:inherit;
  text-align:left;
  cursor:pointer;
  transition:background .15s ease,border-color .15s ease;
}
.dshwb-session:hover{
  background:var(--dshwb-surface);
  border-color:var(--dshwb-line);
}
.dshwb-session-dot{
  width:6px;
  height:6px;
  flex:none;
  border-radius:50%;
  background:var(--dshwb-dim);
  opacity:.5;
}
.dshwb-session-dot-live{
  background:var(--dsw-alias-state-success-primary,#22c55e);
  opacity:1;
}
.dshwb-session-body{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:1px}
.dshwb-session-title{
  font-size:12.5px;
  font-weight:500;
  line-height:1.35;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.dshwb-session-meta{
  font-size:10.5px;
  color:var(--dshwb-dim);
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.dshwb-session-time{
  flex:none;
  font-size:10.5px;
  color:var(--dshwb-dim);
  font-variant-numeric:tabular-nums;
}
.dshwb-more{
  margin-top:8px;
  font-size:10.5px;
  color:var(--dshwb-dim);
}
.dshwb-inline-warn{
  margin-top:10px;
  padding:7px 10px;
  border-radius:8px;
  border:1px solid var(--dshwb-line-strong);
  color:var(--dsw-alias-state-error-primary,#ef4444);
  font-size:11px;
}
.dshwb-empty{
  display:flex;
  flex-direction:column;
  align-items:center;
  gap:8px;
  padding:22px 12px;
  text-align:center;
  color:var(--dshwb-dim);
}
.dshwb-empty-icon{
  display:grid;
  place-items:center;
  width:42px;
  height:42px;
  border-radius:12px;
  color:var(--dshwb-dim);
  background:var(--dshwb-surface);
  border:1px solid var(--dshwb-line);
}
.dshwb-empty-title{font-size:12.5px;font-weight:500;color:var(--dshwb-ink)}
.dshwb-empty-hint{font-size:11px;line-height:1.6;max-width:32ch}
.dshwb-loading{
  display:flex;
  align-items:center;
  justify-content:center;
  gap:9px;
  padding:26px 12px;
  font-size:12px;
  color:var(--dshwb-dim);
}
.dshwb-loader{
  width:14px;
  height:14px;
  border-radius:50%;
  border:2px solid var(--dshwb-line-strong);
  border-top-color:var(--dshwb-brand);
  animation:dshwb-spin .8s linear infinite;
}

/* ── 番茄钟 ───────────────────────────────────────────────────── */
.dshwb-pomo{display:flex;flex-direction:column;align-items:center;gap:12px}
.dshwb-modes{
  display:inline-flex;
  gap:2px;
  padding:2px;
  border-radius:999px;
  border:1px solid var(--dshwb-line);
  background:var(--dshwb-surface);
}
.dshwb-mode{
  height:24px;
  padding:0 14px;
  border-radius:999px;
  border:none;
  background:transparent;
  color:var(--dshwb-dim);
  font:inherit;
  font-size:11.5px;
  font-weight:500;
  cursor:pointer;
  transition:background .15s ease,color .15s ease;
}
.dshwb-mode[data-active="true"]{
  background:var(--dsw-alias-button-primary-fill,var(--dshwb-brand));
  color:var(--dshwb-on-brand);
}
.dshwb-ring-wrap{position:relative;width:168px;height:168px;flex:none}
.dshwb-ring{display:block;transform:rotate(-90deg)}
.dshwb-ring-track{stroke:var(--dshwb-line-strong)}
.dshwb-ring-arc{transition:stroke-dashoffset .22s linear,stroke .3s ease}
.dshwb-ring-text{
  position:absolute;
  inset:0;
  display:flex;
  flex-direction:column;
  align-items:center;
  justify-content:center;
  gap:3px;
  pointer-events:none;
}
.dshwb-ring-time{
  font-size:27px;
  font-weight:600;
  line-height:1;
  letter-spacing:.5px;
  font-variant-numeric:tabular-nums;
}
.dshwb-ring-label{
  font-size:10.5px;
  letter-spacing:1px;
  color:var(--dshwb-dim);
}
.dshwb-pomo-hint{
  min-height:18px;
  font-size:11.5px;
  line-height:1.6;
  text-align:center;
  color:var(--dshwb-dim);
}
.dshwb-controls{display:flex;gap:8px;flex-wrap:wrap;justify-content:center}

/* ── 按钮 ─────────────────────────────────────────────────────── */
.dshwb-btn{
  display:inline-flex;
  align-items:center;
  justify-content:center;
  gap:6px;
  height:30px;
  padding:0 12px;
  border-radius:8px;
  border:1px solid var(--dshwb-line);
  background:var(--dshwb-surface);
  color:var(--dshwb-ink);
  font:inherit;
  font-size:12px;
  font-weight:500;
  cursor:pointer;
  transition:background .15s ease,border-color .15s ease,color .15s ease;
}
.dshwb-btn:hover:not(:disabled){
  border-color:var(--dshwb-line-strong);
  background:var(--dshwb-surface-strong);
}
.dshwb-btn:disabled{opacity:.5;cursor:not-allowed}
.dshwb-btn-primary{
  background:var(--dsw-alias-button-primary-fill,var(--dshwb-brand));
  border-color:transparent;
  color:var(--dshwb-on-brand);
}
.dshwb-btn-primary:hover:not(:disabled){
  background:var(--dshwb-brand-hover);
  border-color:transparent;
}
.dshwb-icon-btn{
  display:inline-grid;
  place-items:center;
  width:26px;
  height:26px;
  flex:none;
  padding:0;
  border-radius:8px;
  border:1px solid var(--dshwb-line);
  background:transparent;
  color:var(--dshwb-dim);
  cursor:pointer;
  transition:background .15s ease,color .15s ease,border-color .15s ease;
}
.dshwb-icon-btn:hover:not(:disabled){
  background:var(--dshwb-surface);
  border-color:var(--dshwb-line-strong);
  color:var(--dshwb-ink);
}
.dshwb-icon-btn:disabled{cursor:default;opacity:.6}
.dshwb-icon-btn[data-spin="true"] svg{animation:dshwb-spin .8s linear infinite}

/* ── 主题皮肤 ─────────────────────────────────────────────────── */
.dshwb-skins{
  display:grid;
  grid-template-columns:repeat(3,minmax(0,1fr));
  gap:8px;
}
.dshwb-skin{
  position:relative;
  display:flex;
  flex-direction:column;
  gap:6px;
  min-width:0;
  padding:6px;
  border-radius:10px;
  border:1px solid var(--dshwb-line);
  background:transparent;
  color:var(--dshwb-ink);
  font:inherit;
  cursor:pointer;
  transition:border-color .15s ease,background .15s ease;
}
.dshwb-skin:hover{
  border-color:var(--dshwb-line-strong);
  background:var(--dshwb-surface);
}
.dshwb-skin[data-active="true"]{border-color:var(--dshwb-brand)}
.dshwb-skin-swatch{
  display:block;
  height:50px;
  border-radius:7px;
  border:1px solid var(--dshwb-line);
  background-color:var(--dshwb-surface);
  background-size:cover;
  background-position:center;
}
.dshwb-skin-label{
  display:flex;
  align-items:center;
  gap:4px;
  min-width:0;
  padding:0 1px;
}
.dshwb-skin-emoji{font-size:11px;line-height:1;flex:none}
.dshwb-skin-name{
  font-size:11px;
  line-height:1.3;
  font-weight:500;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
}
.dshwb-skin-check{
  position:absolute;
  top:10px;
  right:10px;
  display:grid;
  place-items:center;
  width:16px;
  height:16px;
  border-radius:50%;
  background:var(--dshwb-brand);
  color:var(--dshwb-on-brand);
  font-size:9px;
  line-height:1;
  pointer-events:none;
}
.dshwb-skin-foot{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:10px;
  margin-top:14px;
  padding-top:12px;
  border-top:1px solid var(--dshwb-line);
}
.dshwb-skin-foot-label{font-size:11.5px;color:var(--dshwb-dim)}
.dshwb-switch{
  display:inline-flex;
  align-items:center;
  padding:0;
  border:0;
  background:transparent;
  cursor:pointer;
}
.dshwb-switch:disabled{cursor:not-allowed;opacity:.45}
.dshwb-switch-track{
  position:relative;
  display:block;
  width:34px;
  height:18px;
  border-radius:999px;
  background:var(--dshwb-surface-strong);
  border:1px solid var(--dshwb-line-strong);
  transition:background .15s ease,border-color .15s ease;
}
.dshwb-switch-track[data-on="true"]{
  background:var(--dshwb-brand);
  border-color:var(--dshwb-brand);
}
.dshwb-switch-thumb{
  position:absolute;
  top:2px;
  left:2px;
  width:12px;
  height:12px;
  border-radius:50%;
  background:var(--dshwb-dim);
  transition:transform .15s ease,background .15s ease;
}
.dshwb-switch-track[data-on="true"] .dshwb-switch-thumb{
  transform:translateX(16px);
  background:var(--dshwb-on-brand);
}

/* ── 账户余额 ─────────────────────────────────────────────────── */
.dshwb-balance{display:flex;flex-direction:column;gap:10px}
.dshwb-balance-value{
  font-size:30px;
  font-weight:600;
  line-height:1.1;
  letter-spacing:.3px;
  font-variant-numeric:tabular-nums;
}
.dshwb-balance-row{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:10px;
  font-size:10.5px;
  color:var(--dshwb-dim);
}
.dshwb-balance-tags{display:flex;align-items:center;gap:8px}
.dshwb-balance-time{font-variant-numeric:tabular-nums}

/* ── 快捷提示词 ───────────────────────────────────────────────── */
.dshwb-prompts{display:flex;flex-wrap:wrap;gap:8px}
.dshwb-prompts-empty{font-size:11.5px;color:var(--dshwb-dim);padding:2px 0 4px}
.dshwb-prompt{
  display:inline-flex;
  align-items:center;
  max-width:100%;
  height:30px;
  padding:0 4px 0 10px;
  border-radius:999px;
  border:1px solid var(--dshwb-line);
  background:var(--dshwb-surface);
  transition:border-color .15s ease;
}
.dshwb-prompt:hover{border-color:var(--dshwb-line-strong)}
.dshwb-prompt-text{
  max-width:100%;
  padding:0;
  border:0;
  background:transparent;
  color:var(--dshwb-ink);
  font:inherit;
  font-size:12px;
  line-height:1;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis;
  cursor:pointer;
}
.dshwb-prompt-del{
  display:grid;
  place-items:center;
  width:20px;
  height:20px;
  flex:none;
  margin-left:4px;
  padding:0;
  border:0;
  border-radius:50%;
  background:transparent;
  color:var(--dshwb-dim);
  font:inherit;
  font-size:13px;
  line-height:1;
  cursor:pointer;
  opacity:0;
  transition:opacity .15s ease,background .15s ease,color .15s ease;
}
.dshwb-prompt:hover .dshwb-prompt-del,
.dshwb-prompt:focus-within .dshwb-prompt-del{opacity:1}
.dshwb-prompt-del:hover{background:var(--dshwb-surface-strong);color:var(--dshwb-ink)}
@media (hover:none){.dshwb-prompt-del{opacity:.7}}
.dshwb-prompt-form{display:flex;gap:8px;margin-top:12px}
.dshwb-input{
  flex:1 1 auto;
  min-width:0;
  height:30px;
  padding:0 10px;
  border-radius:8px;
  border:1px solid var(--dshwb-line);
  background:var(--dshwb-surface);
  color:var(--dshwb-ink);
  font:inherit;
  font-size:12px;
  outline:none;
  transition:border-color .15s ease;
}
.dshwb-input::placeholder{color:var(--dshwb-dim)}
.dshwb-input:focus{border-color:var(--dshwb-brand)}
.dshwb-copy-buffer{
  position:fixed;
  left:-9999px;
  top:0;
  width:1px;
  height:1px;
  opacity:0;
  pointer-events:none;
}
.dshwb-inline-note{
  margin-top:10px;
  font-size:11px;
  line-height:1.5;
  color:var(--dshwb-dim);
}
.dshwb-inline-note[data-kind="ok"]{color:var(--dsw-alias-state-success-primary,#22c55e)}
.dshwb-inline-note[data-kind="warn"]{color:var(--dsw-alias-state-warn-primary,#f59e0b)}

/* ── 便签 ─────────────────────────────────────────────────────── */
.dshwb-textarea{
  width:100%;
  min-height:126px;
  resize:vertical;
  padding:11px 12px;
  border-radius:10px;
  border:1px solid var(--dshwb-line);
  background:var(--dshwb-surface);
  color:var(--dshwb-ink);
  font:inherit;
  font-size:12.5px;
  line-height:1.7;
  outline:none;
  transition:border-color .15s ease;
}
.dshwb-textarea::placeholder{color:var(--dshwb-dim)}
.dshwb-textarea:focus{border-color:var(--dshwb-brand)}
.dshwb-notes-foot{
  display:flex;
  align-items:flex-start;
  justify-content:space-between;
  gap:10px;
  margin-top:8px;
  font-size:10.5px;
  line-height:1.5;
  color:var(--dshwb-dim);
}
.dshwb-saved[data-state="saved"]{color:var(--dsw-alias-state-success-primary,#22c55e)}
.dshwb-saved[data-state="blocked"]{color:var(--dsw-alias-state-error-primary,#ef4444)}
.dshwb-notes-hint{text-align:right;opacity:.85}

/* ── 每日一言 ─────────────────────────────────────────────────── */
.dshwb-quote{display:flex;flex-direction:column;gap:8px}
.dshwb-quote-mark{
  font-family:Georgia,"Times New Roman",serif;
  font-size:30px;
  line-height:.85;
  color:var(--dshwb-brand);
  opacity:.55;
}
.dshwb-quote-text{
  margin:0;
  min-height:46px;
  font-size:14px;
  font-weight:400;
  line-height:1.75;
  letter-spacing:.2px;
}
.dshwb-quote-foot{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:10px;
}
.dshwb-quote-count{
  font-size:10.5px;
  color:var(--dshwb-dim);
  font-variant-numeric:tabular-nums;
}

/* ── 动效：只保留必要的两个 ───────────────────────────────────── */
@keyframes dshwb-spin{from{transform:rotate(0)}to{transform:rotate(360deg)}}
@keyframes dshwb-fade{
  from{opacity:0;transform:translateY(3px)}
  to{opacity:1;transform:none}
}
.dshwb-spin{animation:dshwb-spin .6s ease}
.dshwb-fade{animation:dshwb-fade .3s ease both}

/* ── 窄屏：两列 → 一列 ────────────────────────────────────────── */
@media (max-width:900px){
  .dshwb-split{grid-template-columns:minmax(0,1fr)}
  /* 皮肤卡变成整行宽之后，色卡也跟着长高一点，别显得又扁又长 */
  .dshwb-skin-swatch{height:64px}
}
@media (max-width:640px){
  .dshwb-page{padding:20px 14px calc(36px + env(safe-area-inset-bottom,0px))}
  .dshwb-hero{padding:18px 16px 18px 22px}
  .dshwb-hero-right{align-items:flex-start}
  .dshwb-hero-title{font-size:22px}
  .dshwb-clock{font-size:30px}
  .dshwb-skins{grid-template-columns:repeat(2,minmax(0,1fr))}
  .dshwb-quick{grid-template-columns:repeat(2,minmax(0,1fr))}
  .dshwb-stats{gap:6px}
  .dshwb-stat{padding:8px 9px}
  .dshwb-stat-value{font-size:16px}
  .dshwb-card{padding:14px 14px 16px}
  .dshwb-notes-foot{flex-direction:column;align-items:flex-start}
  .dshwb-notes-hint{text-align:left}
}

/* ── 尊重「减少动态效果」 ─────────────────────────────────────── */
@media (prefers-reduced-motion:reduce){
  .dshwb-fade,
  .dshwb-loader,
  .dshwb-icon-btn[data-spin="true"] svg,
  .dshwb-spin{animation:none}
  .dshwb-quick-tile,
  .dshwb-session,
  .dshwb-btn,
  .dshwb-skin,
  .dshwb-prompt,
  .dshwb-prompt-del,
  .dshwb-switch-track,
  .dshwb-switch-thumb,
  .dshwb-ring-arc,
  .dshwb-textarea,
  .dshwb-input,
  .dshwb-icon-btn{transition:none}
  .dshwb-quick-tile:hover{transform:none}
}
.dshwb-pulse-actions{display:flex;gap:6px}
.dshwb-pulse-warn{margin-bottom:10px;padding:8px 10px;border-radius:8px;font-size:12px;color:#f5a623;background:rgba(245,166,35,.10)}
.dshwb-pulse-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px}
.dshwb-pulse-item{padding:10px 12px;border-radius:8px;border:1px solid var(--dshwb-line);background:var(--dshwb-surface)}
.dshwb-pulse-label{font-size:11px;color:var(--dshwb-dim);margin-bottom:4px}
.dshwb-pulse-val{font-size:18px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--dshwb-ink)}
.dshwb-pulse-sub{font-size:11px;color:var(--dshwb-dim);margin-top:3px;font-variant-numeric:tabular-nums}
.dshwb-pulse-bar{width:100%;height:5px;border-radius:999px;background:var(--dshwb-line);overflow:hidden;margin-top:8px}
.dshwb-pulse-fill{height:100%;border-radius:999px;background:var(--dshwb-brand);transition:width .3s ease}
.dshwb-pulse-fill[data-level="warn"]{background:#f5a623}
.dshwb-pulse-fill[data-level="danger"]{background:#e5484d}
`;

    /** 注入样式：同 id 只留一份，返回的 disposer 由 ctx.effect 在卸载时调用。 */
    function injectStyles() {
      if (typeof document === 'undefined' || !document.head) return () => {};
      const existing = document.getElementById(STYLE_ID);
      if (existing) return () => {};
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = CSS;
      document.head.appendChild(style);
      return () => {
        if (style.parentNode) style.parentNode.removeChild(style);
      };
    }

    // ════════════════════════════════════════════════════════════════
    // 18. 注册
    // ════════════════════════════════════════════════════════════════
    const inject = ['slots', 'locale', 'layout', 'uiWorkspace', 'sessions', 'workspaces'];

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-workbench: 中英文词典');
      ctx.effect(() => injectStyles(), 'dsh-workbench: 页面样式');

      const t = ctx.locale.bind(NS);

      /**
       * 皮肤服务用「运行时等待」而不是写死注入：
       * theme-pack 停用后本插件照样启动，卡片自己消失。
       * 服务离开时把 skinsApi 清回 null 并通知组件，避免卡片停在旧数据上。
       */
      ctx.effect(() => {
        let fiber = null;
        try {
          fiber = ctx.inject(['skins'], (scope) => {
            skinsApi = scope.skins;
            notifySkinWaiters();
            // 注入作用域销毁（皮肤包被停用）时同步降级
            return () => {
              skinsApi = null;
              notifySkinWaiters();
            };
          });
        } catch (_error) {
          skinsApi = null;
        }
        return () => {
          skinsApi = null;
          notifySkinWaiters();
          try {
            if (fiber && typeof fiber.dispose === 'function') void fiber.dispose();
          } catch (_error) {
            /* 已经销毁就没关系 */
          }
        };
      }, 'dsh-workbench: 皮肤服务桥');

      const services = {
        layout: ctx.layout,
        uiWorkspace: ctx.uiWorkspace,
      };
      // 会话 / 工作区列表是 ObservableSnapshot：组件负责订阅，也负责在卸载时退订
      const sources = {
        sessions: ctx.sessions.list,
        workspaces: ctx.workspaces.list,
      };

      // main 是 keyed 槽：key 必须等于侧栏图标的 id，点击才会切到这一页
      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS,
        inject: () => ({ services, sources, localeFace: ctx.locale }),
      }, WorkbenchPage)), 'dsh-workbench: 主面板');

      // 侧栏图标：四宫格 + 光点，选中时用品牌色
      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 20,
        locale: NS,
        label: () => t('panel'),
      }, WorkbenchIcon)), 'dsh-workbench: 侧栏图标');
    }

    return { inject, apply };
  },
});
