/**
 * 任务中枢 task-hub — 浏览器半（Web Client）
 *
 * 一个模块壳里注册两处：
 *   ① `main` 整页看板（键控槽 key:'task-hub'），四视图 + 卡片 + 详情抽屉 + ＋新任务；
 *   ② `sidebar.panellist` 侧栏图标（id:'task-hub'，右上角徽标 = 今日到期/逾期数）。
 * 页内提醒（toast）由 patrol 轮询驱动，不投 schedule、不调模型。
 *
 * 数据全部走 Host 的 REST（同源）：
 *   GET  /api/local/task-hub/state   首屏与每次操作后的全量重绘
 *   POST /api/local/task-hub/task    新建
 *   POST /api/local/task-hub/task/update   状态/字段变更
 *   POST /api/local/task-hub/task/complete 完成（有证据 → done，无证据 → unverified）
 *   GET  /api/local/task-hub/patrol  60s 轮询提醒
 * 所有请求带 `x-task-hub: 1`；失败时页面顶部出现错误条，不白屏。
 *
 * 视觉只用 `--dsw-alias-*` 主题令牌；unverified 用灰色虚线框 + 「未验收」角标与 done 强区分。
 */
window.__ModuleLoader__.load({
  id: '@local/task-hub',
  factory(require) {
    'use strict';

    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useMemo, useCallback, useRef } = React;

    // useSyncExternalStore 在 React <18 上不存在；缺失时退化为 effect + setState。
    const useExternalStore = typeof React.useSyncExternalStore === 'function'
      ? React.useSyncExternalStore
      : (subscribe, getSnapshot) => {
        const [value, setValue] = useState(getSnapshot);
        useEffect(() => {
          const update = () => { setValue(getSnapshot()); };
          update();
          return subscribe(update);
        }, [subscribe, getSnapshot]);
        return value;
      };

    // ---------------- 常量 ----------------
    const NS = 'taskHub';
    const PANEL_ID = 'task-hub';
    const API_BASE = '/api/local/task-hub';
    const TRUST_HEADER = 'x-task-hub';
    const POLL_MS = 60000;
    const TOAST_MS = 6000;
    const MAX_DONE_IN_PROJECT = 5;
    const MAX_SEEN_ALERTS = 300;
    const OVERDUE_RULES = ['day1', 'day3', 'friday', 'clear'];
    const TL_WINDOWS = ['year', 'half'];
    const PROJECT_KINDS = ['company-project', 'company-misc', 'personal'];
    // 「我」的判定：assignee 里只要包含这个标记就算 self（大小写/空格/中英混排都命中）。
    // 默认中性占位 'me'；在 cordis.patch.yml 里用 `me:` 配置成自己的名字。
    const SELF_MARK = 'me';

    const isSelfAssignee = (name) => typeof name === 'string' && name.indexOf(SELF_MARK) >= 0;

    const STATUS_ORDER = ['todo', 'doing', 'waiting', 'blocked', 'unverified', 'done'];
    // 状态色全部映射到主题令牌；unverified 用「弱化灰」而不是紫色，配合虚线边框。
    const STATUS_META = {
      todo: { key: 'status.todo', color: 'var(--dsw-alias-label-tertiary)' },
      doing: { key: 'status.doing', color: 'var(--dsw-alias-state-business-primary)' },
      waiting: { key: 'status.waiting', color: 'var(--dsw-alias-state-warn-primary)' },
      blocked: { key: 'status.blocked', color: 'var(--dsw-alias-state-error-primary)' },
      unverified: { key: 'status.unverified', color: 'var(--dsw-alias-label-caption)' },
      done: { key: 'status.done', color: 'var(--dsw-alias-state-success-primary)' },
    };
    const PRIORITY_ORDER = ['P0', 'P1', 'P2'];
    // 图片附件：file input 的 accept（与 Host lib/store.js 的白名单一致）
    const ATTACH_ACCEPT = 'image/png,image/jpeg,image/gif,image/webp,image/bmp';
    // 描述里的附件链接行：![任意名](attachments/t1/abcd.png)——只有这种行渲染成内联缩略图
    const ATTACH_LINK_RE = /^!\[([^\]]*)\]\((attachments\/[^)\s]+)\)\s*$/;

    // ---------------- 文案（locale 字典；组件侧用 tr() 带中文兜底） ----------------
    const ZH = {
      'panel.label': '任务中枢',
      'panel.title': '任务中枢',
      'panel.intro': '四视图看板 · 同一份数据换一种投影；点卡片开详情，拖卡片改状态，右上角手动新建。',

      'view.status': '① 按状态分列',
      'view.project': '② 按项目分列',
      'view.agg': '③ 聚合：今天 / 本周',
      'view.schedule': '④ 日程（按天）',
      'hint.status': '六列 = 六态；卡片左侧色条 = 状态，灰色虚线框 = 未验收（无证据完成）。',
      'hint.project': '每列一个项目；同一任务出现在多列是因为它真的挂在多个项目上（同一对象，不是副本）。',
      'hint.agg': '投影视图：同一任务可能出现在多个分组里，分组不是归属。',
      'hint.schedule': '按天排的日程：最左逾期，然后今天起 7 天；窄屏可左右滚动。due 决定位置。',

      'stat.summary': '共 {tasks} 个任务 · 未完成 {open} · 顶层 {top} · 关注 {watch} · 今日到期/逾期 {due}',
      'action.newTask': '＋ 新任务',
      'action.search': '🔍 搜索',
      'search.title': '搜索任务（含已完成）',
      'search.placeholder': '关键词即时搜全部任务；多个词按空格分隔（AND 匹配）',
      'search.noResults': '没有匹配的条目',
      'search.results': '{n} 条任务匹配 · 点开看详情/图片/反馈',
      'action.retry': '重试',
      'action.close': '关闭',
      'action.cancel': '取消',
      'action.save': '保存',
      'action.back': '返回',
      'action.saving': '保存中…',
      'action.busy': '处理中…',

      'error.title': '出错了',
      'error.loadState': '读取 /state 失败：{message}',
      'error.action': '操作失败：{message}',
      'loading': '正在读取…',
      'empty.nodata': '还没有数据：Host 尚未返回 /state。',

      'col.empty': '空',
      'col.emptyUnverified': '没有未验收的任务（好消息）',
      'col.emptyDone': '还没完成的任务',
      'col.emptyOpen': '没有未完成任务',

      'status.todo': '待办',
      'status.doing': '进行中',
      'status.waiting': '等待',
      'status.blocked': '阻塞',
      'status.unverified': '未验收',
      'status.done': '已完成',

      'card.child': '子任务 → {id}',
      'card.multi': '多项目 ×{n}',
      'card.unverified': '未验收 · 缺证据',
      'card.unverifiedShort': '未验收',
      'card.every': '周期 {rule}',
      'card.waiting': '等：{who}',
      'card.blocked': '⛔ 依赖未完成：{ids}',
      'card.blockedBadge': '等 {id}',
      'card.blockedBadgeMulti': '等 {id} 等 {n} 项',
      'card.hiddenDone': '+{n} 个已完成',
      'card.sub.count': '{n} 个子任务',
      'card.sub.done': '{done}/{total} 完成',
      'card.sub.expand': '展开子任务',
      'card.sub.collapse': '收起子任务',
      'card.sub.dueFrom': '截止取自子任务（仅显示，不回写）',
      'col.count': '{n} 条',
      'col.countSub': '(+{n} 子)',
      'filter.expandSub': '⊕ 展开子任务',
      'filter.collapseSub': '⊖ 收起子任务',
      'filter.showDone': '显示已完成',
      'filter.hideDone': '隐藏已完成',
      'col.doneHead': '已完成 done',
      'col.doneCollapsed': '{n} 张已完成 · 点开查看',
      'row.doneButton': 'done {n}',
      'proj.daysApprox': '≈{n} 天',
      'overdue.button': '逾期 {n} 条 ⤵',
      'overdue.title': '批量改期：逾期 {n} 条',
      'overdue.rule.day1': '+1 天（明天 18:00）',
      'overdue.rule.day3': '+3 天（18:00）',
      'overdue.rule.friday': '顺延到本周五 18:00',
      'overdue.rule.clear': '清空截止',
      'overdue.confirm': '确认改期',
      'overdue.busy': '改期中…（{done}/{total}）',
      'overdue.previewMore': '等 {n} 条',
      'overdue.hint': '只改 due，不动状态与优先级；单条失败不中断。',
      'toast.rescheduled': '已改期 {n} 条',
      'toast.rescheduleFailed': '其中 {n} 条失败',
      'drawer.subtasks': '子任务',
      'view.timeline': '⑤ 时间轴',
      'hint.timeline': '自然年基准：横轴 1/1 起、按月刻度；条起点 = created_at、终点 = due；今天有竖直参考线，超出窗口的条贴边裁切。',
      'tl.window.year': '今年',
      'tl.window.half': '一年半',
      'tl.window.filter': '时间范围',
      'row.counts': '{n} 条 / 未完成 {open}',
      'row.expand': '展开这一行',
      'row.collapse': '收起这一行',
      'row.drag': '拖动排序',
      'row.emptyOpen': '没有未完成任务',
      'row.reorderFailed': '项目排序保存失败，已回滚',
      'tl.mode.project': '按项目泳道',
      'tl.mode.overview': '项目总览',
      'tl.span': '{n} 天',
      'tl.today': '今天',
      'tl.noWindow': '无窗口',
      'tl.barOverview': '{name} · 未完成 {n} · {deadline}',
      'tl.clipLeft': '早于窗口',
      'tl.clipRight': '晚于窗口',
      'tl.empty': '这个窗口里没有任务',
      'owner.filter': '负责人',
      'owner.all': '全部',
      'owner.me': '我的',
      'owner.watch': '关注中',
      'owner.chip': '👤 {name}',
      'owner.watchOn': '☆ 关注',
      'owner.assignee': '负责人 assignee',
      'owner.assigneePlaceholder': '留空 = 我',
      'owner.watchOnly': '仅关注 watch',
      'owner.mine': '（我）',
      'owner.save': '保存负责人',
      'owner.self': '我（{name}）',
      'owner.selfShort': '我',
      'owner.toOther': '改为他人（姓名）',
      'tl.jumpToday': '跳到今天',
      'tl.from': '起',
      'tl.to': '止',

      'agg.overdue': '逾期',
      'agg.overdueNote': '先处理或改期',
      'agg.today': '今天到期',
      'agg.todayNote': '今天必须动',
      'agg.doing': '跨项目进行中',
      'agg.doingNote': '手上同时开着的事，超过 3 件就该砍',
      'agg.week': '本周内到期',
      'agg.weekNote': '本周要收口的',
      'agg.count': '{n} 个',

      'sched.overdue': '逾期',
      'sched.today': '今天',
      'sched.tomorrow': '明天',
      'sched.nodue': '无截止',
      'weekday.0': '周日',
      'weekday.1': '周一',
      'weekday.2': '周二',
      'weekday.3': '周三',
      'weekday.4': '周四',
      'weekday.5': '周五',
      'weekday.6': '周六',

      'proj.kind.company-project': '公司项目',
      'proj.kind.company-misc': '公司杂事',
      'proj.kind.personal': '个人开发',
      'proj.noDeadline': '无窗口',
      'proj.overdue': '项目已逾期',
      'proj.near': '剩 {n} 小时',
      'proj.days': '剩 {n} 天',

      'due.overdue': '逾期 {n} 天',
      'due.today': '今天 {hhmm}',
      'due.tomorrow': '明天 {hhmm}',

      'drawer.heading': '任务详情',
      'drawer.projects': '归属 projects',
      'drawer.actions': '操作',
      'drawer.acceptance': '完成与验收 acceptance',
      'drawer.fields': '字段 fields',
      'drawer.editHint': '可直接改字段，保存后立即生效',
      'drawer.fieldTitle': '标题 title',
      'drawer.projectsLabel': '项目 projects',
      'drawer.acceptanceLabel': '验收判据 / 证据',
      'drawer.criteriaPlaceholder': '验收判据 criteria',
      'drawer.evidencePlaceholder': '证据 evidence（文件 + 行号）',
      'drawer.waitRequired': 'waiting 必须填原因',
      'action.setWaiting': '设为等待',
      'action.clear': '清空',
      'toast.fieldSaved': '已保存',
      'toast.fieldCleared': '已清空',
      'toast.toWaiting': '已设为等待',
      'drawer.notes': '过程笔记 notes',
      'drawer.criteria': '判据：{text}',
      'drawer.criteriaMissing': '判据未填 —— 完成后也只能算「未验收」。',
      'drawer.evidenceLabel': '完成证据（文件+行号 / 命令+输出；留空只能进 unverified）',
      'drawer.evidencePlaceholder': '例：docs\\timing总结.md L12-L30（文件+行号）',
      'drawer.doneTitle': '已验收',
      'drawer.doneEvidence': '证据：{text}',
      'drawer.recurring': '周期任务：本次完成后已自动生成下一实例。',
      'drawer.unverifiedTitle': '未验收（缺证据）',
      'drawer.unverifiedNote': '无证据完成的都停在这里；补证据才变 done。',
      'drawer.blockedTitle': '先解依赖',
      'drawer.blockedFallback': '依赖未清',
      'drawer.openDep': '打开 {id}',
      'drawer.dependsHint': '前置任务全部完成后自动解锁；等外部的人/事请用上方「等待原因」',
      'drawer.depAdd': '＋ 添加前置任务…',
      'drawer.depNone': '还没有前置任务',
      'toast.depAdded': '已添加前置 {id}',
      'toast.depRemoved': '已移除前置 {id}',
      'drawer.footHint': '改动经 Host 落盘，成功后全量重绘（不做乐观更新）',
      'drawer.notePlaceholder': '写下这一步做了什么…',
      'drawer.noteAdd': '加一条过程笔记',
      'drawer.noteSave': '保存笔记',

      'drawer.detail': '描述 detail',
      'drawer.detailPlaceholder': '任务描述（可长文本）：背景、要求、口径…\n上传/粘贴的图片会在这里追加 ![](…) 链接行，保存后渲染成内联缩略图。',
      'drawer.detailEmpty': '（还没有描述）',
      'drawer.detailEdit': '编辑描述',
      'drawer.detailHint': '附件图片的链接行（![](…)）在展示态渲染成内联缩略图；编辑态是纯文本，链接行可移动/删除。',
      'att.title': '附件 attachments',
      'att.upload': '📎 上传图片',
      'att.uploading': '上传中…',
      'att.pasteHint': '也可以直接 Ctrl+V 粘贴截图；单张 ≤10MB（png/jpg/jpeg/gif/webp/bmp）',
      'att.empty': '还没有附件',
      'att.remove': '删除附件',
      'att.added': '附件已上传',
      'att.removed': '附件已删除',
      'att.addFailed': '上传失败：{message}',
      'att.removeFailed': '删除失败：{message}',
      'att.badType': '不是支持的图片类型（png/jpg/jpeg/gif/webp/bmp）',
      'att.lightboxClose': '关闭大图',
      'att.count': '📎{n}',
      'newTask.detailLabel': '描述 detail（可空，长文本）',

      'action.start': '开始（→ doing）',
      'action.wait': '设为等待',
      'action.toTodo': '放回待办',
      'action.unwait': '等到输入了（→ doing）',
      'action.rework': '打回重做',
      'action.reopen': '重开（→ todo）',
      'action.finishEvidence': '完成并验收',
      'action.finishNaked': '完成（无证据）',
      'action.addEvidence': '补证据并验收',
      'action.saveWaiting': '保存原因',
      'action.priority': '优先级',

      'field.due': 'due',
      'field.waitingOn': 'waiting_on',
      'field.depends': 'depends',
      'field.every': 'every',
      'field.source': 'source',
      'field.created': 'created',
      'field.updated': 'updated',
      'field.doneAt': 'done_at',
      'field.session': 'session_id',
      'value.none': '无',
      'value.once': '一次性',
      'value.unassigned': '未归属',
      'value.sessionReserved': 'null（预留：将来打通原生会话）',
      'value.unfilled': '（未填）',
      'placeholder.waiting': '等谁 / 等什么',

      'newTask.title': '新建任务',
      'newTask.intro': '手动入口 = 对话里说一句话，只是换成填表；保存后立刻出现在看板。',
      'newTask.titleLabel': '标题 title（必填）',
      'newTask.titlePlaceholder': '例：给 alpha 项目出 timing 总结报告',
      'newTask.projectsLabel': '项目 projects（可多选：多选 = 一条任务挂多个项目）',
      'newTask.priorityLabel': '优先级 priority',
      'newTask.statusLabel': '初始状态 status',
      'newTask.dueLabel': '截止 due（留空 = 无截止）',
      'newTask.acceptanceLabel': '验收判据 acceptance.criteria（留空 → 完成时只能进 unverified）',
      'newTask.acceptancePlaceholder': '例：报告已交付且已确认',
      'newTask.waitingLabel': '等谁 waiting_on（仅 status=waiting 需要）',
      'newTask.footnote': '判据留空不影响入库，只影响能否算 done。',
      'newTask.newProject': '＋ 新项目',
      'newTask.newProjectPlaceholder': '项目名，如 工作/alpha',
      'newTask.newProjectHint': '随本任务一并创建；前缀 公司项目/ → 公司项目、个人… → 个人，其余 → 公司杂事；重名则直接复用',
      'newTask.newProjectWill': '将创建「{name}」',
      'newTask.archivedHint': '选中了已归档项目：保存时自动恢复为活跃',
      'newTask.projectCreateFailed': '新建项目失败：{message}',
      'newTask.sourceRef': '面板 ＋ 新任务',

      'warn.titleRequired': '标题不能为空',
      'warn.titleRequiredBody': '至少写一句要做什么。',
      'warn.projectRequired': '还没选项目',
      'warn.projectRequiredBody': '任务必须挂在至少一个项目上。',
      'warn.waitingRequired': 'waiting 必填 waiting_on',
      'warn.waitingRequiredBody': '填「等谁 / 等什么」再保存。',
      'warn.evidenceEmpty': '证据为空',
      'warn.evidenceEmptyBody': '请填文件+行号或命令+输出；空证据只能走「完成（无证据）」。',

      'drop.blockedAuto': 'blocked 是自动态',
      'drop.blockedAutoBody': '它由 depends 未完成自动进入；给任务加依赖即可。',
      'drop.unverifiedAuto': 'unverified 是完成的结果',
      'drop.unverifiedAutoBody': '用「完成（无证据）」进入，不能手动拖进这一列。',
      'drop.waitingRequired': 'waiting 必填 waiting_on',
      'drop.waitingRequiredBody': '已打开详情，请填写等谁 / 等什么。',

      'toast.status': '状态已改',
      'toast.saved': 'task_add 成功',
      'toast.savedBody': '{id} 已入库',
      'toast.finished': '验收通过',
      'toast.finishedBody': '{id} → done',
      'toast.spawned': '已生成下一周期实例 {id}',
      'toast.naked': '已标记完成，但只能算「未验收」',
      'toast.nakedBody': '{id} → unverified：没有证据不算 done（验收红线）',
      'toast.unlocked': '依赖解除',
      'toast.unlockedBody': '{ids} 已自动从 blocked 回到 todo',
      'toast.cascaded': '子任务连带完成',
      'toast.cascadedBody': '{n} 条子任务随父任务自动完成（{ids}）',
      'toast.prioritySaved': '优先级已更新为 {p}',
      'toast.noteSaved': '过程笔记已保存',
      'toast.alert': '任务提醒',
      'toast.dismiss': '关闭提醒',
      'alert.reminder': '到期提醒',
      'alert.escalate': '逾期升级',
      'alert.recurrence': '周期任务',
      'badge.title': '今日到期/逾期 {n} 个',
      'badge.more': '99+',

      'action.import': '⬇ 导入',
      'import.title': '采集导入',
      'import.intro': '两条来源：任务笔记目录、每日清单。采集只产候选，勾选才入库——一次误抓就会把看板写脏。',
      'import.group.notes': '① Obsidian TaskNotes',
      'import.group.daily': '② 当日任务.md',
      'proj.new': '＋ 新项目',
      'proj.title': '新建项目',
      'proj.intro': '先建项目实体，再把建议清单勾成任务一并入库。',
      'proj.nameLabel': '项目名',
      'proj.namePlaceholder': '工作/beta',
      'proj.kindLabel': '分类 kind',
      'proj.deadlineLabel': '截止 deadline（可空）',
      'proj.notesLabel': '备注',
      'proj.suggest': '生成建议清单',
      'proj.suggesting': '生成中…',
      'proj.suggestHint': '按分类与历史任务给出建议；勾选后才随项目一起创建。',
      'proj.suggestEmpty': '没有建议（也可以直接建空项目）',
      'proj.suggestFailed': '生成建议失败：{message}',
      'proj.tpl': '模板',
      'proj.history': '历史',
      'proj.create': '确认创建（{n} 条任务）',
      'proj.creating': '创建中…',
      'proj.created': '已建项目 {name}',
      'proj.createdTasks': '{n} 条任务',
      'proj.failed': '建项目失败：{message}',
      'proj.fallbackNotice': 'bootstrap 不可用，已改为「先建项目再逐条建任务」',
      'proj.sourceRef': '新项目建议清单',
      'proj.nameRequired': '先填项目名',
      'proj.daysShort': '{n} 天',
      'src.web': '网页',
      'src.nas': 'NAS',
      'src.manual': '手动',
      'src.filter': '来源',
      'src.all': '全部来源',
      'src.panel': '面板',
      'src.unknown': '未标注来源',
      'action.refresh': '⟳ 刷新',
      'action.refreshing': '刷新中…',
      'toast.refreshed': '已刷新（{at}）',
      'proj.menu': '项目操作',
      'proj.rename': '重命名',
      'proj.setDeadline': '改截止',
      'proj.archive': '归档',
      'proj.restore': '恢复',
      'proj.showArchived': '显示已归档 {n}',
      'proj.hideArchived': '隐藏已归档 {n}',
      'proj.nameEmpty': '项目名不能为空',
      'proj.nameTaken': '项目名重复',
      'proj.updated': '项目已更新',
      'proj.archivedToast': '已归档 {name}',
      'proj.restoredToast': '已恢复 {name}',
      'proj.updateFailed': '更新失败：{message}',
      'proj.save': '保存',
      'proj.clearDeadline': '清空截止',
      'overdue.close': '批量关闭（标完成）',
      'overdue.closeConfirm': '再点一次确认关闭 {n} 条',
      'overdue.closing': '关闭中…',
      'overdue.closeEvidence': '批量关闭（用户确认不做）',
      'toast.closed': '已关闭 {n} 条',
      'toast.closeFailed': '其中 {n} 条失败',
      'dup.button': '疑似重复 {n}',
      'dup.title': '疑似重复任务',
      'dup.intro': '只标记不删除：保留一条，另一条标为已完成（证据写 duplicate of tX）。',
      'dup.keepA': '保留 A',
      'dup.keepB': '保留 B',
      'dup.empty': '当前没有跨文件重复（同一文件内的不同行视为不同任务）',
      'dup.reason.sameTitle': '跨文件同名',
      'dup.reason.similar': '跨文件相似',
      'dup.docs': '来源',
      'dup.doc.manual': '手动',
      'dup.failed': '读取疑似重复失败：{message}',
      'dup.done': '已标记重复',
      'dup.reason': '{reason} · 相似度 {score}',
      'dup.marked': '{id} → done（duplicate of {other}）',
      'dup.sideA': 'A',
      'dup.sideB': 'B',
      'dup.f.status': '状态',
      'dup.f.prio': '优先级',
      'dup.f.source': '来源',
      'dup.f.projects': '项目',
      'dup.f.due': '截止',
      'dup.f.created': '创建',
      'dup.f.done': '完成',
      'dup.f.assignee': '负责人',
      'dup.f.detail': '正文',
      'dup.f.notes': '笔记',
      'dup.f.criteria': '判据',
      'dup.f.evidence': '证据',
      'dup.f.key': '外部键',
      'dup.sameKey': '同一外部记录',
      'dup.onlySameKey': '只看同一外部记录',
      'dup.noSameKey': '没有「同一外部记录」的对',
      'dup.expand': '展开',
      'dup.collapse': '收起',
      'dup.moreLines': '还有 {n} 行',
      'dup.openA': '打开 A',
      'dup.openB': '打开 B',
      'dup.notesCount': '{n} 条',
      'view.report': '⑥ 周报',
      'hint.report': '近 4 周的完成/新增/逾期与项目分布；可导出 markdown。',
      'report.kpi.done': '本周完成',
      'report.kpi.created': '本周新增',
      'report.kpi.open': '未完成',
      'report.kpi.overdue': '逾期',
      'report.table': '本周 / 近 4 周',
      'report.col.week': '周区间',
      'report.col.done': '完成',
      'report.col.created': '新增',
      'report.col.overdue': '逾期',
      'report.col.open': '未完成',
      'report.thisWeek': '（本周）',
      'report.byProject': '按项目分布',
      'report.weekName': '第 {n} 周',
      'report.loading': '正在统计…',
      'report.failed': '读取周报失败：{message}',
      'report.empty': '还没有周报数据',
      'report.retry': '重新统计',
      'report.export': '导出 md',
      'report.copied': '已复制到剪贴板',
      'report.copyFailed': '剪贴板不可用，已弹出文本',
      'report.mdTitle': '任务中枢 · 近 4 周周报',
      'report.copy': '复制',
      'report.regenerate': '重新生成',
      'row.started': '开始 {at}',
      'action.templates': '⚙ 经验',
      'tpl.title': '经验模板',
      'tpl.intro': '只读展示：模板清单与扫描候选（本轮不写盘）。',
      'tpl.count': '{n} 个模板',
      'tpl.items': '{n} 条目',
      'tpl.source.plugin': '插件',
      'tpl.source.methodology': '方法论',
      'tpl.source.chat': '对话',
      'tpl.scan': '扫描更新',
      'tpl.scanning': '扫描中…',
      'tpl.scanned': '扫描到 {n} 条候选',
      'tpl.scanEmpty': '没有新候选',
      'tpl.failed': '读取模板失败：{message}',
      'tpl.empty': '还没有模板',
      'tpl.edit': '编辑',
      'tpl.name': '模板名',
      'tpl.usage': '用过 {n} 次',
      'tpl.itemAdd': '＋ 条目',
      'tpl.itemRemove': '删除',
      'tpl.itemPlaceholder': '条目名称',
      'tpl.days': '天',
      'tpl.saved': '模板已保存',
      'tpl.saveFailed': '保存模板失败：{message}',
      'tpl.scanSummary': '{skills} skills / {methodology} methodology / {history} history / {lesson} lesson',
      'tpl.total': '扫描到 {n} 条候选',
      'tpl.candidates': '候选模板 · {n}',
      'tpl.noCandidates': '还没有候选（点「扫描更新」）',
      'tpl.evidence': '依据',
      'tpl.mergeOn': '并入同名模板',
      'tpl.mergeHint': '所有候选共用一个 merge 开关（Host 只有一个 merge 字段）',
      'tpl.apply': '写入经验库（{n} 条模板）',
      'tpl.applying': '写入中…',
      'tpl.applied': '已写入 {n} 条',
      'tpl.applyFailed': '写入失败：{message}',
      'import.loading': '正在扫描候选…',
      'import.empty': '没有新候选。',
      'import.failed': '拉取候选失败：{message}',
      'import.retry': '重新扫描',
      'import.selectAll': '全选',
      'import.selectNone': '全不选',
      'import.count': '{n} 条',
      'import.picked': '已勾 {n}/{total}',
      'import.commit': '确认入库（勾选 {n} 条）',
      'import.committing': '入库中…',
      'import.item.sub': '子任务',
      'import.item.memo': '备忘',
      'import.item.image': '图片',
      'import.item.dup': '疑似重复',
      'import.item.update': '更新已有',
      'import.item.multiTitle': '多项目标题',
      'import.item.orphan': '孤立子项',
      'import.item.unknownProject': '未知项目：{ref}',
      'import.item.existing': '→ {id}',
      'import.result.created': '新建 {n}',
      'import.result.updated': '更新 {n}',
      'import.result.skipped': '跳过 {n}',
      'toast.imported': '已入库 {n} 条',
    };

    const EN = {
      'panel.label': 'Task Hub',
      'panel.title': 'Task Hub',
      'panel.intro': 'Four board projections over one dataset. Open a card for details, drag a card to change state, add tasks from the top-right.',
      'view.status': '① By status',
      'view.project': '② By project',
      'view.agg': '③ Focus: today / this week',
      'view.schedule': '④ Schedule (by day)',
      'hint.status': 'Six columns = six states. The left stripe carries the state; a gray dashed frame means unverified (completed without evidence).',
      'hint.project': 'One column per project. A task appears in several columns because it really belongs to several projects (one object, not copies).',
      'hint.agg': 'A projection: a task can appear in several groups; a group is not ownership.',
      'hint.schedule': 'A day-by-day schedule: overdue on the left, then the next seven days; scroll sideways on narrow screens.',
      'stat.summary': '{tasks} tasks · {open} open · {top} top-level · {watch} watched · {due} due today or overdue',
      'action.newTask': '＋ New task',
      'action.search': '🔍 Search',
      'search.title': 'Search tasks (done included)',
      'search.placeholder': 'instant keyword search over all tasks; multiple terms are AND-matched',
      'search.noResults': 'No matching entries',
      'search.results': '{n} task matches · click to open detail/images/feedback',
      'action.retry': 'Retry',
      'action.close': 'Close',
      'action.cancel': 'Cancel',
      'action.save': 'Save',
      'action.back': 'Back',
      'action.saving': 'Saving…',
      'action.busy': 'Working…',
      'error.title': 'Something went wrong',
      'error.loadState': 'Reading /state failed: {message}',
      'error.action': 'Action failed: {message}',
      'loading': 'Loading…',
      'empty.nodata': 'No data yet: the Host has not answered /state.',
      'col.empty': 'Empty',
      'col.emptyUnverified': 'Nothing unverified (good news)',
      'col.emptyDone': 'Nothing completed yet',
      'col.emptyOpen': 'No open tasks',
      'status.todo': 'To do',
      'status.doing': 'Doing',
      'status.waiting': 'Waiting',
      'status.blocked': 'Blocked',
      'status.unverified': 'Unverified',
      'status.done': 'Done',
      'card.child': 'Subtask → {id}',
      'card.multi': 'Multi-project ×{n}',
      'card.unverified': 'Unverified · no evidence',
      'card.unverifiedShort': 'Unverified',
      'card.every': 'Repeats {rule}',
      'card.waiting': 'Waiting on: {who}',
      'card.blocked': '⛔ Blocked by: {ids}',
      'card.blockedBadge': 'waits on {id}',
      'card.blockedBadgeMulti': 'waits on {id} +{n}',
      'card.hiddenDone': '+{n} completed',
      'card.sub.count': '{n} subtasks',
      'card.sub.done': '{done}/{total} done',
      'card.sub.expand': 'Expand subtasks',
      'card.sub.collapse': 'Collapse subtasks',
      'card.sub.dueFrom': 'Due taken from a subtask (display only)',
      'col.count': '{n}',
      'col.countSub': '(+{n} sub)',
      'filter.expandSub': '⊕ Expand subtasks',
      'filter.collapseSub': '⊖ Collapse subtasks',
      'filter.showDone': 'Show completed',
      'filter.hideDone': 'Hide completed',
      'col.doneHead': 'Done',
      'col.doneCollapsed': '{n} completed · open to view',
      'row.doneButton': 'done {n}',
      'proj.daysApprox': '≈{n}d',
      'overdue.button': '{n} overdue ⤵',
      'overdue.title': 'Reschedule overdue: {n}',
      'overdue.rule.day1': '+1 day (tomorrow 18:00)',
      'overdue.rule.day3': '+3 days (18:00)',
      'overdue.rule.friday': 'Push to this Friday 18:00',
      'overdue.rule.clear': 'Clear due date',
      'overdue.confirm': 'Reschedule',
      'overdue.busy': 'Rescheduling… ({done}/{total})',
      'overdue.previewMore': 'and {n} more',
      'overdue.hint': 'Only due changes; status and priority stay; one failure does not stop the rest.',
      'toast.rescheduled': 'Rescheduled {n}',
      'toast.rescheduleFailed': '{n} failed',
      'drawer.subtasks': 'Subtasks',
      'view.timeline': '⑤ Timeline',
      'hint.timeline': 'Natural-year axis: it starts at 1 January with monthly ticks; a bar runs from created_at to due; today has a guide line and off-window bars are clipped at the edge.',
      'tl.window.year': 'This year',
      'tl.window.half': '18 months',
      'tl.window.filter': 'Range',
      'row.counts': '{n} / {open} open',
      'row.expand': 'Expand this row',
      'row.collapse': 'Collapse this row',
      'row.drag': 'Drag to reorder',
      'row.emptyOpen': 'Nothing open',
      'row.reorderFailed': 'Saving the project order failed; rolled back',
      'tl.mode.project': 'Project lanes',
      'tl.mode.overview': 'Project overview',
      'tl.span': '{n} days',
      'tl.today': 'Today',
      'tl.noWindow': 'No window',
      'tl.barOverview': '{name} · {n} open · {deadline}',
      'tl.clipLeft': 'before window',
      'tl.clipRight': 'after window',
      'tl.empty': 'Nothing in this window',
      'owner.filter': 'Owner',
      'owner.all': 'All',
      'owner.me': 'Mine',
      'owner.watch': 'Watched',
      'owner.chip': '👤 {name}',
      'owner.watchOn': '☆ Watched',
      'owner.assignee': 'Owner',
      'owner.assigneePlaceholder': 'empty = me',
      'owner.watchOnly': 'Watch only',
      'owner.mine': '(me)',
      'owner.save': 'Save owner',
      'owner.self': 'Me ({name})',
      'owner.selfShort': 'Me',
      'owner.toOther': 'Change owner (name)',
      'tl.jumpToday': 'Jump to today',
      'tl.from': 'from',
      'tl.to': 'to',
      'agg.overdue': 'Overdue',
      'agg.overdueNote': 'Handle or reschedule first',
      'agg.today': 'Due today',
      'agg.todayNote': 'Must move today',
      'agg.doing': 'Doing across projects',
      'agg.doingNote': 'More than three at once means cutting something',
      'agg.week': 'Due this week',
      'agg.weekNote': 'Close these out this week',
      'agg.count': '{n}',
      'sched.overdue': 'Overdue',
      'sched.today': 'Today',
      'sched.tomorrow': 'Tomorrow',
      'sched.nodue': 'No due date',
      'weekday.0': 'Sun',
      'weekday.1': 'Mon',
      'weekday.2': 'Tue',
      'weekday.3': 'Wed',
      'weekday.4': 'Thu',
      'weekday.5': 'Fri',
      'weekday.6': 'Sat',
      'proj.kind.company-project': 'Company project',
      'proj.kind.company-misc': 'Company misc',
      'proj.kind.personal': 'Personal',
      'proj.noDeadline': 'No window',
      'proj.overdue': 'Project overdue',
      'proj.near': '{n}h left',
      'proj.days': '{n}d left',
      'due.overdue': '{n}d overdue',
      'due.today': 'today {hhmm}',
      'due.tomorrow': 'tomorrow {hhmm}',
      'drawer.heading': 'Task details',
      'drawer.projects': 'Projects',
      'drawer.actions': 'Actions',
      'drawer.acceptance': 'Completion and acceptance',
      'drawer.fields': 'Fields',
      'drawer.editHint': 'Edit fields in place; changes apply as soon as you save',
      'drawer.fieldTitle': 'Title',
      'drawer.projectsLabel': 'Projects',
      'drawer.acceptanceLabel': 'Criteria / evidence',
      'drawer.criteriaPlaceholder': 'Acceptance criteria',
      'drawer.evidencePlaceholder': 'Evidence (file + line)',
      'drawer.waitRequired': 'waiting needs a reason',
      'action.setWaiting': 'Set waiting',
      'action.clear': 'Clear',
      'toast.fieldSaved': 'Saved',
      'toast.fieldCleared': 'Cleared',
      'toast.toWaiting': 'Set to waiting',
      'drawer.notes': 'Notes',
      'drawer.criteria': 'Criteria: {text}',
      'drawer.criteriaMissing': 'No criteria — completing it can only reach “unverified”.',
      'drawer.evidenceLabel': 'Completion evidence (file+line / command+output; empty means unverified)',
      'drawer.evidencePlaceholder': 'e.g. docs\\timing.md L12-L30 (file + lines)',
      'drawer.doneTitle': 'Verified',
      'drawer.doneEvidence': 'Evidence: {text}',
      'drawer.recurring': 'Recurring task: the next instance was generated on completion.',
      'drawer.unverifiedTitle': 'Unverified (no evidence)',
      'drawer.unverifiedNote': 'Everything completed without evidence stops here; add evidence to reach done.',
      'drawer.blockedTitle': 'Clear the dependencies',
      'drawer.blockedFallback': 'Dependencies are still open',
      'drawer.openDep': 'Open {id}',
      'drawer.dependsHint': 'Unblocks automatically once every dependency is done; waiting on external people/things belongs in “waiting on” above',
      'drawer.depAdd': '＋ Add dependency…',
      'drawer.depNone': 'No dependencies yet',
      'toast.depAdded': 'Added dependency {id}',
      'toast.depRemoved': 'Removed dependency {id}',
      'drawer.footHint': 'Changes are persisted by the Host and re-read in full (no optimistic updates)',
      'drawer.notePlaceholder': 'What did this step do?',
      'drawer.noteAdd': 'Add a note',
      'drawer.noteSave': 'Save note',

      'drawer.detail': 'Description',
      'drawer.detailPlaceholder': 'Task description (long text): context, requirements, scope…\nUploaded/pasted images append an ![](…) link line here, rendered as an inline thumbnail in the read view.',
      'drawer.detailEmpty': '(no description yet)',
      'drawer.detailEdit': 'Edit description',
      'drawer.detailHint': 'Attachment link lines (![](…)) render as inline thumbnails in the read view; edit mode is plain text and lines can be moved or deleted.',
      'att.title': 'Attachments',
      'att.upload': '📎 Upload image',
      'att.uploading': 'Uploading…',
      'att.pasteHint': 'Or paste a screenshot with Ctrl+V; one image ≤10MB (png/jpg/jpeg/gif/webp/bmp)',
      'att.empty': 'No attachments yet',
      'att.remove': 'Remove attachment',
      'att.added': 'Attachment uploaded',
      'att.removed': 'Attachment removed',
      'att.addFailed': 'Upload failed: {message}',
      'att.removeFailed': 'Remove failed: {message}',
      'att.badType': 'Not a supported image type (png/jpg/jpeg/gif/webp/bmp)',
      'att.lightboxClose': 'Close image',
      'att.count': '📎{n}',
      'newTask.detailLabel': 'Description (optional, long text)',
      'action.start': 'Start (→ doing)',
      'action.wait': 'Set waiting',
      'action.toTodo': 'Back to todo',
      'action.unwait': 'Input arrived (→ doing)',
      'action.rework': 'Send back to work',
      'action.reopen': 'Reopen (→ todo)',
      'action.finishEvidence': 'Complete with evidence',
      'action.finishNaked': 'Complete (no evidence)',
      'action.addEvidence': 'Add evidence and verify',
      'action.saveWaiting': 'Save reason',
      'action.priority': 'Priority',
      'field.due': 'due',
      'field.waitingOn': 'waiting_on',
      'field.depends': 'depends',
      'field.every': 'every',
      'field.source': 'source',
      'field.created': 'created',
      'field.updated': 'updated',
      'field.doneAt': 'done_at',
      'field.session': 'session_id',
      'value.none': 'none',
      'value.once': 'one-off',
      'value.unassigned': 'unassigned',
      'value.sessionReserved': 'null (reserved for native sessions)',
      'value.unfilled': '(empty)',
      'placeholder.waiting': 'who / what',
      'newTask.title': 'New task',
      'newTask.intro': 'The manual entry is the form version of saying one sentence in chat; it appears on the board right after saving.',
      'newTask.titleLabel': 'Title (required)',
      'newTask.titlePlaceholder': 'e.g. Write the alpha timing summary',
      'newTask.projectsLabel': 'Projects (multi-select: one task can hang on several projects)',
      'newTask.priorityLabel': 'Priority',
      'newTask.statusLabel': 'Initial status',
      'newTask.dueLabel': 'Due (empty = no due date)',
      'newTask.acceptanceLabel': 'Acceptance criteria (empty means completion can only reach unverified)',
      'newTask.acceptancePlaceholder': 'e.g. the report is delivered and confirmed',
      'newTask.waitingLabel': 'Waiting on (only for status=waiting)',
      'newTask.footnote': 'Empty criteria do not block saving; they block done.',
      'newTask.newProject': '＋ New project',
      'newTask.newProjectPlaceholder': 'Project name, e.g. 工作/alpha',
      'newTask.newProjectHint': 'Created together with this task; prefix 公司项目/ → company project, 个人… → personal, else misc; an exact name match reuses the existing project',
      'newTask.newProjectWill': 'Will create “{name}”',
      'newTask.archivedHint': 'An archived project is selected; it is restored to active on save',
      'newTask.projectCreateFailed': 'Creating the project failed: {message}',
      'newTask.sourceRef': 'panel ＋ new task',
      'warn.titleRequired': 'Title is required',
      'warn.titleRequiredBody': 'Write at least what has to be done.',
      'warn.projectRequired': 'No project selected',
      'warn.projectRequiredBody': 'A task must belong to at least one project.',
      'warn.waitingRequired': 'waiting requires waiting_on',
      'warn.waitingRequiredBody': 'Fill in who or what you are waiting for.',
      'warn.evidenceEmpty': 'Evidence is empty',
      'warn.evidenceEmptyBody': 'Provide file+line or command+output; empty evidence only works through “Complete (no evidence)”.',
      'drop.blockedAuto': 'Blocked is automatic',
      'drop.blockedAutoBody': 'It is entered when depends are open; add a dependency instead.',
      'drop.unverifiedAuto': 'Unverified is a completion result',
      'drop.unverifiedAutoBody': 'Use “Complete (no evidence)” instead of dragging here.',
      'drop.waitingRequired': 'waiting requires waiting_on',
      'drop.waitingRequiredBody': 'The details panel is open; fill in who or what you are waiting for.',
      'toast.status': 'State changed',
      'toast.saved': 'task_add succeeded',
      'toast.savedBody': '{id} saved',
      'toast.finished': 'Verified',
      'toast.finishedBody': '{id} → done',
      'toast.spawned': 'Next instance created: {id}',
      'toast.naked': 'Marked complete, but only unverified',
      'toast.nakedBody': '{id} → unverified: no evidence means no done',
      'toast.unlocked': 'Dependency cleared',
      'toast.unlockedBody': '{ids} moved from blocked back to todo',
      'toast.cascaded': 'Subtasks finished',
      'toast.cascadedBody': '{n} subtasks auto-finished with the parent ({ids})',
      'toast.prioritySaved': 'Priority set to {p}',
      'toast.noteSaved': 'Note saved',
      'toast.alert': 'Task reminder',
      'toast.dismiss': 'Dismiss reminder',
      'alert.reminder': 'Due reminder',
      'alert.escalate': 'Overdue escalation',
      'alert.recurrence': 'Recurring task',
      'badge.title': '{n} due today or overdue',
      'badge.more': '99+',
      'action.import': '⬇ Import',
      'import.title': 'Import from sources',
      'import.intro': 'Two sources: the task-notes directory and the daily checklist. Collecting only produces candidates — nothing is stored until you tick it.',
      'import.group.notes': '① Obsidian TaskNotes',
      'import.group.daily': '② Daily checklist',
      'proj.new': '＋ New project',
      'proj.title': 'New project',
      'proj.intro': 'Create the project entity first, then tick suggested items into tasks.',
      'proj.nameLabel': 'Project name',
      'proj.namePlaceholder': '工作/beta',
      'proj.kindLabel': 'Kind',
      'proj.deadlineLabel': 'Deadline (optional)',
      'proj.notesLabel': 'Notes',
      'proj.suggest': 'Suggest tasks',
      'proj.suggesting': 'Suggesting…',
      'proj.suggestHint': 'Suggestions come from the kind and past tasks; only ticked ones are created.',
      'proj.suggestEmpty': 'No suggestions (an empty project is fine too)',
      'proj.suggestFailed': 'Suggesting failed: {message}',
      'proj.tpl': 'Template',
      'proj.history': 'History',
      'proj.create': 'Create with {n} tasks',
      'proj.creating': 'Creating…',
      'proj.created': 'Project {name} created',
      'proj.createdTasks': '{n} tasks',
      'proj.failed': 'Creating the project failed: {message}',
      'proj.fallbackNotice': 'bootstrap is unavailable; fell back to “create project, then tasks one by one”',
      'proj.sourceRef': 'new-project suggestions',
      'proj.nameRequired': 'Fill in the project name first',
      'proj.daysShort': '{n}d',
      'src.web': 'Web',
      'src.nas': 'NAS',
      'src.manual': 'Manual',
      'src.filter': 'Source',
      'src.all': 'All sources',
      'src.panel': 'panel',
      'src.unknown': 'no source',
      'action.refresh': '⟳ Refresh',
      'action.refreshing': 'Refreshing…',
      'toast.refreshed': 'Refreshed ({at})',
      'proj.menu': 'Project actions',
      'proj.rename': 'Rename',
      'proj.setDeadline': 'Set deadline',
      'proj.archive': 'Archive',
      'proj.restore': 'Restore',
      'proj.showArchived': 'Show archived {n}',
      'proj.hideArchived': 'Hide archived {n}',
      'proj.nameEmpty': 'The name cannot be empty',
      'proj.nameTaken': 'That name is already used',
      'proj.updated': 'Project updated',
      'proj.archivedToast': 'Archived {name}',
      'proj.restoredToast': 'Restored {name}',
      'proj.updateFailed': 'Update failed: {message}',
      'proj.save': 'Save',
      'proj.clearDeadline': 'Clear deadline',
      'overdue.close': 'Close all (mark done)',
      'overdue.closeConfirm': 'Click again to close {n}',
      'overdue.closing': 'Closing…',
      'overdue.closeEvidence': '批量关闭（用户确认不做）',
      'toast.closed': 'Closed {n}',
      'toast.closeFailed': '{n} failed',
      'dup.button': 'Duplicates {n}',
      'dup.title': 'Possible duplicates',
      'dup.intro': 'Marking only, never deleting: keep one, the other becomes done with “duplicate of tX”.',
      'dup.keepA': 'Keep A',
      'dup.keepB': 'Keep B',
      'dup.empty': 'No cross-file duplicates right now (different rows in one file count as different tasks)',
      'dup.reason.sameTitle': 'Same title across files',
      'dup.reason.similar': 'Similar across files',
      'dup.docs': 'Source',
      'dup.doc.manual': 'manual',
      'dup.failed': 'Reading duplicates failed: {message}',
      'dup.done': 'Marked as duplicate',
      'dup.reason': '{reason} · score {score}',
      'dup.marked': '{id} → done (duplicate of {other})',
      'dup.sideA': 'A',
      'dup.sideB': 'B',
      'dup.f.status': 'Status',
      'dup.f.prio': 'Priority',
      'dup.f.source': 'Source',
      'dup.f.projects': 'Projects',
      'dup.f.due': 'Due',
      'dup.f.created': 'Created',
      'dup.f.done': 'Done at',
      'dup.f.assignee': 'Owner',
      'dup.f.detail': 'Detail',
      'dup.f.notes': 'Notes',
      'dup.f.criteria': 'Criteria',
      'dup.f.evidence': 'Evidence',
      'dup.f.key': 'External key',
      'dup.sameKey': 'Same external record',
      'dup.onlySameKey': 'Same external record only',
      'dup.noSameKey': 'No pairs share one external record',
      'dup.expand': 'Expand',
      'dup.collapse': 'Collapse',
      'dup.moreLines': '{n} more lines',
      'dup.openA': 'Open A',
      'dup.openB': 'Open B',
      'dup.notesCount': '{n}',
      'view.report': '⑥ Report',
      'hint.report': 'Done / created / overdue over four weeks plus the project split; exportable as markdown.',
      'report.kpi.done': 'Done this week',
      'report.kpi.created': 'Created this week',
      'report.kpi.open': 'Open',
      'report.kpi.overdue': 'Overdue',
      'report.table': 'This week / last four',
      'report.col.week': 'Week',
      'report.col.done': 'Done',
      'report.col.created': 'Created',
      'report.col.overdue': 'Overdue',
      'report.col.open': 'Open',
      'report.thisWeek': ' (this week)',
      'report.byProject': 'By project',
      'report.weekName': 'Week {n}',
      'report.loading': 'Counting…',
      'report.failed': 'Reading the report failed: {message}',
      'report.empty': 'No report data yet',
      'report.retry': 'Recount',
      'report.export': 'Export md',
      'report.copied': 'Copied to the clipboard',
      'report.copyFailed': 'Clipboard unavailable; the text was shown instead',
      'report.mdTitle': 'Task Hub · four-week report',
      'report.copy': 'Copy',
      'report.regenerate': 'Regenerate',
      'row.started': 'started {at}',
      'action.templates': '⚙ Templates',
      'tpl.title': 'Experience templates',
      'tpl.intro': 'Read-only: template list and scan candidates (nothing is written this round).',
      'tpl.count': '{n} templates',
      'tpl.items': '{n} items',
      'tpl.source.plugin': 'plugin',
      'tpl.source.methodology': 'methodology',
      'tpl.source.chat': 'chat',
      'tpl.scan': 'Scan',
      'tpl.scanning': 'Scanning…',
      'tpl.scanned': 'Scanned {n} candidates',
      'tpl.scanEmpty': 'No new candidates',
      'tpl.failed': 'Reading templates failed: {message}',
      'tpl.empty': 'No templates yet',
      'tpl.edit': 'Edit',
      'tpl.name': 'Template name',
      'tpl.usage': 'used {n}×',
      'tpl.itemAdd': '＋ Item',
      'tpl.itemRemove': 'Remove',
      'tpl.itemPlaceholder': 'Item title',
      'tpl.days': 'd',
      'tpl.saved': 'Template saved',
      'tpl.saveFailed': 'Saving the template failed: {message}',
      'tpl.scanSummary': '{skills} skills / {methodology} methodology / {history} history / {lesson} lesson',
      'tpl.total': 'Scanned {n} candidates',
      'tpl.candidates': 'Candidate templates · {n}',
      'tpl.noCandidates': 'No candidates yet (press “Scan”)',
      'tpl.evidence': 'Evidence',
      'tpl.mergeOn': 'Merge into same-name templates',
      'tpl.mergeHint': 'All candidates share one merge switch (the Host takes a single merge field)',
      'tpl.apply': 'Write {n} templates',
      'tpl.applying': 'Writing…',
      'tpl.applied': 'Wrote {n}',
      'tpl.applyFailed': 'Writing failed: {message}',
      'import.loading': 'Scanning candidates…',
      'import.empty': 'No new candidates.',
      'import.failed': 'Reading candidates failed: {message}',
      'import.retry': 'Scan again',
      'import.selectAll': 'All',
      'import.selectNone': 'None',
      'import.count': '{n}',
      'import.picked': '{n}/{total} picked',
      'import.commit': 'Import {n} selected',
      'import.committing': 'Importing…',
      'import.item.sub': 'Subtask',
      'import.item.memo': 'Memo',
      'import.item.image': 'Image',
      'import.item.dup': 'Possible duplicate',
      'import.item.update': 'Updates existing',
      'import.item.multiTitle': 'Multi-project title',
      'import.item.orphan': 'Orphan child',
      'import.item.unknownProject': 'Unknown project: {ref}',
      'import.item.existing': '→ {id}',
      'import.result.created': '{n} created',
      'import.result.updated': '{n} updated',
      'import.result.skipped': '{n} skipped',
      'toast.imported': 'Imported {n}',
    };

    // ---------------- 样式（只用 --dsw-alias-* 令牌；unverified 例外用灰虚线） ----------------
    const CSS = `
.th-root { display:flex; flex-direction:column; height:100%; min-height:0; box-sizing:border-box;
  padding: calc(18px + var(--dsh-frame-top-clearance, 0px)) clamp(16px, 3vw, 32px) 18px;
  background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary);
  font-size: 13px; line-height: 20px; }
.th-head { flex:none; display:flex; align-items:flex-start; gap:16px; flex-wrap:wrap; }
.th-title { margin:0; font-size:20px; line-height:28px; font-weight:500; }
.th-intro { margin:4px 0 0; font-size:13px; line-height:20px; color:var(--dsw-alias-label-secondary); max-width:760px; }
.th-head-end { margin-left:auto; display:flex; align-items:center; gap:8px; }
.th-error { flex:none; display:flex; align-items:center; gap:10px; margin-top:10px; padding:8px 12px;
  border:0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent);
  border-radius: var(--dsw-radius-md);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
  color: var(--dsw-alias-state-error-primary); font-size:12.5px; }
.th-error-text { min-width:0; overflow-wrap:anywhere; }
.th-error > button { margin-left:auto; flex:none; }
.th-tabs-row { flex:none; display:flex; align-items:center; gap:10px; flex-wrap:wrap; margin-top:14px; }
.th-tabs { display:inline-flex; gap:2px; padding:2px; border:0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); }
.th-tab { font:inherit; font-size:12.5px; line-height:20px; padding:2px 10px; border:0; background:transparent;
  border-radius: var(--dsw-radius-sm); color: var(--dsw-alias-label-secondary); cursor:pointer; white-space:nowrap; }
.th-tab[aria-pressed='true'] { background: var(--dsw-alias-interactive-bg-active); color: var(--dsw-alias-label-primary); font-weight:500; }
.th-tab:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset:1px; }
.th-hint { font-size:12px; line-height:18px; color:var(--dsw-alias-label-tertiary); }
.th-stat { margin-left:auto; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.th-notice { flex:none; margin-top:12px; font-size:13px; color:var(--dsw-alias-label-secondary); }
.th-board { flex:1; min-height:0; display:flex; gap:10px; align-items:flex-start; margin-top:12px;
  overflow-x:auto; overflow-y:hidden; padding-bottom:10px; }
.th-board--agg { flex-direction:column; align-items:stretch; overflow-x:hidden; overflow-y:auto; gap:10px; }
.th-col { flex:0 0 236px; display:flex; flex-direction:column; min-height:0; max-height:100%;
  border:0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1); }
.th-col--wide { flex:0 0 288px; }
.th-col[data-drop='true'] { outline: 1.5px dashed var(--dsw-alias-state-business-primary); outline-offset:-2px; }
.th-col-head { flex:none; display:flex; align-items:center; gap:6px; padding:8px 10px;
  border-bottom:0.5px solid var(--dsw-alias-border-l2); font-size:12.5px; font-weight:500;
  color: var(--dsw-alias-label-secondary); }
.th-col-title { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.th-count { margin-left:auto; font-family: var(--ds-font-family-code); font-size:11px;
  color: var(--dsw-alias-label-tertiary); font-weight:400; }
.th-col-body { display:flex; flex-direction:column; gap:8px; padding:8px; overflow-y:auto; min-height:0;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2); }
.th-empty { font-size:12px; line-height:18px; color:var(--dsw-alias-label-tertiary);
  padding:8px 6px; text-align:center; border:1px dashed var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md); }
.th-card { position:relative; display:flex; flex-direction:column; gap:4px; padding:8px 10px 8px 11px;
  border:0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-base);
  box-shadow: inset 3px 0 0 var(--th-stripe, var(--dsw-alias-border-l4)); cursor:pointer; }
.th-card:hover { background: var(--dsw-alias-interactive-bg-hover); }
.th-card:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset:1px; }
.th-card[data-dragging='true'] { opacity:0.45; }
.th-card[data-done='true'] { opacity:0.72; }
/* 验收 #4 的 UI 证据：unverified 与 done 视觉强区分 —— 灰色虚线框、无状态色条、无浮起。 */
.th-card[data-unverified='true'] { border:1px dashed var(--dsw-alias-label-caption);
  background: var(--dsw-alias-bg-layer-2); box-shadow:none; }
.th-card[data-unverified='true']:hover { background: var(--dsw-alias-interactive-bg-hover); }
.th-card-top { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.th-id { font-family: var(--ds-font-family-code); font-size:11px; color:var(--dsw-alias-label-tertiary); }
.th-prio { font-family: var(--ds-font-family-code); font-size:10.5px; font-weight:600; line-height:16px;
  padding:0 5px; border-radius: var(--dsw-radius-xs); }
.th-prio[data-prio='P0'] { color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent); }
.th-prio[data-prio='P1'] { color: var(--dsw-alias-state-business-primary); background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent); }
.th-prio[data-prio='P2'] { color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-3); }
.th-due { margin-left:auto; font-family: var(--ds-font-family-code); font-size:11px; color:var(--dsw-alias-label-tertiary); }
.th-due[data-tone='late'] { color: var(--dsw-alias-state-error-primary); font-weight:600; }
.th-due[data-tone='today'] { color: var(--dsw-alias-state-warn-primary); font-weight:600; }
.th-card-title { font-size:13px; line-height:19px; overflow-wrap:anywhere; }
.th-card[data-unverified='true'] .th-card-title { color: var(--dsw-alias-label-secondary); }
.th-card[data-done='true'] .th-card-title { color: var(--dsw-alias-label-secondary); }
.th-card-projs { display:flex; align-items:center; gap:8px; flex-wrap:wrap; font-size:11.5px; color:var(--dsw-alias-label-tertiary); }
.th-pname { display:inline-flex; align-items:center; gap:4px; }
.th-dot { width:8px; height:8px; border-radius:50%; flex:0 0 8px; display:inline-block; background: var(--dsw-alias-label-caption); }
.th-card-note { font-size:11.5px; line-height:17px; color: var(--dsw-alias-state-error-primary); }
.th-card-foot { display:flex; gap:5px; flex-wrap:wrap; margin-top:2px; }
.th-corner { position:absolute; top:-1px; right:-1px; padding:1px 6px; font-size:10px; line-height:16px;
  color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-3);
  border:1px dashed var(--dsw-alias-label-caption); border-radius: 0 var(--dsw-radius-md) 0 var(--dsw-radius-md); }
.th-badge { display:inline-flex; align-items:center; gap:4px; font-size:11px; line-height:16px; padding:0 6px;
  border-radius:999px; border:0.5px solid transparent; white-space:nowrap; }
.th-badge--gray { color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-3); border-color: var(--dsw-alias-border-l2); }
.th-badge--blue { color: var(--dsw-alias-state-business-primary); background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent); }
.th-badge--amber { color: var(--dsw-alias-state-warn-primary); background: var(--dsw-alias-state-warn-tertiary); }
.th-badge--red { color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); }
.th-agg { display:flex; flex-direction:column; border:0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-1); }
.th-agg-note { margin-left:10px; font-size:11.5px; font-weight:400; color:var(--dsw-alias-label-tertiary); }
.th-agg-row { display:grid; gap:8px; grid-template-columns:repeat(auto-fill, minmax(228px, 1fr)); padding:8px; }
.th-scrim { position:fixed; inset:0; z-index:80; display:flex; justify-content:flex-end;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 16%, transparent); }
.th-drawer { width:min(452px, 94vw); height:100%; display:flex; flex-direction:column;
  background: var(--dsw-alias-bg-layer-1); border-left:0.5px solid var(--dsw-alias-border-l2);
  box-shadow: var(--dsw-elevation-prominent); }
.th-drawer-head { flex:none; display:flex; align-items:flex-start; gap:10px; padding:14px 16px;
  border-bottom:0.5px solid var(--dsw-alias-border-l2); }
.th-drawer-main { flex:1; min-width:0; }
.th-drawer-meta { display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:4px; }
.th-drawer-title { margin:0; font-size:15px; line-height:22px; font-weight:500; overflow-wrap:anywhere; }
.th-drawer-body { flex:1; min-height:0; overflow-y:auto; padding:14px 16px; }
.th-drawer-foot { flex:none; display:flex; align-items:center; gap:8px; padding:10px 16px;
  border-top:0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); }
.th-section { margin-bottom:14px; }
.th-section-title { margin:0 0 6px; font-size:11.5px; font-weight:500; letter-spacing:0.02em;
  text-transform:uppercase; color: var(--dsw-alias-label-tertiary); }
.th-btn { font:inherit; font-size:12.5px; line-height:20px; display:inline-flex; align-items:center; gap:6px;
  padding:3px 10px; border:0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); cursor:pointer; }
.th-btn:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset:1px; }
.th-btn:disabled { opacity:0.5; cursor:default; }
.th-btn--primary { background: var(--dsw-alias-button-primary-fill); border-color: transparent;
  color: var(--dsw-alias-label-primary-inverted); }
.th-btn--ghost { background: transparent; border-color: transparent; color: var(--dsw-alias-label-secondary); }
.th-btn--ghost:hover:not(:disabled) { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }
.th-btn--sm { font-size:11.5px; padding:1px 8px; }
.th-btn-row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
@media (hover: hover) {
  .th-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
  .th-btn--primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill)); }
}
.th-iconbtn { flex:none; display:inline-flex; align-items:center; justify-content:center; width:24px; height:24px;
  padding:0; border:0; border-radius: var(--dsw-radius-sm); background:transparent;
  color: var(--dsw-alias-label-tertiary); font-size:16px; line-height:1; cursor:pointer; }
.th-iconbtn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.th-iconbtn:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset:1px; }
.th-chip { display:inline-flex; align-items:center; gap:5px; font-size:11.5px; line-height:18px;
  padding:0 8px; border-radius:999px; color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-3); border:0.5px solid var(--dsw-alias-border-l2); }
.th-field { display:flex; flex-direction:column; gap:4px; margin-bottom:10px; }
.th-label { font-size:12px; line-height:18px; font-weight:500; color: var(--dsw-alias-label-secondary); }
.th-input, .th-textarea, .th-select { font:inherit; font-size:12.5px; box-sizing:border-box; width:100%;
  padding:4px 8px; border:0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); }
.th-textarea { resize:vertical; min-height:62px; line-height:18px; }
.th-input:focus, .th-textarea:focus, .th-select:focus { outline:none;
  border-color: var(--dsw-alias-state-business-primary);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-state-business-primary); }
.th-checks { display:flex; gap:6px; flex-wrap:wrap; }
.th-check { display:inline-flex; align-items:center; gap:5px; font-size:12px; line-height:20px;
  padding:1px 9px; border:0.5px solid var(--dsw-alias-border-l4); border-radius:999px;
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); cursor:pointer; }
.th-check[data-on='true'] { border-color: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-label-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent); }
/* 新建任务里的已归档项目候选：灰显（可选，保存时自动恢复活跃） */
.th-check[data-archived='true'] { opacity:0.62; border-style:dashed; }
.th-check input { margin:0; accent-color: var(--dsw-alias-brand-primary); }
.th-kv { display:grid; grid-template-columns:auto 1fr; gap:5px 14px; margin:0; font-size:12.5px; }
.th-kv dt { color: var(--dsw-alias-label-tertiary); font-family: var(--ds-font-family-code); font-size:11.5px; white-space:nowrap; }
.th-kv dd { margin:0; min-width:0; overflow-wrap:anywhere; }
.th-callout { padding:8px 11px; border:0.5px solid var(--dsw-alias-border-l2); border-left:3px solid var(--dsw-alias-label-tertiary);
  border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); font-size:12.5px;
  color: var(--dsw-alias-label-secondary); }
.th-callout--warn { border-left-color: var(--dsw-alias-state-warn-primary); background: var(--dsw-alias-state-warn-tertiary); }
.th-callout--ok { border-left-color: var(--dsw-alias-state-success-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 8%, transparent); }
.th-callout-title { display:block; font-weight:500; color: var(--dsw-alias-label-primary); margin-bottom:2px; }
.th-note-item { font-size:12px; line-height:18px; color: var(--dsw-alias-label-secondary);
  border-left:2px solid var(--dsw-alias-border-l2); padding-left:9px; margin-bottom:5px; overflow-wrap:anywhere; }
.th-mono { font-family: var(--ds-font-family-code); font-size:11.5px; }
.th-muted { color: var(--dsw-alias-label-tertiary); }
.th-toasts { position:fixed; right:18px; bottom:18px; z-index:90; display:flex; flex-direction:column;
  gap:8px; max-width:min(380px, 90vw); }
.th-toast { border:0.5px solid var(--dsw-alias-border-l3); border-left:3px solid var(--dsw-alias-state-business-primary);
  border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--dsw-elevation-prominent); padding:8px 10px 8px 12px; font-size:12.5px;
  color: var(--dsw-alias-label-primary); display:flex; align-items:flex-start; gap:8px; }
.th-toast[data-tone='warn'] { border-left-color: var(--dsw-alias-state-warn-primary); }
.th-toast[data-tone='ok'] { border-left-color: var(--dsw-alias-state-success-primary); }
.th-toast-text { min-width:0; }
.th-toast-title { display:block; font-weight:500; }
.th-toast-body { color: var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.th-glyph { position:relative; display:inline-flex; align-items:center; justify-content:center; cursor:pointer; }
.th-glyph-badge { position:absolute; top:-5px; right:-6px; min-width:13px; height:13px; box-sizing:border-box;
  padding:0 3px; border-radius:999px; background: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-label-primary-inverted); font-size:9px; font-weight:600; line-height:13px;
  text-align:center; font-family: var(--ds-font-family-code); }
/* ---- 采集导入（候选清单：勾选才入库） ---- */
.th-import-group { border:0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg);
  margin-bottom:10px; overflow:hidden; background: var(--dsw-alias-bg-layer-1); }
.th-import-head { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding:7px 10px;
  background: var(--dsw-alias-bg-layer-2); border-bottom:0.5px solid var(--dsw-alias-border-l2); }
.th-import-group-title { font-size:12.5px; font-weight:500; color: var(--dsw-alias-label-primary); }
.th-import-list { display:flex; flex-direction:column; }
.th-import-item { display:flex; align-items:flex-start; gap:8px; padding:7px 10px; cursor:pointer;
  border-bottom:0.5px solid var(--dsw-alias-border-l1); }
.th-import-item:last-child { border-bottom:0; }
.th-import-item:hover { background: var(--dsw-alias-interactive-bg-hover); }
.th-import-item input { flex:none; margin:2px 0 0; accent-color: var(--dsw-alias-brand-primary); }
.th-import-main { flex:1; min-width:0; display:flex; flex-direction:column; gap:3px; }
.th-import-title { font-size:12.5px; line-height:18px; overflow-wrap:anywhere; color: var(--dsw-alias-label-primary); }
.th-import-item[data-sub='true'] .th-import-title { padding-left:14px; border-left:2px solid var(--dsw-alias-border-l3); }
/* 带风险旗标的候选（备忘/图片）默认不勾、整体降权，避免误抓进看板。 */
.th-import-item[data-risky='true'] .th-import-title { color: var(--dsw-alias-label-secondary); }
.th-import-meta { display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-size:11px;
  color: var(--dsw-alias-label-tertiary); }
.th-import-picked { font-family: var(--ds-font-family-code); font-size:11px;
  color: var(--dsw-alias-label-tertiary); }
.th-import-empty { padding:8px 10px; font-size:12px; line-height:18px; color: var(--dsw-alias-label-tertiary); }
.th-import-note { padding:6px 10px; font-size:11px; line-height:16px; background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-tertiary); border-bottom:0.5px solid var(--dsw-alias-border-l1); }
/* ---- 新建项目（建议清单） ---- */
.th-sug-list { display:flex; flex-direction:column; border:0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md); overflow:hidden; background: var(--dsw-alias-bg-layer-1); }
.th-sug-item { display:flex; align-items:center; gap:6px; padding:5px 8px;
  border-bottom:0.5px solid var(--dsw-alias-border-l1); }
.th-sug-item:last-child { border-bottom:0; }
.th-sug-item[data-on='false'] .th-sug-title { opacity:.6; }
.th-sug-item input[type='checkbox'] { flex:none; margin:0; accent-color: var(--dsw-alias-brand-primary); }
.th-sug-title { flex:1; min-width:0; font-size:12px; padding:2px 6px; }
.th-sug-prio { flex:none; width:76px; font-size:12px; padding:2px 4px; }
/* ---- 子任务折叠 ---- */
.th-count--sub { margin-left:4px; }
.th-card-sub-head { display:flex; align-items:center; gap:5px; margin-top:2px; padding:2px 0;
  font-size:11.5px; line-height:17px; color: var(--dsw-alias-label-secondary);
  border-top:0.5px dashed var(--dsw-alias-border-l2); cursor:pointer; }
.th-card-sub-head:hover { color: var(--dsw-alias-label-primary); }
.th-card-sub-head:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset:1px; }
.th-caret { font-family: var(--ds-font-family-code); font-size:10px; color: var(--dsw-alias-label-tertiary); }
.th-sub-done { margin-left:auto; font-family: var(--ds-font-family-code); font-size:10.5px;
  color: var(--dsw-alias-label-tertiary); }
.th-sub-list { display:flex; flex-direction:column; gap:2px; margin:2px 0 2px 0; padding:4px 6px;
  border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-2); }
.th-sub-item { display:flex; align-items:center; gap:5px; padding:2px 4px; border-radius: var(--dsw-radius-xs);
  font-size:11.5px; line-height:17px; cursor:pointer; color: var(--dsw-alias-label-secondary); }
.th-sub-item:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.th-sub-item:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset:1px; }
.th-sub-item[data-done='true'] .th-sub-title { text-decoration: line-through; color: var(--dsw-alias-label-tertiary); }
.th-sub-title { min-width:0; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.th-sub-item .th-due { margin-left:auto; font-size:10.5px; }
.th-due[data-sub-due='true'] { font-style:italic; }
/* ---- 批量改期弹层 ---- */
.th-pop-wrap { position:relative; display:inline-flex; }
.th-pop { position:absolute; top:calc(100% + 6px); left:0; z-index:40; width:332px;
  display:flex; flex-direction:column; gap:8px; padding:10px 12px;
  border:0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-2); box-shadow: var(--dsw-elevation-prominent); }
.th-pop-title { font-size:12.5px; font-weight:500; }
.th-pop-rules { display:flex; flex-direction:column; gap:2px; }
.th-pop-rule { display:flex; align-items:center; gap:6px; padding:2px 6px; border-radius: var(--dsw-radius-sm);
  font-size:12px; color: var(--dsw-alias-label-secondary); cursor:pointer; }
.th-pop-rule[data-on='true'] { background: var(--dsw-alias-interactive-bg-active); color: var(--dsw-alias-label-primary); }
.th-pop-rule input { margin:0; accent-color: var(--dsw-alias-brand-primary); }
.th-pop-list { display:flex; flex-direction:column; gap:2px; max-height:132px; overflow-y:auto;
  padding:4px 0; border-top:0.5px solid var(--dsw-alias-border-l2); border-bottom:0.5px solid var(--dsw-alias-border-l2); }
.th-pop-item { font-size:11.5px; line-height:17px; color: var(--dsw-alias-label-secondary);
  overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.th-pop-more { font-size:11px; color: var(--dsw-alias-label-tertiary); }
.th-pop-hint { font-size:11px; line-height:16px; color: var(--dsw-alias-label-tertiary); }
.th-pop-foot { display:flex; gap:8px; align-items:center; }
/* ---- 状态条（登录失效 / 错误） ---- */
.th-state-bar { flex:none; display:flex; align-items:center; gap:10px; margin-top:10px; padding:8px 12px;
  border:0.5px solid var(--dsw-alias-border-l3); border-left:3px solid var(--dsw-alias-state-warn-primary);
  border-radius: var(--dsw-radius-md); background: var(--dsw-alias-state-warn-tertiary);
  color: var(--dsw-alias-label-primary); font-size:12.5px; }
.th-state-bar[data-kind='error'] { border-left-color: var(--dsw-alias-state-error-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent); }
.th-state-bar[data-kind='info'] { border-left-color: var(--dsw-alias-state-business-primary);
  background: var(--dsw-alias-bg-layer-2); }
.th-state-bar > button { flex:none; }
.th-sync-note { font-size:11px; }
/* ---- 项目行式视图 ---- */
.th-rows { flex:1; min-height:0; display:flex; flex-direction:column; gap:8px; margin-top:12px;
  overflow-y:auto; padding-bottom:8px; }
.th-row { display:flex; align-items:stretch; gap:0;
  border:0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1); }
.th-row[data-over='true'] { outline:1.5px dashed var(--dsw-alias-state-business-primary); outline-offset:-2px; }
.th-row[data-highlight='true'] { box-shadow: inset 0 0 0 1.5px var(--dsw-alias-state-business-primary); }
.th-row-head { flex:0 0 236px; display:flex; flex-direction:column; gap:4px; padding:8px 10px;
  border-right:0.5px solid var(--dsw-alias-border-l2); min-width:0; }
.th-row-top { display:flex; align-items:center; gap:6px; min-width:0; }
.th-row-grip { flex:none; cursor:grab; padding:0 3px; border-radius: var(--dsw-radius-xs);
  color: var(--dsw-alias-label-tertiary); font-family: var(--ds-font-family-code);
  font-size:11px; letter-spacing:-1px; user-select:none; }
.th-row-grip:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.th-row-name { font-size:12.5px; font-weight:500; min-width:0; overflow:hidden;
  text-overflow:ellipsis; white-space:nowrap; }
.th-row-meta { display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-size:11px;
  color: var(--dsw-alias-label-tertiary); }
.th-row-fold { flex:none; margin-left:auto; width:18px; height:18px; padding:0; border:0;
  border-radius: var(--dsw-radius-xs); background:transparent; color: var(--dsw-alias-label-tertiary);
  cursor:pointer; font-family: var(--ds-font-family-code); font-size:10px; line-height:1; }
.th-row-fold:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.th-row-body { flex:1; min-width:0; display:flex; gap:8px; align-items:flex-start; padding:8px;
  overflow-x:auto; --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2); }
.th-row-card { flex:0 0 240px; min-width:0; }
.th-row-empty { font-size:12px; line-height:18px; color: var(--dsw-alias-label-tertiary); padding:8px 4px; }
.th-row-done { flex:none; padding:0 6px; font:inherit; font-size:10.5px; line-height:16px; cursor:pointer;
  border-radius:999px; border:0.5px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary); }
.th-row-done[aria-pressed='true'] { border-color: var(--dsw-alias-state-success-primary);
  color: var(--dsw-alias-state-success-primary); }
.th-row-done:hover { background: var(--dsw-alias-interactive-bg-hover); }
/* 已折叠的 done 列：一行可点的占位 */
.th-col-folded { width:100%; padding:10px 6px; font:inherit; font-size:11.5px; line-height:17px; cursor:pointer;
  border:1px dashed var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md);
  background: transparent; color: var(--dsw-alias-label-tertiary); }
.th-col-folded:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
/* ---- 项目行操作菜单 / 归档 ---- */
.th-row-actions { margin-left:auto; flex:none; display:inline-flex; align-items:center; gap:4px; position:relative; }
.th-row-menu-btn { width:20px; height:18px; padding:0; border:0; border-radius: var(--dsw-radius-xs); background:transparent;
  color: var(--dsw-alias-label-tertiary); cursor:pointer; font-size:12px; line-height:1; }
.th-row-menu-btn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.th-row-menu { position:absolute; top:20px; right:0; z-index:30; width:200px; display:flex; flex-direction:column; gap:3px;
  padding:6px; border:0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2); box-shadow: var(--dsw-elevation-prominent); }
.th-row-menu > button { text-align:left; }
.th-row-menu .th-input { font-size:12px; }
.th-row-menu-error { font-size:11px; line-height:15px; color: var(--dsw-alias-state-error-primary); }
.th-row-archived { opacity:0.72; }
.th-row-archived .th-row-name { color: var(--dsw-alias-label-tertiary); }
.th-archived-toggle { flex:none; align-self:flex-start; }
/* ---- 周报 ---- */
.th-report { flex:1; min-height:0; display:flex; flex-direction:column; gap:14px; overflow-y:auto; margin-top:12px;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2); }
.th-kpis { display:grid; grid-template-columns:repeat(auto-fit, minmax(140px, 1fr)); gap:10px; }
.th-kpi { display:flex; flex-direction:column; gap:2px; padding:10px 12px;
  border:0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-1); }
.th-kpi-value { font-size:22px; line-height:28px; font-weight:600; font-family: var(--ds-font-family-code); }
.th-kpi-label { font-size:11.5px; color: var(--dsw-alias-label-tertiary); }
.th-kpi[data-tone='done'] .th-kpi-value { color: var(--dsw-alias-state-success-primary); }
.th-kpi[data-tone='created'] .th-kpi-value { color: var(--dsw-alias-state-business-primary); }
.th-kpi[data-tone='overdue'] .th-kpi-value { color: var(--dsw-alias-state-error-primary); }
.th-kpi[data-tone='warn'] .th-kpi-value { color: var(--dsw-alias-state-warn-primary); }
.th-kpi--btn { border:0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-base); cursor:pointer; text-align:left; font:inherit; }
.th-kpi--btn:hover { background: var(--dsw-alias-interactive-bg-hover); }
.th-rep-table { width:100%; border-collapse:collapse; font-size:12px; }
.th-rep-table th, .th-rep-table td { text-align:right; padding:6px 8px;
  border-bottom:0.5px solid var(--dsw-alias-border-l1); }
.th-rep-table th:first-child, .th-rep-table td:first-child { text-align:left; }
.th-rep-table th { color: var(--dsw-alias-label-tertiary); font-weight:500; }
.th-rep-table tr[data-current='true'] td { color: var(--dsw-alias-label-primary); font-weight:600; }
.th-rep-table tr[data-tone='overdue'] td { color: var(--dsw-alias-state-error-primary); }
.th-rep-table tr[data-tone='waiting'] td { color: var(--dsw-alias-state-warn-primary); }
.th-rep-bars { display:flex; flex-direction:column; gap:6px; }
.th-rep-bar { display:flex; align-items:center; gap:8px; font-size:11.5px; color: var(--dsw-alias-label-secondary); }
.th-rep-bar-name { flex:0 0 130px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.th-rep-bar-track { flex:1; height:12px; border-radius:999px; background: var(--dsw-alias-bg-layer-2); overflow:hidden; }
.th-rep-bar-fill { height:100%; border-radius:999px; background: var(--dsw-alias-state-business-primary); }
.th-rep-bar-value { flex:none; font-family: var(--ds-font-family-code); color: var(--dsw-alias-label-tertiary); }
/* 公司周报：等宽、原样换行、可滚动 */
.th-company-text { margin:0; padding:10px 12px; border:0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary); font-family: var(--ds-font-family-code);
  font-size:12px; line-height:19px; white-space:pre-wrap; overflow-wrap:anywhere;
  max-height:340px; overflow:auto; --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2); }
/* 里程碑挖掘 */
.th-ms-row { padding:8px; margin-bottom:8px; border:0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-1); }
.th-ms-row[data-on='false'] { opacity:0.72; }
.th-ms-head { display:flex; align-items:center; gap:6px; margin-bottom:5px; }
.th-ms-head input[type='checkbox'] { flex:none; margin:0; accent-color: var(--dsw-alias-brand-primary); }
.th-ms-name { flex:1; min-width:0; font-size:12.5px; font-weight:500;
  overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.th-ms-meta { display:flex; gap:6px; flex-wrap:wrap; font-size:11px; color: var(--dsw-alias-label-tertiary); }
.th-ms-chip { display:inline-flex; align-items:center; gap:3px; padding:0 6px; border-radius:999px;
  border:0.5px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-secondary); font-family: var(--ds-font-family-code); font-size:10.5px; line-height:16px; }
.th-ms-chip[data-empty='true'] { color: var(--dsw-alias-label-tertiary); background: transparent; }
.th-ms-detail { margin-top:6px; padding-top:6px; border-top:0.5px dashed var(--dsw-alias-border-l2);
  display:flex; flex-direction:column; gap:4px; }
.th-ms-cand { font-size:11px; line-height:16px; color: var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.th-ms-cand-meta { font-family: var(--ds-font-family-code); font-size:10px; color: var(--dsw-alias-label-tertiary); }
/* ---- 疑似重复 ---- */
.th-dup-pair { border:0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg);
  padding:8px; margin-bottom:8px; background: var(--dsw-alias-bg-layer-1); }
.th-dup-reason { font-size:11px; color: var(--dsw-alias-label-tertiary); margin-bottom:6px; }
/* 来源行：docs.a ↔ docs.b */
.th-dup-docs { display:flex; gap:4px; flex-wrap:wrap; align-items:baseline; margin-bottom:6px;
  font-size:10.5px; line-height:15px; color: var(--dsw-alias-label-tertiary); }
.th-dup-doc { font-family: var(--ds-font-family-code); overflow-wrap:anywhere; word-break:break-all; }
.th-dup-grid { display:grid; grid-template-columns:1fr auto 1fr; gap:6px; align-items:stretch; }
.th-dup-side { display:flex; flex-direction:column; gap:3px; min-width:0; padding:6px;
  border:0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md); }
.th-dup-title { font-size:12px; line-height:17px; overflow-wrap:anywhere; }
.th-dup-meta { display:flex; gap:4px; flex-wrap:wrap; font-size:10.5px; color: var(--dsw-alias-label-tertiary); }
.th-dup-vs { align-self:center; font-size:10px; color: var(--dsw-alias-label-tertiary); }
.th-dup-actions { display:flex; justify-content:center; gap:6px; margin-top:4px; flex-wrap:wrap; }
/* 重复对里的完整信息栏 */
.th-dup-side { overflow:hidden; }
.th-dup-side--same { border-color: var(--dsw-alias-state-success-primary); }
.th-dup-side-head { display:flex; align-items:center; gap:6px; }
.th-dup-same { font-size:10px; line-height:15px; padding:0 5px; border-radius:999px;
  color: var(--dsw-alias-state-success-primary);
  border:0.5px solid color-mix(in srgb, var(--dsw-alias-state-success-primary) 50%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent); }
.th-dup-fields { display:flex; flex-direction:column; gap:2px; }
.th-df { display:grid; grid-template-columns:52px minmax(0, 1fr); gap:2px 6px; align-items:start;
  font-size:11px; line-height:16px; color: var(--dsw-alias-label-secondary); }
.th-df-label { color: var(--dsw-alias-label-tertiary); white-space:nowrap; }
.th-df-value { min-width:0; overflow-wrap:anywhere; display:flex; flex-direction:column; gap:2px; }
.th-df-block { margin-top:3px; }
.th-dup-ref { font-family: var(--ds-font-family-code); font-size:10px; line-height:15px;
  color: var(--dsw-alias-label-tertiary); overflow-wrap:anywhere; word-break:break-all; }
.th-dup-title { font-size:12px; line-height:17px; overflow-wrap:anywhere; white-space:normal; }
.th-dup-mark { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 38%, transparent);
  color: var(--dsw-alias-label-primary); border-radius:2px; padding:0 1px; }
/* ---- 经验模板 ---- */
.th-tpl-item { display:flex; flex-direction:column; gap:3px; padding:6px 8px; margin-bottom:6px;
  border:0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1); }
.th-tpl-head { display:flex; align-items:center; gap:6px; }
.th-tpl-name { min-width:0; font-size:12.5px; font-weight:500; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.th-tpl-meta { display:flex; gap:6px; flex-wrap:wrap; font-size:11px; color: var(--dsw-alias-label-tertiary); }
/* 模板编辑 / 候选编辑 */
.th-tpl-edit { display:flex; flex-direction:column; gap:5px; margin-top:6px; padding-top:6px;
  border-top:0.5px dashed var(--dsw-alias-border-l2); }
.th-tpl-row { display:flex; align-items:center; gap:5px; min-width:0; }
.th-tpl-row .th-input { font-size:11.5px; padding:2px 6px; }
.th-tpl-row .th-select { width:66px; font-size:11.5px; padding:2px 4px; }
.th-tpl-days { width:56px; flex:none; }
.th-cand { padding:8px; margin-bottom:8px; border:0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-1); }
.th-cand[data-on='false'] { opacity:0.62; }
.th-cand-head { display:flex; align-items:center; gap:6px; margin-bottom:5px; }
.th-cand-head input[type='checkbox'] { flex:none; margin:0; accent-color: var(--dsw-alias-brand-primary); }
.th-cand-items { display:flex; flex-direction:column; gap:3px; }
.th-cand-evidence { margin-top:4px; font-size:10.5px; line-height:15px; color: var(--dsw-alias-label-tertiary);
  overflow-wrap:anywhere; }
.th-scan-summary { font-family: var(--ds-font-family-code); font-size:11px; color: var(--dsw-alias-label-tertiary); }
.th-merge-row { display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin:8px 0;
  font-size:12px; color: var(--dsw-alias-label-secondary); }
.th-merge-row input[type='checkbox'] { margin:0; accent-color: var(--dsw-alias-brand-primary); }
/* ---- 时间轴 ---- */
.th-tl { flex:1; min-height:0; display:flex; flex-direction:column; margin-top:12px; }
.th-board--tl { flex:1; min-height:0; display:flex; flex-direction:column; overflow:hidden; margin-top:0; }
.th-tl-bar { flex:none; display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:8px; }
.th-tl-scroll { flex:1; min-height:0; overflow:auto; border:0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-1);
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2); }
.th-tl-scale { position:sticky; top:0; z-index:3; display:flex; background: var(--dsw-alias-bg-layer-2);
  border-bottom:0.5px solid var(--dsw-alias-border-l3); }
.th-tl-corner { position:sticky; left:0; z-index:4; flex:0 0 236px;
  background: var(--dsw-alias-bg-layer-2); border-right:0.5px solid var(--dsw-alias-border-l2); }
.th-tl-days { position:relative; display:flex; flex:0 0 auto; }
.th-tl-day { flex:0 0 auto; box-sizing:border-box; height:30px; display:flex; align-items:center;
  justify-content:center; font-family: var(--ds-font-family-code); font-size:10px;
  color: var(--dsw-alias-label-tertiary); border-right:0.5px solid var(--dsw-alias-border-l1); }
.th-tl-day[data-week-start='true'] { color: var(--dsw-alias-label-secondary); font-weight:600;
  border-left:0.5px solid var(--dsw-alias-border-l3); white-space:nowrap; }
.th-tl-day[data-today='true'] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);
  color: var(--dsw-alias-state-business-primary); }
.th-tl-row { display:flex; border-bottom:0.5px solid var(--dsw-alias-border-l1); }
.th-tl-row:last-child { border-bottom:0; }
.th-tl-row-head { position:sticky; left:0; z-index:2; flex:0 0 236px; display:flex;
  flex-direction:column; gap:3px; padding:7px 10px; background: var(--dsw-alias-bg-layer-1);
  border-right:0.5px solid var(--dsw-alias-border-l2); }
.th-tl-track { position:relative; flex:0 0 auto; min-height:38px; }
.th-tl-grid-line { position:absolute; top:0; bottom:0; width:0;
  border-left:0.5px solid var(--dsw-alias-border-l1); }
.th-tl-today-line { position:absolute; top:0; bottom:0; width:0;
  border-left:2px solid var(--dsw-alias-state-business-primary); z-index:2; }
/* ≥90 天档：刻度按月，季度加粗 */
.th-tl-month { font-size:10px; color: var(--dsw-alias-label-secondary); }
.th-tl-month[data-quarter='true'] { font-weight:600; color: var(--dsw-alias-label-primary);
  border-left:0.5px solid var(--dsw-alias-border-l3); }
.th-tl-grid-line[data-quarter='true'] { border-left:1px solid var(--dsw-alias-border-l3); }
.th-tl-bar-item { position:absolute; top:6px; height:22px; box-sizing:border-box; display:flex;
  align-items:center; gap:4px; padding:0 6px; border-radius: var(--dsw-radius-sm);
  border:0.5px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-primary); font-size:10.5px; line-height:20px; overflow:hidden;
  white-space:nowrap; cursor:pointer; }
.th-tl-bar-item[data-prio='P0'] { border-color: var(--dsw-alias-state-error-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 16%, transparent); }
.th-tl-bar-item[data-prio='P1'] { border-color: var(--dsw-alias-state-warn-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 18%, transparent); }
.th-tl-bar-item[data-prio='P2'] { border-color: var(--dsw-alias-border-l4);
  background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-secondary); }
.th-tl-bar-item[data-done='true'] { opacity:0.72; border-color: var(--dsw-alias-state-success-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 18%, transparent); }
.th-tl-bar-item[data-unverified='true'] { border:1px dashed var(--dsw-alias-label-caption);
  background: var(--dsw-alias-bg-layer-2); }
.th-tl-bar-item[data-waiting='true'] { border-right:2px dashed var(--dsw-alias-state-warn-primary); }
.th-tl-clip { flex:none; font-size:9px; color: var(--dsw-alias-label-secondary); }
.th-tl-bar-text { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.th-tl-project-bar { position:absolute; top:6px; height:22px; box-sizing:border-box; display:flex;
  align-items:center; padding:0 6px; border-radius: var(--dsw-radius-sm);
  border:0.5px solid var(--dsw-alias-state-business-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent);
  font-size:10.5px; color: var(--dsw-alias-label-primary); white-space:nowrap; overflow:hidden; cursor:pointer; }
.th-tl-project-bar[data-nowindow='true'] { border-style:dashed; border-color: var(--dsw-alias-label-caption);
  background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-secondary); }
/* 归档项目：区间条虚线灰阶，头部淡显（与按项目视图的归档行一致） */
.th-tl-project-bar[data-archived='true'] { border-style:dashed; border-color: var(--dsw-alias-border-l4);
  background: color-mix(in srgb, var(--dsw-alias-label-caption) 10%, transparent);
  color: var(--dsw-alias-label-secondary); }
.th-tl-row[data-archived='true'] .th-row-name { color: var(--dsw-alias-label-tertiary); }
/* 未结束项目：活跃段之后到 deadline 的计划区间（虚线空底） */
.th-tl-project-bar[data-tail='true'] { border-style:dashed;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 6%, transparent); }
/* ---- 负责人 ---- */
.th-owner-chip { display:inline-flex; align-items:center; gap:3px; font-size:10.5px; line-height:16px;
  padding:0 6px; border-radius:999px; border:0.5px solid var(--dsw-alias-border-l3);
  color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-3); white-space:nowrap; }
.th-watch-chip { display:inline-flex; align-items:center; gap:3px; font-size:10.5px; line-height:16px;
  padding:0 6px; border-radius:999px; border:0.5px solid var(--dsw-alias-border-l3);
  color: var(--dsw-alias-label-tertiary); background: transparent; white-space:nowrap; }
.th-watch-chip[data-on='true'] { color: var(--dsw-alias-state-warn-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 50%, transparent);
  background: var(--dsw-alias-state-warn-tertiary); }
.th-select--owner { width:auto; max-width:190px; }
/* ---- 来源徽标（网页 / 笔记 / 手动） ---- */
.th-src-chip { display:inline-flex; align-items:center; gap:3px; font-size:10px; line-height:15px;
  padding:0 6px; border-radius:999px; white-space:nowrap;
  color: var(--th-src, var(--dsw-alias-label-secondary));
  border:0.5px solid color-mix(in srgb, var(--th-src, var(--dsw-alias-border-l3)) 45%, transparent);
  background: color-mix(in srgb, var(--th-src, transparent) 10%, transparent); }
.th-src-dot { display:inline-block; width:6px; height:6px; border-radius:50%; flex:0 0 6px;
  background: var(--th-src, var(--dsw-alias-label-caption)); }
.th-actions { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-left:auto; }
/* ---- 描述展示态（pre-wrap 文本行 + 内联附件缩略图） ---- */
.th-detail-view { display:flex; flex-direction:column; gap:2px; padding:8px 10px; border:0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); }
.th-detail-line { font-size:12.5px; line-height:19px; color: var(--dsw-alias-label-primary);
  white-space:pre-wrap; overflow-wrap:anywhere; }
.th-detail-blank { height:10px; }
.th-detail-img { display:flex; }
.th-detail-img > img { max-width:min(280px, 100%); max-height:200px; border:0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-3); cursor:zoom-in; display:block; }
.th-detail-img > img:hover { outline: 1px solid var(--dsw-alias-state-business-primary); }
.th-detail-img > span { font-size:11.5px; line-height:18px; color: var(--dsw-alias-label-tertiary); }
/* ---- 附件缩略图网格 ---- */
.th-att-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(128px, 1fr)); gap:8px; }
.th-att-item { margin:0; display:flex; flex-direction:column; gap:3px; }
.th-att-thumb { padding:0; border:0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-3); cursor:zoom-in; display:flex; align-items:center; justify-content:center;
  height:88px; overflow:hidden; }
.th-att-thumb img { max-width:100%; max-height:88px; display:block; }
.th-att-thumb:hover { outline: 1px solid var(--dsw-alias-state-business-primary); }
.th-att-cap { display:flex; align-items:center; gap:4px; min-width:0; font-size:10.5px; line-height:15px;
  color: var(--dsw-alias-label-tertiary); }
.th-att-name { min-width:0; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.th-att-size { flex:none; font-family: var(--ds-font-family-code); }
/* ---- 大图灯箱：整屏覆盖，点空白处关闭 ---- */
.th-lightbox { position:fixed; inset:0; z-index:95; display:flex; align-items:center; justify-content:center;
  background: color-mix(in srgb, #000 72%, transparent); cursor:zoom-out; }
.th-lightbox img { max-width:92vw; max-height:92vh; border-radius: var(--dsw-radius-md); background:#fff; cursor:default; }
.th-lightbox-close { position:absolute; top:14px; right:14px; width:32px; height:32px; font-size:20px;
  color:#fff; background: color-mix(in srgb, #000 45%, transparent); }
/* ---- 搜索抽屉：本地即时搜索 + AI 自然语言检索 ---- */
.th-search-bar { display:flex; gap:6px; align-items:center; }
.th-search-bar input[type='search'] { flex:1; }
.th-search-section { margin-top:10px; }
.th-search-list { display:flex; flex-direction:column; gap:2px; margin-top:4px; }
.th-search-row { display:flex; align-items:center; gap:8px; padding:5px 8px; border-radius: var(--dsw-radius-sm);
  cursor:pointer; min-width:0; }
.th-search-row:hover { background: var(--dsw-alias-bg-layer-2); }
.th-search-id { flex:none; font-family: var(--ds-font-family-code); font-size:11px;
  color: var(--dsw-alias-label-tertiary); }
.th-search-status { flex:none; font-size:11px; }
.th-search-title { min-width:0; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.th-search-proj, .th-search-due { flex:none; font-size:11px; color: var(--dsw-alias-label-tertiary); }
.th-search-reason { flex:none; max-width:44%; font-size:11px; color: var(--dsw-alias-label-tertiary);
  overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
/* ---- 任务抽屉：✨ AI 分析面板 ---- */
.th-ai-panel { margin-top:6px; padding:8px 10px; border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-layer-3); display:flex; flex-direction:column; gap:6px; }
.th-ai-summary { margin:0; line-height:1.5; }
.th-ai-list { margin:0; padding-left:18px; display:flex; flex-direction:column; gap:3px; }
.th-ai-list li { line-height:1.45; }
`;

    // ---------------- 纯工具 ----------------
    const pad2 = (n) => (n < 10 ? '0' : '') + n;
    const clockNow = () => {
      const now = new Date();
      return pad2(now.getHours()) + ':' + pad2(now.getMinutes()) + ':' + pad2(now.getSeconds());
    };
    const messageOf = (error) => (error instanceof Error ? error.message : String(error));

    function parseDate(value) {
      if (value === null || value === undefined || value === '') return null;
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? null : date;
    }
    function startOfDay(value) {
      const date = new Date(value);
      date.setHours(0, 0, 0, 0);
      return date;
    }
    function fmtDateTime(value) {
      const date = parseDate(value);
      if (date === null) return '—';
      return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate())
        + ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
    }
    function fmtShort(value) {
      const date = parseDate(value);
      if (date === null) return '';
      return pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()) + ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
    }
    function toLocalInput(value) {
      const date = parseDate(value);
      if (date === null) return '';
      return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate())
        + 'T' + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
    }

    // FileReader → 纯 base64（去掉 data:image/...;base64, 前缀）
    function readFileBase64(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const text = String(reader.result || '');
          const comma = text.indexOf(',');
          resolve(comma >= 0 ? text.slice(comma + 1) : '');
        };
        reader.onerror = () => { reject(reader.error || new Error('read failed')); };
        reader.readAsDataURL(file);
      });
    }

    // 字节数 → B/KB/MB（附件卡片副标题）
    function fmtBytes(value) {
      const n = typeof value === 'number' && Number.isFinite(value) ? value : 0;
      if (n < 1024) return String(n) + ' B';
      if (n < 1024 * 1024) return String(Math.max(1, Math.round(n / 1024))) + ' KB';
      return (Math.round(n / 10485.76) / 100).toFixed(2).replace(/0+$/, '').replace(/\.$/, '') + ' MB';
    }
    function priorityScore(priority) {
      const index = PRIORITY_ORDER.indexOf(priority);
      return index === -1 ? 1 : index;
    }
    function dueMs(task) {
      const date = parseDate(task && task.due);
      return date === null ? Infinity : date.getTime();
    }
    function sortTasks(list) {
      return list.slice().sort((a, b) => {
        const delta = priorityScore(a && a.priority) - priorityScore(b && b.priority);
        if (delta !== 0) return delta;
        return dueMs(a) - dueMs(b);
      });
    }
    function projectShort(project) {
      if (project === null || project === undefined) return '?';
      const name = typeof project.name === 'string' ? project.name : '';
      const tail = name.split('/').pop();
      return tail === '' ? String(project.id || '?') : tail;
    }
    function colorOf(project) {
      return project !== null && project !== undefined && typeof project.color === 'string' && project.color !== ''
        ? project.color
        : 'var(--dsw-alias-label-caption)';
    }
    function openDependencies(task, taskById) {
      const depends = Array.isArray(task && task.depends) ? task.depends : [];
      return depends.filter((id) => {
        const other = taskById.get(id);
        return other === undefined || other === null || other.status !== 'done';
      });
    }
    // 周报活跃周（project.active_weeks，Host /projects/activity 写入）→ 连续段：
    // 相邻周 ≤8 天并为一段，更大的间隙是真实空档，时间轴如实断开。
    // 每段向后延展 6 天（活跃的那周画满一周）。无数据返回 null（调用方退回单条跨度条）。
    function activitySegments(project) {
      const weeks = project !== null && project !== undefined && Array.isArray(project.active_weeks) ? project.active_weeks : [];
      const times = [];
      for (const week of weeks) {
        const date = parseDate(week);
        if (date !== null) times.push(date.getTime());
      }
      if (times.length === 0) return null;
      times.sort((a, b) => a - b);
      const runs = [];
      for (const time of times) {
        const last = runs[runs.length - 1];
        if (last !== undefined && time - last.end <= 8 * 86400000) last.end = time;
        else runs.push({ start: time, end: time });
      }
      return runs.map((run) => ({ start: run.start, end: run.end + 6 * 86400000 }));
    }
    // depends 编辑器的候选状态：非 done、也未进验收流程的任务
    const DEP_CANDIDATE_STATUSES = ['todo', 'doing', 'waiting', 'blocked'];
    // depends chip / 下拉里的标题截断：保留前缀认出任务即可，避免把下拉撑爆
    function shortTitle(value, max) {
      const text = String(value === null || value === undefined ? '' : value);
      const limit = max === undefined ? 12 : max;
      return text.length > limit ? text.slice(0, limit) + '…' : text;
    }
    function dueTodayCount(tasks) {
      const limit = startOfDay(new Date()).getTime() + 86400000;
      return tasks.filter((task) => {
        if (task === null || task === undefined || task.status === 'done') return false;
        const date = parseDate(task.due);
        return date !== null && date.getTime() < limit;
      }).length;
    }
    function badgeCount(data) {
      if (data === null || data === undefined) return 0;
      // 口径 = 今日到期 ∪ 逾期（去重并集）。Host 的 today.due 是「同一本地日」、today.overdue 是
      // 「已过时刻」，二者相加会把「今天但时刻已过」的任务算两次（lib/api.js todayCounts），
      // 所以有 tasks 明细时按明细算，只有拿不到明细时才退回 today。
      const tasks = Array.isArray(data.tasks) ? data.tasks : null;
      if (tasks !== null) return dueTodayCount(tasks);
      const today = data.today !== null && typeof data.today === 'object' ? data.today : {};
      const due = Number(today.due);
      const overdue = Number(today.overdue);
      if (!Number.isFinite(due) && !Number.isFinite(overdue)) return 0;
      return Math.max(0, (Number.isFinite(due) ? due : 0) + (Number.isFinite(overdue) ? overdue : 0));
    }

    // 把扁平的 tasks 摊成「顶层 + 子任务树」：parent 指向存在的任务即为子任务。
    // 成环/孤儿一律提为顶层，保证任何任务都不会因为父子关系而从看板上消失。
    function buildTaskTree(tasks) {
      const byId = new Map();
      for (const task of tasks) {
        if (task !== null && task !== undefined && typeof task.id === 'string') byId.set(task.id, task);
      }
      const childrenByParent = new Map();
      const roots = [];
      for (const task of byId.values()) {
        const parentId = typeof task.parent === 'string' ? task.parent : null;
        if (parentId !== null && parentId !== task.id && byId.has(parentId)) {
          const list = childrenByParent.get(parentId);
          if (list === undefined) childrenByParent.set(parentId, [task]);
          else list.push(task);
        } else {
          roots.push(task);
        }
      }
      const reachable = new Set();
      const stack = roots.map((task) => task.id);
      while (stack.length > 0) {
        const id = stack.pop();
        if (reachable.has(id)) continue;
        reachable.add(id);
        for (const child of childrenByParent.get(id) || []) stack.push(child.id);
      }
      for (const task of byId.values()) {
        if (!reachable.has(task.id)) roots.push(task);
      }
      const rootIds = new Set(roots.map((task) => task.id));
      const children = [];
      for (const task of byId.values()) if (!rootIds.has(task.id)) children.push(task);
      return { byId, childrenByParent, roots, children };
    }

    // 本地时间 → 带时区的 ISO（如 2026-12-01T18:00:00+08:00），Host 与用户看到的是同一个时刻。
    function isoWithOffset(date) {
      const offsetMinutes = -date.getTimezoneOffset();
      const sign = offsetMinutes >= 0 ? '+' : '-';
      const absolute = Math.abs(offsetMinutes);
      return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate())
        + 'T' + pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':00'
        + sign + pad2(Math.floor(absolute / 60)) + ':' + pad2(absolute % 60);
    }

    // ---------------- REST ----------------
    async function requestJson(path, body) {
      const init = {
        method: body === undefined ? 'GET' : 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { [TRUST_HEADER]: '1' },
      };
      if (body !== undefined) {
        init.headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const response = await fetch(API_BASE + path, init);
      const text = await response.text();
      let payload;
      try {
        payload = text === '' ? {} : JSON.parse(text);
      } catch (error) {
        payload = { ok: false, error: text.slice(0, 200) || ('HTTP ' + response.status) };
      }
      if (!response.ok) throw new Error((payload && payload.error) ? payload.error : ('HTTP ' + response.status));
      if (payload !== null && typeof payload === 'object' && payload.ok === false) {
        throw new Error(payload.error || payload.message || ('HTTP ' + response.status));
      }
      return payload === null || typeof payload !== 'object' ? {} : payload;
    }

    // 宽容版请求：ok:false / 404 也把 payload 与 status 交回调用方
    // （源读取失败、bootstrap 缺失都要看这两个信息，不能直接抛错）。
    async function requestSoft(path, body) {
      const init = {
        method: body === undefined ? 'GET' : 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { [TRUST_HEADER]: '1' },
      };
      if (body !== undefined) {
        init.headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      let response;
      try {
        response = await fetch(API_BASE + path, init);
      } catch (error) {
        return { ok: false, status: 0, payload: null, error: messageOf(error) };
      }
      let payload = null;
      try {
        const text = await response.text();
        payload = text === '' ? {} : JSON.parse(text);
      } catch (error) {
        payload = null;
      }
      const okFlag = payload !== null && typeof payload === 'object' && payload.ok === false ? false : response.ok;
      const error = payload !== null && typeof payload === 'object' && typeof payload.error === 'string'
        ? payload.error
        : (response.ok ? '' : 'HTTP ' + response.status);
      return { ok: response.ok && okFlag, status: response.status, payload: payload, error: error };
    }

    // ---------------- 共享状态（面板 + 侧栏徽标共用一个快照） ----------------
    function createHub(tr) {
      let snapshot = { status: 'idle', data: null, error: '', toasts: [] };
      const listeners = new Set();
      const seenAlerts = new Map();
      let toastSeq = 0;
      let refreshToken = 0;
      let pageCount = 0;

      const publish = (patch) => {
        snapshot = Object.assign({}, snapshot, patch);
        for (const listener of Array.from(listeners)) {
          try {
            listener();
          } catch (error) {
            console.error('[task-hub] subscriber failed', error);
          }
        }
      };

      // Host 的 alert 形状（lib/patrol.js）：{kind, id(=任务 id), title, due, priority, at, message}。
      // 键里必须带 `at`（本次巡检时刻）：否则同一条任务下一次的逾期升级会被当成重复而吞掉。
      function alertKey(alert) {
        if (alert === null || typeof alert !== 'object') return null;
        if (typeof alert.key === 'string' && alert.key !== '') return alert.key;
        const kind = alert.kind || alert.type || '';
        const taskId = alert.task_id || alert.taskId || alert.id;
        const at = alert.at || '';
        if (taskId === undefined && kind === '' && at === '') return null;
        return [String(taskId || ''), String(kind), String(at)].join('|');
      }

      function toastFromAlert(alert) {
        const source = alert !== null && typeof alert === 'object' ? alert : {};
        const kind = String(source.kind || source.type || '');
        const titleKey = kind === 'reminder' ? 'alert.reminder'
          : kind === 'escalate' ? 'alert.escalate'
            : kind === 'recurrence' ? 'alert.recurrence'
              : kind === 'ot-expiry' ? 'alert.otExpiry' : 'toast.alert';
        const message = source.message || source.body || source.text || source.detail || '';
        const taskId = source.task_id || source.taskId || source.id;
        return {
          title: tr(titleKey),
          body: message === '' ? String(source.title || '') : String(message),
          tone: kind === 'escalate' || kind === 'overdue' || source.tone === 'warn' || source.level === 'warn' ? 'warn' : '',
          taskId: taskId === undefined ? null : taskId,
        };
      }

      const hub = {
        getSnapshot() { return snapshot; },
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        attachPage() {
          pageCount += 1;
          return () => { pageCount = Math.max(0, pageCount - 1); };
        },
        pageCount() { return pageCount; },
        pushToast(toast) {
          toastSeq += 1;
          const entry = {
            id: 'toast-' + toastSeq,
            title: toast && toast.title ? String(toast.title) : '',
            body: toast && toast.body ? String(toast.body) : '',
            tone: toast && toast.tone ? String(toast.tone) : '',
            taskId: toast && toast.taskId ? toast.taskId : null,
          };
          const next = snapshot.toasts.concat([entry]);
          publish({ toasts: next.slice(-4) });
          return entry.id;
        },
        dismissToast(id) {
          if (!snapshot.toasts.some((toast) => toast.id === id)) return;
          publish({ toasts: snapshot.toasts.filter((toast) => toast.id !== id) });
        },
        async refresh() {
          const token = (refreshToken += 1);
          if (snapshot.data === null) publish({ status: 'loading' });
          try {
            const payload = await requestJson('/state');
            if (token !== refreshToken) return;
            publish({
              status: 'ready',
              error: '',
              data: {
                meta: payload.meta !== null && typeof payload.meta === 'object' ? payload.meta : {},
                projects: Array.isArray(payload.projects) ? payload.projects : [],
                tasks: Array.isArray(payload.tasks) ? payload.tasks : [],
                today: payload.today !== null && typeof payload.today === 'object' ? payload.today : {},
              },
            });
          } catch (error) {
            if (token !== refreshToken) return;
            publish({
              status: snapshot.data === null ? 'failed' : 'ready',
              error: tr('error.loadState', { message: messageOf(error) }),
            });
          }
        },
        async poll() {
          let payload;
          try {
            payload = await requestJson('/patrol');
          } catch (error) {
            // 巡检失败不弹错误条：面板主数据仍可用，下一次轮询自会重试。
            return;
          }
          const alerts = Array.isArray(payload.alerts) ? payload.alerts : [];
          const fresh = [];
          for (const alert of alerts) {
            const key = alertKey(alert);
            if (key !== null) {
              if (seenAlerts.has(key)) continue;
              seenAlerts.set(key, Date.now());
            }
            fresh.push(toastFromAlert(alert));
          }
          if (seenAlerts.size > MAX_SEEN_ALERTS) {
            const drop = seenAlerts.size - MAX_SEEN_ALERTS;
            let index = 0;
            for (const key of Array.from(seenAlerts.keys())) {
              if (index >= drop) break;
              seenAlerts.delete(key);
              index += 1;
            }
          }
          for (const toast of fresh) hub.pushToast(toast);
          if (fresh.length > 0) await hub.refresh();
        },
        async run(path, body) {
          try {
            const payload = await requestJson(path, body);
            await hub.refresh();
            return { ok: true, payload: payload };
          } catch (error) {
            const message = messageOf(error);
            publish({ error: tr('error.action', { message: message }) });
            return { ok: false, message: message };
          }
        },
      };
      return hub;
    }

    // ---------------- 组件工具 ----------------
    function Dot(props) {
      return h('i', { className: 'th-dot', style: { background: props.color } });
    }

    function Badge(props) {
      return h('span', { className: 'th-badge th-badge--' + (props.tone || 'gray') }, props.text);
    }

    // 渲染崩溃兜底：默认给页面顶部的错误条，图标传 fallback 时降级为纯图形。
    class Boundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
        this.retry = this.retry.bind(this);
      }
      static getDerivedStateFromError(error) {
        return { error: error };
      }
      componentDidCatch(error, info) {
        console.error('[task-hub] slot render failed', error, info);
      }
      retry() {
        this.setState({ error: null });
        const hub = this.props.hub;
        if (hub !== undefined && hub !== null && typeof hub.refresh === 'function') {
          Promise.resolve(hub.refresh()).catch(() => {});
        }
      }
      render() {
        if (this.state.error === null) return this.props.children;
        if (typeof this.props.fallback === 'function') return this.props.fallback(this.state.error, this.retry);
        const tr = this.props.tr;
        return h('div', { className: 'th-root' },
          h('div', { className: 'th-error', role: 'alert' },
            h('strong', null, tr('error.title')),
            h('span', { className: 'th-error-text' }, messageOf(this.state.error)),
            h('button', { type: 'button', className: 'th-btn', onClick: this.retry }, tr('action.retry'))));
      }
    }

    // ---------------- 面板 ----------------
    function createPage(tr, hub) {
      const useHubState = () => useExternalStore(hub.subscribe, hub.getSnapshot);

      function dueInfo(task) {
        const date = parseDate(task && task.due);
        if (date === null) return { text: '', tone: '' };
        const now = new Date();
        const days = Math.round((startOfDay(date).getTime() - startOfDay(now).getTime()) / 86400000);
        const hhmm = pad2(date.getHours()) + ':' + pad2(date.getMinutes());
        if (task.status === 'done') return { text: fmtDateTime(date), tone: '' };
        if (date.getTime() < now.getTime()) {
          return { text: tr('due.overdue', { n: Math.max(1, Math.abs(days)) }), tone: 'late' };
        }
        if (days === 0) return { text: tr('due.today', { hhmm: hhmm }), tone: 'today' };
        if (days === 1) return { text: tr('due.tomorrow', { hhmm: hhmm }), tone: 'today' };
        return { text: fmtShort(date), tone: '' };
      }

      function deadlineInfo(project) {        const date = parseDate(project && project.deadline);
        if (date === null) return { text: tr('proj.noDeadline'), tone: '' };
        const ms = date.getTime() - Date.now();
        if (ms < 0) return { text: tr('proj.overdue'), tone: 'late' };
        const days = ms / 86400000;
        if (days < 2) return { text: tr('proj.near', { n: Math.max(1, Math.round(ms / 3600000)) }), tone: 'near' };
        return { text: tr('proj.days', { n: Math.round(days) }), tone: days < 7 ? 'near' : '' };
      }

      // 来源推导（卡片徽标 / 来源筛选 / 抽屉字段共用）：
      //   web → 网页（外部网页列表）
      //   note → 笔记（本机/NAS markdown 源）；chat/缺失/未知 → 手动
      function sourceLabel(task) {
        const source = task !== null && task !== undefined && task.source !== null && typeof task.source === 'object'
          ? task.source : {};
        const type = typeof source.type === 'string' ? source.type.toLowerCase() : '';
        if (type === 'web') {
          return { key: 'web', label: tr('src.web'), color: 'var(--dsw-alias-state-business-primary)' };
        }
        if (type === 'note') {
          return { key: 'nas', label: tr('src.nas'), color: 'var(--dsw-alias-state-warn-primary)' };
        }
        return { key: 'manual', label: tr('src.manual'), color: 'var(--dsw-alias-state-success-primary)' };
      }

      function sourceEmoji(key) {
        if (key === 'web') return '🌐';
        if (key === 'nas') return '📄';
        return '✏️';
      }

      // 原始 ref（放 title，鼠标悬停能看到完整链接/文件路径）
      function sourceRef(task) {
        const source = task !== null && task !== undefined && task.source !== null && typeof task.source === 'object'
          ? task.source : {};
        return typeof source.ref === 'string' ? source.ref : '';
      }

      // 可读短名：网页取 /Lists/<列表名>#<id>；表格取文件名#R12；笔记取末两段；手动取原文
      function shortSourceName(reference, key) {
        const text = String(reference || '');
        if (text === '') return '';
        if (!/^https?:/i.test(text) && text.indexOf('\\') < 0 && text.indexOf('/') < 0) return text;
        const hashAt = text.indexOf('#');
        const path = hashAt < 0 ? text : text.slice(0, hashAt);
        const hash = hashAt < 0 ? '' : text.slice(hashAt);
        if (/^https?:/i.test(path)) {
          const listMatch = path.match(/\/Lists\/([^/?#]+)/i);
          return (listMatch !== null ? decodeURIComponent(listMatch[1]) : path) + hash;
        }
        const parts = path.split(/[\\/]/).filter((part) => part !== '');
        if (parts.length === 0) return hash;
        // 笔记保留末三段（TaskNotes\Tasks\xxx.md / halo\计划\当日任务.md），其余取文件名
        const depth = key === 'nas' ? 3 : 1;
        return parts.slice(-depth).join(key === 'nas' ? '\\' : '/') + hash;
      }

      // 抽屉里的一行可读文案（原始 ref 仍作为 title）
      function describeSource(task) {
        const info = sourceLabel(task);
        const reference = sourceRef(task);
        if (reference === '') return info.label + ' · ' + tr('src.panel');
        return info.label + ' · ' + shortSourceName(reference, info.key);
      }

      function Card(props) {
        const task = props.task;
        const meta = STATUS_META[task.status] || STATUS_META.todo;
        const unverified = task.status === 'unverified';
        const done = task.status === 'done';
        const subtasks = Array.isArray(props.subtasks) ? props.subtasks : [];
        const subOpen = subtasks.filter((entry) => entry.task.status !== 'done').length;
        const subDone = subtasks.length - subOpen;
        // 父任务自己没有 due、但子任务有时，父卡借显示「最近一个子任务的截止」（只显示，不回写）。
        let due = dueInfo(task);
        let dueFromSub = false;
        if (due.text === '' && subtasks.length > 0) {
          const withDue = subtasks
            .map((entry) => entry.task)
            .filter((child) => parseDate(child.due) !== null)
            .sort((a, b) => dueMs(a) - dueMs(b));
          const openWithDue = withDue.filter((child) => child.status !== 'done');
          const borrowed = openWithDue.length > 0 ? openWithDue[0] : withDue[0];
          if (borrowed !== undefined) {
            due = dueInfo(borrowed);
            dueFromSub = due.text !== '';
          }
        }
        const projectIds = Array.isArray(task.projects) ? task.projects : [];
        const projects = projectIds.map((id) => props.projectsById.get(id)).filter((project) => project !== undefined && project !== null);
        const blockedIds = openDependencies(task, props.taskById);
        const foot = [];
        if (task.parent) foot.push(h(Badge, { key: 'parent', tone: 'gray', text: tr('card.child', { id: task.parent }) }));
        if (projectIds.length > 1) foot.push(h(Badge, { key: 'multi', tone: 'gray', text: tr('card.multi', { n: projectIds.length }) }));
        if (unverified) foot.push(h(Badge, { key: 'unverified', tone: 'gray', text: tr('card.unverified') }));
        // 图片附件数：与多项目/未验收同级的灰色徽标
        const attachCount = Array.isArray(task.attachments) ? task.attachments.length : 0;
        if (attachCount > 0) foot.push(h(Badge, { key: 'attach', tone: 'gray', text: tr('att.count', { n: attachCount }) }));
        if (task.every) foot.push(h(Badge, { key: 'every', tone: 'blue', text: tr('card.every', { rule: String(task.every) }) }));
        if (task.status === 'waiting' && task.waiting_on) {
          foot.push(h(Badge, { key: 'waiting', tone: 'amber', text: tr('card.waiting', { who: String(task.waiting_on) }) }));
        }
        // 依赖未清：foot 里给红系徽标（单个 → 等 t123；多个 → 等 t123 等 N 项）
        if (blockedIds.length > 0) {
          foot.push(h(Badge, {
            key: 'blocked',
            tone: 'red',
            text: blockedIds.length === 1
              ? tr('card.blockedBadge', { id: blockedIds[0] })
              : tr('card.blockedBadgeMulti', { id: blockedIds[0], n: blockedIds.length }),
          }));
        }
        // 负责人：assignee 留空 = 我；self（含自己的标记）也按我处理，既不显示 chip 也不进「关注中」。
        const assignee = typeof task.assignee === 'string' ? task.assignee.trim() : '';
        const self = isSelfAssignee(assignee);
        if (assignee !== '' && !self) {
          foot.push(h('span', { key: 'assignee', className: 'th-owner-chip' }, tr('owner.chip', { name: assignee })));
        }
        if (!self && (task.watch === true || assignee !== '')) {
          foot.push(h('span', {
            key: 'watch',
            className: 'th-watch-chip',
            'data-on': task.watch === true ? 'true' : 'false',
            title: tr('owner.watchOn'),
          }, '☆'));
        }
        // 来源徽标：与优先级/周期/子任务同一视觉层级，字号更小
        const src = sourceLabel(task);
        foot.push(h('span', {
          key: 'source',
          className: 'th-src-chip',
          'data-src': src.key,
          style: { '--th-src': src.color },
          title: sourceRef(task) === '' ? src.label : sourceRef(task),
        }, sourceEmoji(src.key) + ' ' + src.label));
        const stopAndToggle = (event) => {
          if (event !== null && event !== undefined) {
            event.stopPropagation();
            if (typeof event.preventDefault === 'function') event.preventDefault();
          }
          props.onToggleSub(task.id);
        };
        return h('div', {
          className: 'th-card',
          role: 'button',
          tabIndex: 0,
          draggable: true,
          'data-unverified': unverified ? 'true' : undefined,
          'data-done': done ? 'true' : undefined,
          'data-dragging': props.dragging ? 'true' : undefined,
          'data-has-sub': subtasks.length > 0 ? 'true' : undefined,
          style: { '--th-stripe': meta.color },
          title: String(task.title || ''),
          onClick: () => props.onOpen(task.id),
          onKeyDown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              props.onOpen(task.id);
            }
          },
          onDragStart: (event) => props.onDragStart(event, task),
          onDragEnd: props.onDragEnd,
        },
          unverified ? h('span', { className: 'th-corner' }, tr('card.unverifiedShort')) : null,
          h('div', { className: 'th-card-top' },
            h('span', { className: 'th-id' }, String(task.id || '')),
            h('span', { className: 'th-prio', 'data-prio': task.priority || 'P1' }, task.priority || 'P1'),
            due.text === '' ? null : h('span', {
              className: 'th-due',
              'data-tone': due.tone || undefined,
              'data-sub-due': dueFromSub ? 'true' : undefined,
              title: dueFromSub ? tr('card.sub.dueFrom') : undefined,
            }, due.text)),
          h('div', { className: 'th-card-title' }, String(task.title || '')),
          projects.length === 0 ? null : h('div', { className: 'th-card-projs' },
            projects.map((project) => h('span', { key: project.id, className: 'th-pname' },
              h(Dot, { color: colorOf(project) }),
              projectShort(project)))),
          foot.length === 0 ? null : h('div', { className: 'th-card-foot' }, foot),
          subtasks.length === 0 ? null : h('div', {
            className: 'th-card-sub-head',
            role: 'button',
            tabIndex: 0,
            'aria-expanded': props.expanded ? 'true' : 'false',
            title: props.expanded ? tr('card.sub.collapse') : tr('card.sub.expand'),
            onClick: stopAndToggle,
            onKeyDown: (event) => {
              if (event.key === 'Enter' || event.key === ' ') stopAndToggle(event);
            },
          },
            h('span', { className: 'th-caret' }, props.expanded ? '▾' : '▸'),
            h('span', null, tr('card.sub.count', { n: subOpen })),
            subDone > 0 ? h('span', { className: 'th-sub-done' }, tr('card.sub.done', { done: subDone, total: subtasks.length })) : null),
          subtasks.length === 0 || !props.expanded ? null : h('div', { className: 'th-sub-list' },
            subtasks.map((entry) => {
              const child = entry.task;
              const childMeta = STATUS_META[child.status] || STATUS_META.todo;
              const childDue = dueInfo(child);
              const openChild = (event) => {
                if (event !== null && event !== undefined) {
                  event.stopPropagation();
                  if (typeof event.preventDefault === 'function') event.preventDefault();
                }
                props.onOpen(child.id);
              };
              return h('div', {
                key: child.id,
                className: 'th-sub-item',
                role: 'button',
                tabIndex: 0,
                'data-done': child.status === 'done' ? 'true' : undefined,
                style: { paddingLeft: 4 + entry.depth * 10 },
                title: String(child.title || ''),
                onClick: openChild,
                onKeyDown: (event) => {
                  if (event.key === 'Enter' || event.key === ' ') openChild(event);
                },
              },
                h('i', { className: 'th-dot', style: { background: childMeta.color, width: 6, height: 6, flex: '0 0 6px' } }),
                h('span', { className: 'th-id' }, String(child.id || '')),
                h('span', { className: 'th-sub-title' }, String(child.title || '')),
                childDue.text === '' ? null : h('span', { className: 'th-due', 'data-tone': childDue.tone || undefined }, childDue.text));
            })));
      }

      function Column(props) {
        const [over, setOver] = useState(false);
        const droppable = typeof props.dropStatus === 'string' && props.dropStatus !== '';
        return h('section', {
          className: 'th-col' + (props.wide ? ' th-col--wide' : ''),
          'data-drop': over && droppable ? 'true' : undefined,
          onDragOver: droppable ? (event) => {
            event.preventDefault();
            if (event.dataTransfer !== null && event.dataTransfer !== undefined) event.dataTransfer.dropEffect = 'move';
            if (!over) setOver(true);
          } : undefined,
          onDragLeave: droppable ? () => { setOver(false); } : undefined,
          onDrop: droppable ? (event) => {
            event.preventDefault();
            setOver(false);
            const id = event.dataTransfer === null || event.dataTransfer === undefined
              ? '' : event.dataTransfer.getData('text/plain');
            if (id !== '') props.onDropTask(id, props.dropStatus);
          } : undefined,
        },
          h('header', { className: 'th-col-head' }, props.header !== undefined ? props.header : [
            props.color === undefined ? null : h(Dot, { key: 'dot', color: props.color }),
            h('span', { key: 'title', className: 'th-col-title' }, props.title),
            props.count === undefined ? null : h('span', { key: 'count', className: 'th-count' }, tr('col.count', { n: props.count })),
            props.subCount === undefined || props.subCount === 0 ? null
              : h('span', { key: 'subcount', className: 'th-count th-count--sub' }, tr('col.countSub', { n: props.subCount })),
          ]),
          h('div', { className: 'th-col-body' }, props.children));
      }

      // 一个父任务的全部后代（拍平，带缩进层级）；visited 防环。
      function subtaskEntries(id, props) {
        const out = [];
        const guard = new Set([id]);
        const walk = (parentId, depth) => {
          if (depth > 4) return;
          for (const child of props.childrenByParent.get(parentId) || []) {
            if (guard.has(child.id)) continue;
            guard.add(child.id);
            out.push({ task: child, depth: depth });
            walk(child.id, depth + 1);
          }
        };
        walk(id, 0);
        return out;
      }

      function cardNodes(list, props) {
        return list.map((task) => h(Card, {
          key: task.id,
          task: task,
          subtasks: subtaskEntries(task.id, props),
          expanded: props.expandAll === true
            || (props.expandedIds !== undefined && props.expandedIds !== null && props.expandedIds[task.id] === true),
          onToggleSub: props.onToggleSub,
          projectsById: props.projectsById,
          taskById: props.taskById,
          dragging: props.draggingId === task.id,
          onOpen: props.onOpen,
          onDragStart: props.onDragStart,
          onDragEnd: props.onDragEnd,
        }));
      }

      function StatusView(props) {
        // done 列默认折叠：本地状态 + 全局「显示已完成」开关，任一为真就展开。
        const [doneOpen, setDoneOpen] = useState(false);
        return STATUS_ORDER.map((status) => {
          const meta = STATUS_META[status];
          const list = sortTasks(props.topTasks.filter((task) => task.status === status));
          const subCount = props.subTasks.filter((task) => task.status === status).length;
          if (status === 'done') {
            const expanded = props.showDone === true || doneOpen === true;
            return h(Column, {
              key: status,
              header: [
                h(Dot, { key: 'dot', color: meta.color }),
                h('span', { key: 'title', className: 'th-col-title' }, tr('col.doneHead')),
                h('span', { key: 'count', className: 'th-count' }, '· ' + String(list.length)),
                subCount === 0 ? null
                  : h('span', { key: 'subcount', className: 'th-count th-count--sub' }, tr('col.countSub', { n: subCount })),
              ],
              dropStatus: status,
              onDropTask: props.onDropTask,
            },
              !expanded
                ? h('button', {
                  key: 'folded',
                  type: 'button',
                  className: 'th-col-folded',
                  onClick: () => setDoneOpen(true),
                }, tr('col.doneCollapsed', { n: list.length }))
                : (list.length === 0
                  ? h('div', { className: 'th-empty' }, tr('col.emptyDone'))
                  : cardNodes(list, props)));
          }
          const emptyText = status === 'unverified' ? tr('col.emptyUnverified') : tr('col.empty');
          return h(Column, {
            key: status,
            title: tr(meta.key),
            count: list.length,
            subCount: subCount,
            color: meta.color,
            dropStatus: status,
            onDropTask: props.onDropTask,
          }, list.length === 0
            ? h('div', { className: 'th-empty' }, emptyText)
            : cardNodes(list, props));
        });
      }

      // 「按项目」= 行式：行首固定区 + 右侧横向滚动的卡片流；行首把手拖动排序；行尾 ⋯ 菜单。
      function ProjectRows(props) {
        const [folded, setFolded] = useState({});
        const [doneOpen, setDoneOpen] = useState({});
        const [pendingIds, setPendingIds] = useState(null);
        const [dragId, setDragId] = useState(null);
        const [overId, setOverId] = useState(null);
        const [archivedOpen, setArchivedOpen] = useState(false);
        // ⋯ 菜单：'menu' 主菜单 / 'rename' 改名 / 'deadline' 改截止
        const [menuFor, setMenuFor] = useState(null);
        const [menuMode, setMenuMode] = useState('menu');
        const [menuDraft, setMenuDraft] = useState('');
        const [menuError, setMenuError] = useState('');

        const active = props.projects.filter((project) => project !== null && project !== undefined && project.status !== 'archived');
        const archived = props.projects.filter((project) => project !== null && project !== undefined && project.status === 'archived');
        const baseIds = active.map((project) => project.id);
        const byId = new Map(props.projects.filter((project) => project !== null && project !== undefined).map((project) => [project.id, project]));
        // 拖动后本地先按新顺序渲染；Host 刷新回来或失败回滚都靠 pendingIds 收敛。
        const ids = pendingIds === null
          ? baseIds
          : pendingIds.filter((id) => baseIds.indexOf(id) >= 0)
            .concat(baseIds.filter((id) => pendingIds.indexOf(id) < 0));

        const toggleFold = (id) => setFolded((previous) => {
          const next = Object.assign({}, previous);
          if (next[id] === true) delete next[id];
          else next[id] = true;
          return next;
        });

        const closeMenu = () => { setMenuFor(null); setMenuMode('menu'); setMenuDraft(''); setMenuError(''); };
        const openMenu = (id) => { setMenuFor(id); setMenuMode('menu'); setMenuDraft(''); setMenuError(''); };

        const runUpdate = (project, patch, okTitle) => {
          props.onUpdateProject(project.id, patch).then((result) => {
            if (!result.ok) {
              setMenuError(tr('proj.updateFailed', { message: result.error || '' }));
              return;
            }
            closeMenu();
            props.onToast(okTitle, '', 'ok');
          });
        };

        const submitRename = (project) => {
          const name = menuDraft.trim();
          if (name === '') {
            setMenuError(tr('proj.nameEmpty'));
            return;
          }
          const taken = props.projects.some((other) => other !== null && other !== undefined
            && other.id !== project.id && String(other.name || '').trim().toLowerCase() === name.toLowerCase());
          if (taken) {
            setMenuError(tr('proj.nameTaken'));
            return;
          }
          runUpdate(project, { name: name }, tr('proj.updated'));
        };

        const submitDeadline = (project) => {
          const deadline = menuDraft === '' ? null : isoWithOffset(new Date(menuDraft));
          runUpdate(project, { deadline: deadline }, tr('proj.updated'));
        };

        const reorder = (sourceId, targetId) => {
          if (typeof sourceId !== 'string' || sourceId === '' || sourceId === targetId) return;
          const current = ids.slice();
          const from = current.indexOf(sourceId);
          if (from < 0) return;
          current.splice(from, 1);
          const to = current.indexOf(targetId);
          if (to < 0) return;
          current.splice(to, 0, sourceId);
          setPendingIds(current);
          props.onReorder(current).then((saved) => {
            setPendingIds(null);
            if (!saved) props.onWarn(tr('row.reorderFailed'), '');
          });
        };

        if (props.projects.length === 0) return [h('div', { key: 'none', className: 'th-notice' }, tr('value.none'))];

        const rowProjects = ids.map((id) => byId.get(id)).filter((project) => project !== undefined)
          .concat(archivedOpen ? archived : []);

        const rows = rowProjects.map((project) => {
          if (project === undefined) return null;
          const isArchived = project.status === 'archived';
          const owns = (task) => Array.isArray(task.projects) && task.projects.indexOf(project.id) >= 0;
          const owned = props.topTasks.filter(owns);
          const open = sortTasks(owned.filter((task) => task.status !== 'done'));
          const done = sortTasks(owned.filter((task) => task.status === 'done'));
          const shownDone = done.slice(0, MAX_DONE_IN_PROJECT);
          const subCount = props.subTasks.filter(owns).length;
          const deadline = deadlineInfo(project);
          const isFolded = folded[project.id] === true;
          // done 卡默认不显示：行首 `done n` 按钮或全局「显示已完成」才展开
          const showRowDone = props.showDone === true || doneOpen[project.id] === true;
          const cards = [];
          if (!isFolded) {
            if (open.length === 0) cards.push(h('div', { key: 'empty', className: 'th-row-empty' }, tr('row.emptyOpen')));
            for (const card of cardNodes(open, props)) cards.push(h('div', { key: 'c-' + card.key, className: 'th-row-card' }, card));
            if (showRowDone) {
              for (const card of cardNodes(shownDone, props)) cards.push(h('div', { key: 'd-' + card.key, className: 'th-row-card' }, card));
              if (done.length > shownDone.length) {
                cards.push(h('div', { key: 'more', className: 'th-row-empty' }, tr('card.hiddenDone', { n: done.length - shownDone.length })));
              }
            }
          }

          const menuItem = (key, label, onClick) => h('button', {
            key: key,
            type: 'button',
            className: 'th-btn th-btn--sm th-btn--ghost',
            onClick: onClick,
          }, label);
          const menu = menuFor !== project.id ? null : (menuMode === 'menu' ? [
            menuItem('rename', tr('proj.rename'), () => { setMenuMode('rename'); setMenuDraft(String(project.name || '')); setMenuError(''); }),
            menuItem('deadline', tr('proj.setDeadline'), () => {
              setMenuMode('deadline');
              setMenuDraft(project.deadline ? toLocalInput(project.deadline) : '');
              setMenuError('');
            }),
            isArchived
              ? menuItem('restore', tr('proj.restore'), () => runUpdate(project, { status: 'active' }, tr('proj.restoredToast', { name: projectShort(project) })))
              : menuItem('archive', tr('proj.archive'), () => runUpdate(project, { status: 'archived' }, tr('proj.archivedToast', { name: projectShort(project) }))),
                ] : (menuMode === 'rename' ? [
            h('input', {
              key: 'input',
              className: 'th-input',
              value: menuDraft,
              autoFocus: true,
              onChange: (event) => setMenuDraft(event.target.value),
            }),
            menuError === '' ? null : h('div', { key: 'err', className: 'th-row-menu-error' }, menuError),
            h('div', { key: 'row', className: 'th-btn-row' },
              h('button', { type: 'button', className: 'th-btn th-btn--sm th-btn--primary', onClick: () => submitRename(project) }, tr('proj.save')),
              h('button', { type: 'button', className: 'th-btn th-btn--sm th-btn--ghost', onClick: closeMenu }, tr('action.cancel'))),
          ] : [
            h('input', {
              key: 'input',
              className: 'th-input',
              type: 'datetime-local',
              value: menuDraft,
              onChange: (event) => setMenuDraft(event.target.value),
            }),
            menuError === '' ? null : h('div', { key: 'err', className: 'th-row-menu-error' }, menuError),
            h('div', { key: 'row', className: 'th-btn-row' },
              h('button', { type: 'button', className: 'th-btn th-btn--sm th-btn--primary', onClick: () => submitDeadline(project) }, tr('proj.save')),
              h('button', { type: 'button', className: 'th-btn th-btn--sm th-btn--ghost', onClick: () => setMenuDraft('') }, tr('proj.clearDeadline')),
              h('button', { type: 'button', className: 'th-btn th-btn--sm th-btn--ghost', onClick: closeMenu }, tr('action.cancel'))),
          ]));

          const head = h('div', {
            className: 'th-row-head',
            onClick: () => toggleFold(project.id),
            title: isFolded ? tr('row.expand') : tr('row.collapse'),
          },
            h('div', { className: 'th-row-top' },
              h('span', {
                className: 'th-row-grip',
                role: 'button',
                tabIndex: 0,
                draggable: !isArchived,
                title: tr('row.drag'),
                onClick: (event) => { event.stopPropagation(); },
                onDragStart: isArchived ? undefined : (event) => {
                  setDragId(project.id);
                  if (event.dataTransfer !== null && event.dataTransfer !== undefined) {
                    event.dataTransfer.setData('text/plain', project.id);
                    event.dataTransfer.effectAllowed = 'move';
                  }
                },
                onDragEnd: () => { setDragId(null); setOverId(null); },
              }, '⋮⋮'),
              h(Dot, { color: colorOf(project) }),
              h('span', { className: 'th-row-name' }, projectShort(project)),
              isArchived ? h('span', { className: 'th-badge th-badge--gray' }, tr('proj.archive')) : null,
              h('button', {
                type: 'button',
                className: 'th-row-fold',
                'aria-expanded': isFolded ? 'false' : 'true',
                onClick: (event) => { event.stopPropagation(); toggleFold(project.id); },
              }, isFolded ? '▸' : '▾'),
              h('div', { className: 'th-row-actions' },
                h('button', {
                  type: 'button',
                  className: 'th-row-menu-btn',
                  title: tr('proj.menu'),
                  'aria-haspopup': 'menu',
                  'aria-expanded': menuFor === project.id ? 'true' : 'false',
                  onClick: (event) => {
                    event.stopPropagation();
                    if (menuFor === project.id) closeMenu();
                    else openMenu(project.id);
                  },
                }, '⋯'),
                menu === null ? null : h('div', { className: 'th-row-menu', role: 'menu', onClick: (event) => event.stopPropagation() }, menu))),
            h('div', { className: 'th-row-meta' },
              h('span', { className: 'th-badge th-badge--gray' }, tr('proj.kind.' + String(project.kind || 'company-misc'))),
              h('span', null, tr('row.counts', { n: owned.length, open: open.length })),
              subCount === 0 ? null : h('span', null, tr('col.countSub', { n: subCount })),
              project.started_at
                ? h('span', { className: 'th-mono' }, tr('row.started', { at: fmtShort(project.started_at).slice(0, 5) }))
                : null,
              // done 卡默认不显示，这里给一个行内开关
              done.length === 0 ? null : h('button', {
                type: 'button',
                className: 'th-row-done',
                'aria-pressed': showRowDone ? 'true' : 'false',
                onClick: (event) => {
                  event.stopPropagation();
                  setDoneOpen((previous) => {
                    const next = Object.assign({}, previous);
                    if (next[project.id] === true) delete next[project.id];
                    else next[project.id] = true;
                    return next;
                  });
                },
              }, tr('row.doneButton', { n: done.length })),
              h('span', {
                'data-tone': deadline.tone || undefined,
                style: deadline.tone === 'late' ? { color: 'var(--dsw-alias-state-error-primary)', fontWeight: 600 }
                  : deadline.tone === 'near' ? { color: 'var(--dsw-alias-state-warn-primary)', fontWeight: 600 } : undefined,
              }, deadline.text)));

          return h('section', {
            key: project.id,
            className: 'th-row' + (isArchived ? ' th-row-archived' : ''),
            'data-archived': isArchived ? 'true' : undefined,
            'data-over': dragId !== null && overId === project.id && dragId !== project.id ? 'true' : undefined,
            'data-highlight': props.highlightId === project.id ? 'true' : undefined,
            onDragOver: (event) => {
              if (dragId === null || isArchived) return;
              event.preventDefault();
              if (overId !== project.id) setOverId(project.id);
            },
            onDragLeave: () => { if (overId === project.id) setOverId(null); },
            onDrop: (event) => {
              if (isArchived) return;
              event.preventDefault();
              const source = (event.dataTransfer !== null && event.dataTransfer !== undefined
                ? event.dataTransfer.getData('text/plain') : '') || dragId;
              setOverId(null);
              setDragId(null);
              reorder(source, project.id);
            },
          },
            head,
            isFolded ? null : h('div', { className: 'th-row-body' }, cards));
        });

        if (archived.length > 0) {
          rows.push(h('div', { key: 'archived-toggle', className: 'th-tabs-row' },
            h('button', {
              type: 'button',
              className: 'th-btn th-btn--sm th-btn--ghost th-archived-toggle',
              'aria-pressed': archivedOpen ? 'true' : 'false',
              onClick: () => setArchivedOpen((value) => !value),
            }, archivedOpen
              ? tr('proj.hideArchived', { n: archived.length })
              : tr('proj.showArchived', { n: archived.length }))));
        }
        return rows;
      }

      function ProjectView(props) {
        return h(ProjectRows, props);
      }

      // 「时间轴」= **自然年基准**：窗口固定从当年 1/1 起，
      // 「今年」= 1/1–12/31（3px/天 ≈1095px）；「一年半」= 1/1–次年 6/30（2px/天 ≈1096px）。
      function TimelineView(props) {
        const [mode, setMode] = useState('project');
        const [windowMode, setWindowMode] = useState('year');
        const scrollRef = React.useRef(null);
        const now = new Date();
        const currentYear = now.getFullYear();
        const windowStartMs = new Date(currentYear, 0, 1).getTime();
        const windowEndMs = windowMode === 'half'
          ? new Date(currentYear + 1, 6, 1).getTime()   // 到次年 6/30（含）
          : new Date(currentYear + 1, 0, 1).getTime();  // 到本年 12/31（含）
        const yearEndMs = new Date(currentYear + 1, 0, 1).getTime();
        const dayWidth = windowMode === 'half' ? 2 : 3;
        const dayCount = Math.round((windowEndMs - windowStartMs) / 86400000);
        const totalW = dayCount * dayWidth;
        const todayStartMs = startOfDay(now).getTime();
        const minBar = 2;
        const daysTo = (ms) => Math.round((startOfDay(ms).getTime() - windowStartMs) / 86400000);

        // 刻度一律按月（1/4/7/10 月是季度，加粗），不再画日格。
        const scaleCells = [];
        let monthCursor = new Date(windowStartMs);
        let monthGuard = 0;
        while (monthCursor.getTime() < windowEndMs && monthGuard < 40) {
          monthGuard += 1;
          const cellYear = monthCursor.getFullYear();
          const month = monthCursor.getMonth();
          const nextMonth = new Date(cellYear, month + 1, 1);
          const segmentEnd = Math.min(nextMonth.getTime(), windowEndMs);
          const width = ((segmentEnd - monthCursor.getTime()) / 86400000) * dayWidth;
          const quarter = month === 0 || month === 3 || month === 6 || month === 9;
          const label = cellYear + '-' + pad2(month + 1);
          scaleCells.push(h('div', {
            key: 'month-' + label,
            className: 'th-tl-day th-tl-month',
            'data-quarter': quarter ? 'true' : 'false',
            'data-today': monthCursor.getTime() <= todayStartMs && todayStartMs < nextMonth.getTime() ? 'true' : 'false',
            style: { flex: '0 0 ' + width + 'px', width: width },
            title: label,
          }, label));
          monthCursor = nextMonth;
        }

        // 条几何：进窗口之前的创建时间 / 超过窗口末的 due → 贴边裁切 + ◀/▶，最小宽 2px。
        const geometry = (startMs, endMs, minimum) => {
          let start = Number.isFinite(startMs) ? startMs : windowStartMs;
          let end = Number.isFinite(endMs) ? endMs : start + 86400000;
          if (end <= start) end = start + 86400000;
          const clipLeft = start < windowStartMs;
          const clipRight = end > windowEndMs;
          const visibleStart = Math.max(start, windowStartMs);
          const visibleEnd = Math.min(end, windowEndMs);
          const floor = minimum === undefined ? minBar : minimum;
          if (visibleEnd <= visibleStart) {
            if (end <= windowStartMs) return { left: 0, width: floor, clipLeft: true, clipRight: false };
            return { left: Math.max(0, totalW - floor), width: floor, clipLeft: false, clipRight: true };
          }
          const left = ((visibleStart - windowStartMs) / 86400000) * dayWidth;
          const width = Math.max(floor, ((visibleEnd - visibleStart) / 86400000) * dayWidth);
          return { left: left, width: Math.min(width, Math.max(floor, totalW - left)), clipLeft: clipLeft, clipRight: clipRight };
        };

        const todayLeft = (daysTo(todayStartMs) + 0.5) * dayWidth;
        // 「跳到今天」：把今天滚到视口中间（没有 DOM 时可安全空跑）
        const jumpToToday = () => {
          const element = scrollRef.current;
          const viewport = element !== null && element !== undefined && typeof element.clientWidth === 'number' ? element.clientWidth : 0;
          const target = Math.max(0, Math.round(todayLeft - viewport / 2));
          if (element !== null && element !== undefined) element.scrollLeft = target;
        };

        const scaleRow = h('div', { className: 'th-tl-scale' },
          h('div', { className: 'th-tl-corner' }),
          h('div', { className: 'th-tl-days', style: { width: totalW } }, scaleCells));

        const modeBar = h('div', { className: 'th-tl-bar' },
          h('div', { className: 'th-tabs', role: 'group', 'aria-label': tr('view.timeline') },
            [['project', 'tl.mode.project'], ['overview', 'tl.mode.overview']].map((entry) => h('button', {
              key: entry[0],
              type: 'button',
              className: 'th-tab',
              'aria-pressed': mode === entry[0] ? 'true' : 'false',
              onClick: () => setMode(entry[0]),
            }, tr(entry[1])))),
          h('div', { className: 'th-tabs', role: 'group', 'aria-label': tr('tl.window.filter') },
            TL_WINDOWS.map((value) => h('button', {
              key: value,
              type: 'button',
              className: 'th-tab',
              'aria-pressed': windowMode === value ? 'true' : 'false',
              onClick: () => setWindowMode(value),
            }, tr('tl.window.' + value)))),
          h('button', {
            type: 'button',
            className: 'th-btn th-btn--sm',
            title: tr('tl.jumpToday'),
            'data-today-left': String(Math.round(todayLeft)),
            onClick: jumpToToday,
          }, tr('tl.jumpToday')),
          h('span', { className: 'th-hint' }, tr('hint.timeline')));

        // 只有月线（季度加粗），没有日粒度网格。
        const gridLines = [];
        let cursor = new Date(windowStartMs);
        cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
        let guard = 0;
        while (cursor.getTime() < windowEndMs && guard < 40) {
          guard += 1;
          const quarter = cursor.getMonth() === 0 || cursor.getMonth() === 3 || cursor.getMonth() === 6 || cursor.getMonth() === 9;
          gridLines.push(h('i', {
            key: 'mline-' + cursor.getFullYear() + '-' + cursor.getMonth(),
            className: 'th-tl-grid-line th-tl-month-line',
            'data-quarter': quarter ? 'true' : 'false',
            style: { left: ((cursor.getTime() - windowStartMs) / 86400000) * dayWidth },
          }));
          cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
        }

        // 归档项目：区间（周报推导的 started_at→deadline）与窗口相交仍要标注。
        // 区间外或两端全空的保持隐藏（某项目无任何日期）。
        const spanIntersects = (project) => {
          const start = parseDate(project.started_at);
          const deadline = parseDate(project.deadline);
          if (start === null && deadline === null) return false;
          const from = start === null ? deadline.getTime() : start.getTime();
          const to = deadline === null ? start.getTime() : deadline.getTime();
          return from <= windowEndMs && to >= windowStartMs;
        };
        const archivedProjects = props.projects.filter((project) => project !== null && project !== undefined
          && project.status === 'archived' && spanIntersects(project));

        // 两个模式共用的展示助手（分支外声明——之前声明在 project 分支里，
        // 总览分支引用会 ReferenceError）。
        const dayLabel = (ms) => {
          const date = new Date(ms);
          return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
        };
        const longestIndex = (segs) => segs.reduce((best, seg, index) => (
          seg.end - seg.start > segs[best].end - segs[best].start ? index : best), 0);

        const laneRows = [];
        if (mode === 'project') {
          const active = props.projects.filter((project) => project !== null && project !== undefined && project.status !== 'archived');
          for (const project of active) {
            const owns = (task) => Array.isArray(task.projects) && task.projects.indexOf(project.id) >= 0;
            const owned = props.topTasks.filter(owns);
            const openCount = owned.filter((task) => task.status !== 'done').length;
            const startOf = (task) => {
              const created = parseDate(task.created_at);
              const due = parseDate(task.due);
              const start = created === null ? (due === null ? todayStartMs : due.getTime() - 86400000) : created.getTime();
              const end = due === null ? start + 86400000 : due.getTime();
              return { start: start, end: end, noDue: due === null };
            };
            const bars = owned.map((task) => {
              const spanValues = startOf(task);
              const geo = geometry(spanValues.start, spanValues.end);
              return { task: task, start: spanValues.start, end: spanValues.end, noDue: spanValues.noDue, geo: geo };
            }).sort((a, b) => a.start - b.start || a.end - b.end);
            // 泳道内贪心分层，避免条互相压住
            const rows = [];
            for (const bar of bars) {
              let placed = false;
              for (const row of rows) {
                if (row.end <= bar.start) {
                  row.end = bar.end;
                  row.bars.push(bar);
                  placed = true;
                  break;
                }
              }
              if (!placed) rows.push({ end: bar.end, bars: [bar] });
            }
            const laneHeight = Math.max(38, rows.length * 26 + 12);
            const laneBars = [];
            rows.forEach((row, rowIndex) => {
              for (const bar of row.bars) {
                const task = bar.task;
                const due = dueInfo(task);
                laneBars.push(h('div', {
                  key: 'bar-' + task.id,
                  className: 'th-tl-bar-item',
                  'data-prio': task.priority || 'P1',
                  'data-done': task.status === 'done' ? 'true' : undefined,
                  'data-unverified': task.status === 'unverified' ? 'true' : undefined,
                  'data-waiting': task.status === 'waiting' ? 'true' : undefined,
                  'data-nodue': bar.noDue ? 'true' : undefined,
                  style: { left: bar.geo.left, width: bar.geo.width, top: 6 + rowIndex * 26 },
                  title: String(task.title || '') + ' · ' + tr('tl.from') + ' ' + fmtDateTime(task.created_at)
                    + ' ' + tr('tl.to') + ' ' + (task.due ? fmtDateTime(task.due) : tr('value.none')),
                  onClick: () => props.onOpen(task.id),
                },
                  bar.geo.clipLeft ? h('span', { className: 'th-tl-clip' }, '◀') : null,
                  h('span', { className: 'th-tl-bar-text' }, String(task.title || '')),
                  bar.geo.clipRight ? h('span', { className: 'th-tl-clip' }, '▶') : null));
              }
            });
            laneRows.push(h('div', { key: 'lane-' + project.id, className: 'th-tl-row' },
              h('div', { className: 'th-tl-row-head' },
                h('div', { className: 'th-row-top' },
                  h(Dot, { color: colorOf(project) }),
                  h('span', { className: 'th-row-name' }, projectShort(project))),
                h('div', { className: 'th-row-meta' },
                  h('span', null, tr('row.counts', { n: owned.length, open: openCount })),
                  h('span', null, deadlineInfo(project).text))),
              h('div', { className: 'th-tl-track', style: { width: totalW, height: laneHeight } },
                gridLines,
                h('i', { className: 'th-tl-today-line', style: { left: todayLeft } }),
                laneBars.length === 0 ? h('span', { className: 'th-row-empty' }, tr('tl.empty')) : laneBars)));
          }
          // 归档项目泳道（追加在活跃泳道之后）：按周报活跃周画连续段，间隙
          // 是真实空档；没有 active_weeks 时退回 started_at→deadline 单条
          // 跨度条（批量导入任务的 created_at 全是导入日，不画任务条）。
          for (const project of archivedProjects) {
            const owns = (task) => Array.isArray(task.projects) && task.projects.indexOf(project.id) >= 0;
            const owned = props.topTasks.filter(owns);
            const openCount = owned.filter((task) => task.status !== 'done').length;
            const start = parseDate(project.started_at);
            const deadline = parseDate(project.deadline);
            const deadlineText = deadlineInfo(project).text;
            const segs = activitySegments(project);
            const barNodes = [];
            if (segs !== null) {
              const labeled = longestIndex(segs);
              segs.forEach((seg, index) => {
                const geo = geometry(seg.start, seg.end);
                barNodes.push(h('div', {
                  key: 'seg-' + index,
                  className: 'th-tl-project-bar',
                  'data-archived': 'true',
                  style: { left: geo.left, width: geo.width },
                  title: projectShort(project) + ' · ' + dayLabel(seg.start) + ' ~ ' + dayLabel(seg.end),
                  onClick: () => props.onProjectOpen(project.id),
                },
                  index === labeled ? [
                    geo.clipLeft ? h('span', { className: 'th-tl-clip' }, '◀') : null,
                    h('span', { className: 'th-tl-bar-text' }, tr('tl.barOverview', {
                      name: projectShort(project),
                      n: openCount,
                      deadline: deadlineText,
                    })),
                    geo.clipRight ? h('span', { className: 'th-tl-clip' }, '▶') : null,
                  ] : null));
              });
            } else {
              const geo = geometry(
                start === null ? windowStartMs : start.getTime(),
                deadline === null ? (start === null ? windowStartMs + 86400000 : start.getTime() + 86400000) : deadline.getTime(),
              );
              barNodes.push(h('div', {
                key: 'span-fallback',
                className: 'th-tl-project-bar',
                'data-archived': 'true',
                style: { left: geo.left, width: geo.width },
                title: projectShort(project) + ' · ' + deadlineText,
                onClick: () => props.onProjectOpen(project.id),
              },
                geo.clipLeft ? h('span', { className: 'th-tl-clip' }, '◀') : null,
                h('span', { className: 'th-tl-bar-text' }, tr('tl.barOverview', {
                  name: projectShort(project),
                  n: openCount,
                  deadline: deadline === null ? tr('tl.noWindow') : deadlineText,
                })),
                geo.clipRight ? h('span', { className: 'th-tl-clip' }, '▶') : null));
            }
            laneRows.push(h('div', { key: 'lane-' + project.id, className: 'th-tl-row', 'data-archived': 'true' },
              h('div', { className: 'th-tl-row-head' },
                h('div', { className: 'th-row-top' },
                  h(Dot, { color: colorOf(project) }),
                  h('span', { className: 'th-row-name' }, projectShort(project))),
                h('div', { className: 'th-row-meta' },
                  h('span', { className: 'th-badge th-badge--gray' }, tr('proj.archive')),
                  h('span', null, tr('row.counts', { n: owned.length, open: openCount })),
                  h('span', null, deadlineText))),
              h('div', { className: 'th-tl-track', style: { width: totalW, height: 38 } },
                gridLines,
                h('i', { className: 'th-tl-today-line', style: { left: todayLeft } }),
                barNodes)));
          }
        } else {
          // 总览：活跃 + 区间相交的归档项目；条起点优先用周报推导的 started_at
          //（created_at 是建库时间，不是项目起点）。
          const active = props.projects.filter((project) => project !== null && project !== undefined
            && (project.status !== 'archived' || spanIntersects(project)));
          for (const project of active) {
            const owns = (task) => Array.isArray(task.projects) && task.projects.indexOf(project.id) >= 0;
            const owned = props.topTasks.filter(owns);
            const openCount = owned.filter((task) => task.status !== 'done').length;
            const started = parseDate(project.started_at);
            const created = started === null ? parseDate(project.created_at) : started;
            const deadline = parseDate(project.deadline);
            // 没 deadline：画到本年 12/31（窗口内即止，不额外加 ▶）
            const fallbackEnd = Math.min(yearEndMs, windowEndMs);
            const geo = geometry(
              created === null ? windowStartMs : created.getTime(),
              deadline === null ? fallbackEnd : deadline.getTime(),
            );
            const isArchived = project.status === 'archived';
            const deadlineText = deadlineInfo(project).text;
            // 有周报活跃周：按连续段画（间隙=真实空档）；未结束项目再补一条
            // 虚线尾巴到最后一段之后的 deadline（计划区间）。没有则退回单条。
            const segs = activitySegments(project);
            const barNodes = [];
            if (segs !== null) {
              const labeled = longestIndex(segs);
              segs.forEach((seg, index) => {
                const geo = geometry(seg.start, seg.end);
                barNodes.push(h('div', {
                  key: 'seg-' + index,
                  className: 'th-tl-project-bar',
                  'data-archived': isArchived ? 'true' : undefined,
                  style: { left: geo.left, width: geo.width },
                  title: projectShort(project) + ' · ' + dayLabel(seg.start) + ' ~ ' + dayLabel(seg.end),
                  onClick: () => props.onProjectOpen(project.id),
                },
                  index === labeled ? [
                    geo.clipLeft ? h('span', { className: 'th-tl-clip' }, '◀') : null,
                    h('span', { className: 'th-tl-bar-text' }, tr('tl.barOverview', {
                      name: projectShort(project),
                      n: openCount,
                      deadline: deadlineText,
                    })),
                    geo.clipRight ? h('span', { className: 'th-tl-clip' }, '▶') : null,
                  ] : null));
              });
              const lastEnd = segs[segs.length - 1].end;
              const deadlineMs = deadline === null ? null : deadline.getTime();
              if (!isArchived && deadlineMs !== null && deadlineMs > lastEnd) {
                const tailGeo = geometry(lastEnd, deadlineMs);
                barNodes.push(h('div', {
                  key: 'tail',
                  className: 'th-tl-project-bar',
                  'data-tail': 'true',
                  style: { left: tailGeo.left, width: tailGeo.width },
                  title: projectShort(project) + ' · ' + deadlineText,
                  onClick: () => props.onProjectOpen(project.id),
                },
                  tailGeo.clipRight ? h('span', { className: 'th-tl-clip' }, '▶') : null));
              }
            }
            laneRows.push(h('div', { key: 'ov-' + project.id, className: 'th-tl-row', 'data-archived': isArchived ? 'true' : undefined },
              h('div', { className: 'th-tl-row-head' },
                h('div', { className: 'th-row-top' },
                  h(Dot, { color: colorOf(project) }),
                  h('span', { className: 'th-row-name' }, projectShort(project))),
                h('div', { className: 'th-row-meta' },
                  h('span', { className: 'th-badge th-badge--gray' }, tr('proj.kind.' + String(project.kind || 'company-misc'))),
                  isArchived ? h('span', { className: 'th-badge th-badge--gray' }, tr('proj.archive')) : null,
                  h('span', null, tr('row.counts', { n: owned.length, open: openCount })))),
              h('div', { className: 'th-tl-track', style: { width: totalW, height: 38 } },
                gridLines,
                h('i', { className: 'th-tl-today-line', style: { left: todayLeft } }),
                barNodes.length > 0 ? barNodes : h('div', {
                  className: 'th-tl-project-bar',
                  'data-nowindow': deadline === null ? 'true' : undefined,
                  'data-archived': isArchived ? 'true' : undefined,
                  style: { left: geo.left, width: geo.width },
                  title: projectShort(project) + ' · ' + deadlineText,
                  onClick: () => props.onProjectOpen(project.id),
                },
                  geo.clipLeft ? h('span', { className: 'th-tl-clip' }, '◀') : null,
                  h('span', { className: 'th-tl-bar-text' }, tr('tl.barOverview', {
                    name: projectShort(project),
                    n: openCount,
                    deadline: deadline === null ? tr('tl.noWindow') : deadlineText,
                  })),
                  geo.clipRight ? h('span', { className: 'th-tl-clip' }, '▶') : null))));
          }
        }

        return h('div', { className: 'th-tl' },
          modeBar,
          h('div', { className: 'th-tl-scroll', ref: scrollRef },
            h('div', { style: { width: 236 + totalW, minWidth: '100%' } },
              scaleRow,
              laneRows.length === 0 ? h('div', { className: 'th-row-empty', style: { padding: '10px 12px' } }, tr('tl.empty')) : laneRows)));
      }

      function AggView(props) {
        const nowMs = Date.now();
        const dayStart = startOfDay(new Date()).getTime();
        const tomorrow = dayStart + 86400000;
        const weekEnd = dayStart + 7 * 86400000;
        const dueIn = (task) => {
          const date = parseDate(task.due);
          return date === null ? null : date.getTime();
        };
        const groups = [
          {
            key: 'overdue', title: tr('agg.overdue'), note: tr('agg.overdueNote'),
            color: 'var(--dsw-alias-state-error-primary)',
            match: (task) => {
              if (task.status === 'done') return false;
              const at = dueIn(task);
              return at !== null && at < nowMs;
            },
          },
          {
            key: 'today', title: tr('agg.today'), note: tr('agg.todayNote'),
            color: 'var(--dsw-alias-state-warn-primary)',
            match: (task) => {
              if (task.status === 'done') return false;
              const at = dueIn(task);
              return at !== null && at >= nowMs && at < tomorrow;
            },
          },
          {
            key: 'doing', title: tr('agg.doing'), note: tr('agg.doingNote'),
            color: 'var(--dsw-alias-state-business-primary)',
            match: (task) => task.status === 'doing',
          },
          {
            key: 'week', title: tr('agg.week'), note: tr('agg.weekNote'),
            color: 'var(--dsw-alias-label-tertiary)',
            match: (task) => {
              if (task.status === 'done') return false;
              const at = dueIn(task);
              return at !== null && at >= tomorrow && at < weekEnd;
            },
          },
        ];
        return groups.map((group) => {
          const list = sortTasks(props.topTasks.filter(group.match));
          const subCount = props.subTasks.filter(group.match).length;
          return h('section', { key: group.key, className: 'th-agg' },
            h('header', { className: 'th-col-head' },
              h(Dot, { color: group.color }),
              h('span', { className: 'th-col-title' }, group.title),
              h('span', { className: 'th-count' }, tr('agg.count', { n: list.length })),
              subCount === 0 ? null : h('span', { className: 'th-count th-count--sub' }, tr('col.countSub', { n: subCount })),
              h('span', { className: 'th-agg-note' }, group.note)),
            h('div', { className: 'th-agg-row' }, list.length === 0
              ? h('div', { className: 'th-empty', style: { gridColumn: '1 / -1' } }, tr('col.empty'))
              : cardNodes(list, props)));
        });
      }

      function ScheduleView(props) {
        const nowMs = Date.now();
        const dayStart = startOfDay(new Date()).getTime();
        const columns = [];
        columns.push({
          key: 'overdue', label: tr('sched.overdue'), en: '', color: 'var(--dsw-alias-state-error-primary)',
          match: (task) => {
            if (task.status === 'done') return false;
            const date = parseDate(task.due);
            return date !== null && date.getTime() < nowMs;
          },
        });
        for (let index = 0; index < 7; index += 1) {
          const dayMs = dayStart + index * 86400000;
          const date = new Date(dayMs);
          const label = index === 0 ? tr('sched.today') : index === 1 ? tr('sched.tomorrow') : tr('weekday.' + date.getDay());
          columns.push({
            key: 'day-' + index,
            label: label,
            en: (date.getMonth() + 1) + '/' + date.getDate(),
            color: index === 0 ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-tertiary)',
            today: index === 0,
            match: (task) => {
              const due = parseDate(task.due);
              return due !== null && due.getTime() >= dayMs && due.getTime() < dayMs + 86400000;
            },
          });
        }
        columns.push({
          key: 'nodue', label: tr('sched.nodue'), en: '', color: 'var(--dsw-alias-label-caption)',
          match: (task) => task.status !== 'done' && parseDate(task.due) === null,
        });
        return columns.map((column) => {
          const list = sortTasks(props.topTasks.filter(column.match));
          const subCount = props.subTasks.filter(column.match).length;
          const header = [
            h(Dot, { key: 'dot', color: column.color }),
            h('span', { key: 'title', className: 'th-col-title' }, column.label),
            h('span', { key: 'date', className: 'th-count' }, column.en + (list.length === 0 ? '' : ' · ' + list.length)),
            subCount === 0 ? null : h('span', { key: 'subcount', className: 'th-count th-count--sub' }, tr('col.countSub', { n: subCount })),
          ];
          return h('section', {
            key: column.key,
            className: 'th-col',
            style: column.today ? { borderColor: 'var(--dsw-alias-state-business-primary)' } : undefined,
          },
            h('header', { className: 'th-col-head' }, header),
            h('div', { className: 'th-col-body' }, list.length === 0
              ? h('div', { className: 'th-empty' }, tr('col.empty'))
              : cardNodes(list, props)));
        });
      }

      function ToastItem(props) {
        useEffect(() => {
          const timer = setTimeout(() => props.onDismiss(props.toast.id), TOAST_MS);
          return () => clearTimeout(timer);
        }, [props.toast.id, props.onDismiss]);
        const toast = props.toast;
        return h('div', { className: 'th-toast', 'data-tone': toast.tone || undefined, role: 'status' },
          h('div', { className: 'th-toast-text', style: { flex: 1 } },
            h('span', { className: 'th-toast-title' }, toast.title),
            toast.body === '' ? null : h('span', { className: 'th-toast-body' }, toast.body),
            toast.taskId === null ? null : h('div', null,
              h('button', {
                type: 'button',
                className: 'th-btn th-btn--sm th-btn--ghost',
                onClick: () => { props.onOpenTask(toast.taskId); props.onDismiss(toast.id); },
              }, tr('action.back')))),
          h('button', {
            type: 'button',
            className: 'th-iconbtn',
            'aria-label': tr('toast.dismiss'),
            onClick: () => props.onDismiss(toast.id),
          }, '×'));
      }

      function Drawer(props) {
        const task = props.task;
        const [evidence, setEvidence] = useState(() => (task.acceptance && task.acceptance.evidence) || '');
        const [waiting, setWaiting] = useState(() => task.waiting_on || '');
        const [note, setNote] = useState('');
        const [noteOpen, setNoteOpen] = useState(false);
        // 描述（detail）：展示态渲染附件链接行，编辑态纯 textarea（文本即真相源）
        const [detailDraft, setDetailDraft] = useState(() => String(task.detail || ''));
        const [detailEditing, setDetailEditing] = useState(false);
        // 附件：上传中标记 + 灯箱 + 共享对象 URL 缓存（网格与描述内联图同源）
        const [attachBusy, setAttachBusy] = useState(false);
        const [attachError, setAttachError] = useState('');
        const [lightbox, setLightbox] = useState(null);
        const attachInputRef = useRef(null);
        const attachUrlsRef = useRef({});
        const [, bumpAttachUrls] = useState(0);
        const [assigneeDraft, setAssigneeDraft] = useState(() => (typeof task.assignee === 'string' && !isSelfAssignee(task.assignee) ? task.assignee : ''));
        // 字段编辑（全部走 POST /task/update）
        const [titleDraft, setTitleDraft] = useState(() => String(task.title || ''));
        const [dueDraft, setDueDraft] = useState(() => (task.due ? toLocalInput(task.due) : ''));
        const [priorityDraft, setPriorityDraft] = useState(() => (PRIORITY_ORDER.indexOf(task.priority) >= 0 ? task.priority : 'P1'));
        const [projectsDraft, setProjectsDraft] = useState(() => (Array.isArray(task.projects) ? task.projects.slice() : []));
        const [criteriaDraft, setCriteriaDraft] = useState(() => (task.acceptance && task.acceptance.criteria ? String(task.acceptance.criteria) : ''));
        const [acceptEvidence, setAcceptEvidence] = useState(() => (task.acceptance && task.acceptance.evidence ? String(task.acceptance.evidence) : ''));
        const [saving, setSaving] = useState('');
        const [fieldError, setFieldError] = useState('');
        const assigneeNow = typeof task.assignee === 'string' ? task.assignee.trim() : '';
        const ownerSelf = isSelfAssignee(assigneeNow);
        const busy = props.busy;

        useEffect(() => {
          const onKey = (event) => {
            if (event.key === 'Escape' && !event.isComposing) {
              event.stopPropagation();
              props.onClose();
            }
          };
          document.addEventListener('keydown', onKey);
          return () => document.removeEventListener('keydown', onKey);
        }, [props.onClose]);

        // 附件清单与共享对象 URL：按需 GET /attachment → blob → objectURL。
        // 缓存键 = 附件 file 路径，缩略图网格、描述内联图和灯箱共用这一份。
        const attachments = Array.isArray(task.attachments) ? task.attachments.filter((att) => att !== null && typeof att === 'object' && typeof att.file === 'string') : [];
        const attachKey = attachments.map((att) => att.file).join('|');
        useEffect(() => {
          const urls = attachUrlsRef.current;
          const wanted = new Set(attachments.map((att) => att.file));
          for (const file of Object.keys(urls)) {
            if (wanted.has(file)) continue;
            try { URL.revokeObjectURL(urls[file]); } catch (error) { /* already gone */ }
            delete urls[file];
          }
          let cancelled = false;
          const load = async () => {
            for (const att of attachments) {
              if (cancelled || urls[att.file] !== undefined) continue;
              try {
                const response = await fetch(API_BASE + '/attachment?id=' + encodeURIComponent(task.id)
                  + '&file=' + encodeURIComponent(att.file), { headers: { [TRUST_HEADER]: '1' } });
                if (!response.ok) continue;
                const blob = await response.blob();
                if (cancelled) return;
                urls[att.file] = URL.createObjectURL(blob);
                bumpAttachUrls((version) => version + 1);
              } catch (error) {
                // 这一张没有缩略图：网格与内联图都以占位显示，不阻塞其余
              }
            }
          };
          void load();
          return () => { cancelled = true; };
        }, [attachKey]);
        // 卸载时统一回收对象 URL（Drawer 以 key=任务 id 挂载，换任务即整件重建）
        useEffect(() => () => {
          const urls = attachUrlsRef.current;
          for (const file of Object.keys(urls)) {
            try { URL.revokeObjectURL(urls[file]); } catch (error) { /* already gone */ }
            delete urls[file];
          }
        }, []);

        const meta = STATUS_META[task.status] || STATUS_META.todo;
        const due = dueInfo(task);

        const projectIds = Array.isArray(task.projects) ? task.projects : [];
        const projects = projectIds.map((id) => props.projectsById.get(id)).filter((project) => project !== undefined && project !== null);
        const depends = Array.isArray(task.depends) ? task.depends : [];
        const notes = Array.isArray(task.notes) ? task.notes : [];
        const blockedIds = openDependencies(task, props.taskById);
        // depends 下拉的候选：非 done（todo/doing/waiting/blocked）、排除自己与已有依赖，按 id 排序
        const depCandidates = (() => {
          const list = [];
          for (const other of props.taskById.values()) {
            if (other === null || other === undefined || typeof other.id !== 'string') continue;
            if (other.id === task.id || DEP_CANDIDATE_STATUSES.indexOf(other.status) < 0) continue;
            if (depends.indexOf(other.id) >= 0) continue;
            list.push({
              id: other.id,
              label: other.id + ' · ' + shortTitle(other.title) + '（' + tr((STATUS_META[other.status] || STATUS_META.todo).key) + '）',
            });
          }
          return list.sort((a, b) => a.id.localeCompare(b.id));
        })();
        const subtaskList = Array.isArray(props.subtasks) ? props.subtasks : [];
        const waitEmpty = waiting.trim() === '';
        const waitingNow = task.status === 'waiting';

        // 字段保存统一入口：成功 → Host 刷新（抽屉保持打开）+ toast；失败 → 抽屉内联错误
        const saveField = (key, patch, okTitle) => {
          if (saving !== '') return;
          setSaving(key);
          setFieldError('');
          props.onPatch(task.id, patch).then((result) => {
            setSaving('');
            if (!result.ok) {
              setFieldError(result.error || tr('error.title'));
              return;
            }
            props.onToast(okTitle, '', 'ok');
          });
        };

        // 附件上传：FileReader → base64 → POST /task/attachment；成功后父层刷新（hub 重拉 /state）
        const uploadAttachment = async (file) => {
          if (attachBusy || file === null || file === undefined) return;
          const type = typeof file.type === 'string' ? file.type : '';
          if (!type.startsWith('image/')) {
            setAttachError(tr('att.badType'));
            return;
          }
          setAttachBusy(true);
          setAttachError('');
          try {
            const data = await readFileBase64(file);
            const fallbackExt = type.split('/')[1] || 'png';
            const result = await requestSoft('/task/attachment', {
              id: task.id,
              name: file.name || ('image.' + fallbackExt),
              data: data,
            });
            if (!result.ok) {
              setAttachError(tr('att.addFailed', { message: result.error || ('HTTP ' + result.status) }));
              return;
            }
            props.onToast(tr('att.added'), '', 'ok');
            if (typeof props.onAttachmentChange === 'function') props.onAttachmentChange();
          } catch (error) {
            setAttachError(tr('att.addFailed', { message: messageOf(error) }));
          } finally {
            setAttachBusy(false);
          }
        };

        // 删除附件：POST /task/attachment/remove（Host 会连带清掉 detail 里的链接行）
        const removeAttachment = async (att) => {
          if (attachBusy || att === null || att === undefined) return;
          setAttachBusy(true);
          setAttachError('');
          try {
            const result = await requestSoft('/task/attachment/remove', { id: task.id, attachmentId: att.id });
            if (!result.ok) {
              setAttachError(tr('att.removeFailed', { message: result.error || ('HTTP ' + result.status) }));
              return;
            }
            props.onToast(tr('att.removed'), '', 'ok');
            if (typeof props.onAttachmentChange === 'function') props.onAttachmentChange();
          } finally {
            setAttachBusy(false);
          }
        };

        // 抽屉内粘贴截图：clipboard 里确实是图片才接手（preventDefault 仅对图片）
        const onPasteAttachment = (event) => {
          const items = event.clipboardData === null || event.clipboardData === undefined
            ? null : event.clipboardData.items;
          if (items === null || items === undefined) return;
          let image = null;
          for (const item of items) {
            if (item === null || item === undefined || item.kind !== 'file') continue;
            if (typeof item.type !== 'string' || !item.type.startsWith('image/')) continue;
            const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
            if (file !== null && file !== undefined) {
              image = file;
              break;
            }
          }
          if (image === null) return;
          event.preventDefault();
          void uploadAttachment(image);
        };

        const actions = [];
        if (task.status === 'todo') {
          actions.push(h('button', { key: 'start', type: 'button', className: 'th-btn th-btn--primary', disabled: busy, onClick: () => props.onStart(task.id) }, tr('action.start')));
          actions.push(h('button', { key: 'wait', type: 'button', className: 'th-btn', disabled: busy, onClick: () => props.onWait(task.id, waiting) }, tr('action.wait')));
        } else if (task.status === 'doing') {
          actions.push(h('button', { key: 'wait', type: 'button', className: 'th-btn th-btn--primary', disabled: busy, onClick: () => props.onWait(task.id, waiting) }, tr('action.wait')));
          actions.push(h('button', { key: 'todo', type: 'button', className: 'th-btn th-btn--ghost', disabled: busy, onClick: () => props.onToTodo(task.id) }, tr('action.toTodo')));
        } else if (task.status === 'waiting') {
          actions.push(h('button', { key: 'unwait', type: 'button', className: 'th-btn th-btn--primary', disabled: busy, onClick: () => props.onUnwait(task.id) }, tr('action.unwait')));
        } else if (task.status === 'unverified') {
          actions.push(h('button', { key: 'rework', type: 'button', className: 'th-btn th-btn--ghost', disabled: busy, onClick: () => props.onRework(task.id) }, tr('action.rework')));
        } else if (task.status === 'done') {
          actions.push(h('button', { key: 'reopen', type: 'button', className: 'th-btn th-btn--ghost', disabled: busy, onClick: () => props.onToTodo(task.id) }, tr('action.reopen')));
        } else if (task.status === 'blocked') {
          for (const id of blockedIds) {
            actions.push(h('button', { key: 'dep-' + id, type: 'button', className: 'th-btn th-btn--sm', onClick: () => props.onOpenTask(id) }, tr('drawer.openDep', { id: id })));
          }
        }

        const noteNodes = notes.slice().reverse().map((entry, index) => {
          const key = 'note-' + index;
          if (entry !== null && typeof entry === 'object') {
            return h('div', { key: key, className: 'th-note-item' },
              h('span', { className: 'th-mono th-muted' }, fmtDateTime(entry.at) + ' · '),
              String(entry.text === undefined ? '' : entry.text));
          }
          return h('div', { key: key, className: 'th-note-item' }, String(entry));
        });

        // 大图灯箱：整屏覆盖层显示原尺寸图片，点空白处或 × 关闭；与网格/内联图共用对象 URL
        const lightboxNode = lightbox === null ? null : h('div', {
          className: 'th-lightbox',
          role: 'dialog',
          'aria-label': String(lightbox.name || ''),
          onMouseDown: (event) => { if (event.target === event.currentTarget) setLightbox(null); },
        },
          h('img', {
            src: attachUrlsRef.current[lightbox.file] !== undefined ? attachUrlsRef.current[lightbox.file] : '',
            alt: String(lightbox.name || ''),
          }),
          h('button', {
            type: 'button',
            className: 'th-iconbtn th-lightbox-close',
            'aria-label': tr('att.lightboxClose'),
            onClick: () => setLightbox(null),
          }, '×'));

        const acceptanceBody = [];
        if (task.status === 'done') {
          acceptanceBody.push(h('div', { key: 'done', className: 'th-callout th-callout--ok' },
            h('span', { className: 'th-callout-title' }, tr('drawer.doneTitle')),
            tr('drawer.doneEvidence', { text: (task.acceptance && task.acceptance.evidence) || tr('value.none') }),
            task.every ? h('div', { style: { marginTop: 4 } }, tr('drawer.recurring')) : null));
        } else if (task.status === 'unverified') {
          acceptanceBody.push(h('div', { key: 'unverified', className: 'th-callout th-callout--warn' },
            h('span', { className: 'th-callout-title' }, tr('drawer.unverifiedTitle')),
            tr('drawer.unverifiedNote')));
          acceptanceBody.push(h('div', { key: 'evidence', className: 'th-field', style: { marginTop: 8 } },
            h('label', { className: 'th-label' }, tr('drawer.evidenceLabel')),
            h('textarea', {
              className: 'th-textarea',
              value: evidence,
              placeholder: tr('drawer.evidencePlaceholder'),
              onChange: (event) => setEvidence(event.target.value),
            }),
            h('div', { className: 'th-btn-row', style: { marginTop: 6 } },
              h('button', {
                type: 'button',
                className: 'th-btn th-btn--primary',
                disabled: busy,
                onClick: () => {
                  if (evidence.trim() === '') {
                    props.onWarn(tr('warn.evidenceEmpty'), tr('warn.evidenceEmptyBody'));
                    return;
                  }
                  props.onComplete(task.id, evidence);
                },
              }, tr('action.addEvidence')))));
        } else if (task.status !== 'blocked') {
          acceptanceBody.push(h('div', { key: 'evidence', className: 'th-field' },
            h('label', { className: 'th-label' }, tr('drawer.evidenceLabel')),
            h('textarea', {
              className: 'th-textarea',
              value: evidence,
              placeholder: tr('drawer.evidencePlaceholder'),
              onChange: (event) => setEvidence(event.target.value),
            }),
            h('div', { className: 'th-btn-row', style: { marginTop: 6 } },
              h('button', {
                type: 'button',
                className: 'th-btn th-btn--primary',
                disabled: busy,
                onClick: () => {
                  if (evidence.trim() === '') {
                    props.onWarn(tr('warn.evidenceEmpty'), tr('warn.evidenceEmptyBody'));
                    return;
                  }
                  props.onComplete(task.id, evidence);
                },
              }, tr('action.finishEvidence')),
              h('button', {
                type: 'button',
                className: 'th-btn',
                disabled: busy,
                onClick: () => props.onComplete(task.id, ''),
              }, tr('action.finishNaked')))));
        }
        if (task.status === 'blocked') {
          acceptanceBody.push(h('div', { key: 'blocked', className: 'th-callout th-callout--warn' },
            h('span', { className: 'th-callout-title' }, tr('drawer.blockedTitle')),
            blockedIds.length === 0 ? tr('drawer.blockedFallback') : tr('card.blocked', { ids: blockedIds.join('、') })));
        }

        return h('div', { className: 'th-scrim', onMouseDown: (event) => { if (event.target === event.currentTarget) props.onClose(); } },
          h('aside', { className: 'th-drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': tr('drawer.heading'), onPaste: onPasteAttachment },
            h('div', { className: 'th-drawer-head' },
              h('div', { className: 'th-drawer-main' },
                h('div', { className: 'th-drawer-meta' },
                  h('span', { className: 'th-id' }, String(task.id || '')),
                  h('span', { className: 'th-prio', 'data-prio': task.priority || 'P1' }, task.priority || 'P1'),
                  h('span', { className: 'th-badge th-badge--gray' }, tr(meta.key)),
                  due.text === '' ? null : h('span', { className: 'th-due', 'data-tone': due.tone || undefined, style: { marginLeft: 'auto' } }, due.text)),
                h('h3', { className: 'th-drawer-title' }, String(task.title || ''))),
              h('button', { type: 'button', className: 'th-iconbtn', 'aria-label': tr('action.close'), onClick: props.onClose }, '×')),

            h('div', { className: 'th-drawer-body' },
              h('section', { className: 'th-section' },
                h('h4', { className: 'th-section-title' }, tr('drawer.projects')),
                projects.length === 0
                  ? h('span', { className: 'th-muted' }, tr('value.unassigned'))
                  : h('div', { className: 'th-btn-row' }, projects.map((project) => h('span', { key: project.id, className: 'th-chip' },
                    h(Dot, { color: colorOf(project) }),
                    String(project.name || projectShort(project)))))),

              // 描述：展示态 = pre-wrap 文本行 + 附件链接行渲染成内联缩略图；编辑态 = 纯 textarea
              h('section', { className: 'th-section' },
                h('h4', { className: 'th-section-title' }, tr('drawer.detail')),
                detailEditing
                  ? h('div', { className: 'th-field' },
                    h('textarea', {
                      className: 'th-textarea',
                      style: { minHeight: 128 },
                      value: detailDraft,
                      placeholder: tr('drawer.detailPlaceholder'),
                      onChange: (event) => setDetailDraft(event.target.value),
                    }),
                    h('div', { className: 'th-btn-row', style: { marginTop: 6 } },
                      h('button', {
                        type: 'button',
                        className: 'th-btn th-btn--primary',
                        disabled: saving !== '',
                        onClick: () => {
                          saveField('detail', { detail: detailDraft }, tr('toast.fieldSaved'));
                          setDetailEditing(false);
                        },
                      }, tr('action.save')),
                      h('button', {
                        type: 'button',
                        className: 'th-btn th-btn--ghost',
                        onClick: () => { setDetailDraft(String(task.detail || '')); setDetailEditing(false); },
                      }, tr('action.cancel'))))
                  : h('div', { className: 'th-detail-view' },
                    String(task.detail || '') === ''
                      ? h('span', { className: 'th-hint' }, tr('drawer.detailEmpty'))
                      : String(task.detail || '').split('\n').map((line, index) => {
                        const match = ATTACH_LINK_RE.exec(line);
                        if (match !== null) {
                          const url = attachUrlsRef.current[match[2]];
                          return h('div', { key: index, className: 'th-detail-img' },
                            url !== undefined
                              ? h('img', {
                                src: url,
                                alt: match[1],
                                title: match[1] === '' ? match[2] : match[1],
                                onClick: () => setLightbox({ file: match[2], name: match[1] }),
                              })
                              : h('span', { title: match[2] }, '🖼 ' + (match[1] === '' ? match[2] : match[1])));
                        }
                        if (line === '') return h('div', { key: index, className: 'th-detail-blank' }, ' ');
                        return h('div', { key: index, className: 'th-detail-line' }, line);
                      }),
                    h('div', { className: 'th-btn-row', style: { marginTop: 6 } },
                      h('button', {
                        type: 'button',
                        className: 'th-btn th-btn--sm',
                        onClick: () => { setDetailDraft(String(task.detail || '')); setDetailEditing(true); },
                      }, tr('drawer.detailEdit'))))),

              // 附件：上传（隐藏 file input）+ 抽屉内粘贴 + 缩略图网格（× 删除、点开灯箱）
              h('section', { className: 'th-section' },
                h('h4', { className: 'th-section-title' },
                  tr('att.title') + (attachments.length > 0 ? ' · ' + attachments.length : '')),
                h('div', { className: 'th-btn-row', style: { marginBottom: 6 } },
                  h('input', {
                    ref: attachInputRef,
                    type: 'file',
                    accept: ATTACH_ACCEPT,
                    style: { display: 'none' },
                    onChange: (event) => {
                      const file = event.target.files !== null && event.target.files.length > 0 ? event.target.files[0] : null;
                      event.target.value = '';
                      if (file !== null) void uploadAttachment(file);
                    },
                  }),
                  h('button', {
                    type: 'button',
                    className: 'th-btn th-btn--sm',
                    disabled: attachBusy,
                    onClick: () => { if (attachInputRef.current !== null) attachInputRef.current.click(); },
                  }, attachBusy ? tr('att.uploading') : tr('att.upload')),
                  h('span', { className: 'th-hint' }, tr('att.pasteHint'))),
                attachError === '' ? null : h('div', { className: 'th-error', style: { marginTop: 0, marginBottom: 8 } },
                  h('span', { className: 'th-error-text' }, attachError)),
                attachments.length === 0
                  ? h('div', { className: 'th-hint' }, tr('att.empty'))
                  : h('div', { className: 'th-att-grid' },
                    attachments.map((att) => {
                      const url = attachUrlsRef.current[att.file];
                      return h('figure', { key: String(att.id || '') + '|' + String(att.file || ''), className: 'th-att-item' },
                        h('button', {
                          type: 'button',
                          className: 'th-att-thumb',
                          title: String(att.name || att.file),
                          onClick: () => { if (attachUrlsRef.current[att.file] !== undefined) setLightbox({ file: att.file, name: att.name }); },
                        },
                          url !== undefined
                            ? h('img', { src: url, alt: String(att.name || '') })
                            : h('span', { className: 'th-hint' }, '…')),
                        h('figcaption', { className: 'th-att-cap' },
                          h('span', { className: 'th-att-name', title: String(att.name || '') }, String(att.name || '')),
                          h('span', { className: 'th-att-size' }, fmtBytes(att.size)),
                          h('button', {
                            type: 'button',
                            className: 'th-iconbtn',
                            style: { width: 18, height: 18, fontSize: 12 },
                            'aria-label': tr('att.remove'),
                            disabled: attachBusy,
                            onClick: () => { void removeAttachment(att); },
                          }, '×')));
                    }))),

              h('section', { className: 'th-section' },
                h('h4', { className: 'th-section-title' }, tr('owner.assignee')),
                h('div', { className: 'th-btn-row', style: { marginBottom: 6 } },
                  h('span', { className: 'th-chip' }, ownerSelf
                    ? tr('owner.self', { name: SELF_MARK })
                    : (assigneeNow === '' ? tr('owner.mine') : assigneeNow))),
                h('div', { className: 'th-btn-row' },
                  h('input', {
                    className: 'th-input',
                    style: { maxWidth: 200 },
                    value: assigneeDraft,
                    placeholder: ownerSelf ? tr('owner.toOther') : tr('owner.assigneePlaceholder'),
                    onChange: (event) => setAssigneeDraft(event.target.value),
                  }),
                  h('button', {
                    type: 'button',
                    className: 'th-btn',
                    disabled: busy,
                    onClick: () => props.onAssignee(task.id, assigneeDraft),
                  }, tr('owner.save')),
                  ownerSelf ? null : h('label', { className: 'th-check', 'data-on': task.watch === true ? 'true' : 'false' },
                    h('input', {
                      type: 'checkbox',
                      checked: task.watch === true,
                      onChange: () => props.onWatch(task.id, task.watch !== true),
                    }),
                    tr('owner.watchOnly')))),

              subtaskList.length === 0 ? null : h('section', { className: 'th-section' },
                h('h4', { className: 'th-section-title' }, tr('drawer.subtasks') + ' · ' + subtaskList.length),
                h('div', { className: 'th-sub-list' }, subtaskList.map((entry) => {
                  const child = entry.task;
                  const childMeta = STATUS_META[child.status] || STATUS_META.todo;
                  const childDue = dueInfo(child);
                  return h('div', {
                    key: child.id,
                    className: 'th-sub-item',
                    role: 'button',
                    tabIndex: 0,
                    'data-done': child.status === 'done' ? 'true' : undefined,
                    style: { paddingLeft: 4 + entry.depth * 10 },
                    title: String(child.title || ''),
                    onClick: () => props.onOpenTask(child.id),
                    onKeyDown: (event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        props.onOpenTask(child.id);
                      }
                    },
                  },
                    h('i', { className: 'th-dot', style: { background: childMeta.color, width: 6, height: 6, flex: '0 0 6px' } }),
                    h('span', { className: 'th-id' }, String(child.id || '')),
                    h('span', { className: 'th-sub-title' }, String(child.title || '')),
                    childDue.text === '' ? null : h('span', { className: 'th-due', 'data-tone': childDue.tone || undefined }, childDue.text));
                }))),

              h('section', { className: 'th-section' },
                h('h4', { className: 'th-section-title' }, tr('drawer.actions')),
                h('div', { className: 'th-btn-row' }, actions),
                h('div', { className: 'th-field', style: { marginTop: 10 } },
                  h('label', { className: 'th-label' }, tr('action.priority')),
                  h('div', { className: 'th-btn-row' },
                    h('select', {
                      className: 'th-select',
                      value: priorityDraft,
                      'aria-label': tr('action.priority'),
                      disabled: busy || saving !== '',
                      onChange: (event) => {
                        const next = event.target.value;
                        setPriorityDraft(next);
                        saveField('priority', { priority: next }, tr('toast.fieldSaved'));
                      },
                    }, PRIORITY_ORDER.map((priority) => h('option', { key: priority, value: priority }, priority)))))),

              h('section', { className: 'th-section' },
                h('h4', { className: 'th-section-title' }, tr('drawer.acceptance')),
                h('div', { className: 'th-hint', style: { marginBottom: 6 } },
                  task.acceptance && task.acceptance.criteria
                    ? tr('drawer.criteria', { text: String(task.acceptance.criteria) })
                    : tr('drawer.criteriaMissing')),
                acceptanceBody),

              h('section', { className: 'th-section' },
                h('h4', { className: 'th-section-title' }, tr('drawer.fields')),
                h('div', { className: 'th-hint', style: { marginBottom: 8 } }, tr('drawer.editHint')),
                fieldError === '' ? null : h('div', { className: 'th-error', style: { marginTop: 0, marginBottom: 8 } },
                  h('span', { className: 'th-error-text' }, fieldError)),
                // 标题
                h('div', { className: 'th-field' },
                  h('label', { className: 'th-label' }, tr('drawer.fieldTitle')),
                  h('div', { className: 'th-btn-row' },
                    h('input', {
                      className: 'th-input',
                      value: titleDraft,
                      onChange: (event) => setTitleDraft(event.target.value),
                    }),
                    h('button', {
                      type: 'button',
                      className: 'th-btn',
                      disabled: saving !== '' || titleDraft.trim() === '',
                      onClick: () => saveField('title', { title: titleDraft.trim() }, tr('toast.fieldSaved')),
                    }, tr('action.save')))),
                // 截止
                h('div', { className: 'th-field', style: { marginTop: 8 } },
                  h('label', { className: 'th-label' }, tr('field.due')),
                  h('div', { className: 'th-btn-row' },
                    h('input', {
                      className: 'th-input',
                      type: 'datetime-local',
                      value: dueDraft,
                      onChange: (event) => setDueDraft(event.target.value),
                    }),
                    h('button', {
                      type: 'button',
                      className: 'th-btn',
                      disabled: saving !== '',
                      onClick: () => saveField('due', { due: dueDraft === '' ? null : isoWithOffset(new Date(dueDraft)) }, tr('toast.fieldSaved')),
                    }, tr('action.save')),
                    h('button', {
                      type: 'button',
                      className: 'th-btn th-btn--ghost',
                      disabled: saving !== '' || task.due === null || task.due === undefined,
                      onClick: () => {
                        setDueDraft('');
                        saveField('due', { due: null }, tr('toast.fieldCleared'));
                      },
                    }, tr('action.clear')))),
                // 项目（多选）
                h('div', { className: 'th-field', style: { marginTop: 8 } },
                  h('label', { className: 'th-label' }, tr('drawer.projectsLabel')),
                  h('div', { className: 'th-checks' }, props.projects.map((project) => {
                    const on = projectsDraft.indexOf(project.id) >= 0;
                    return h('label', {
                      key: project.id,
                      className: 'th-check',
                      'data-on': on ? 'true' : 'false',
                    },
                      h('input', {
                        type: 'checkbox',
                        checked: on,
                        onChange: () => setProjectsDraft((previous) => (previous.indexOf(project.id) >= 0
                          ? previous.filter((id) => id !== project.id)
                          : previous.concat([project.id]))),
                      }),
                      String(project.name || project.id));
                  })),
                  h('div', { className: 'th-btn-row', style: { marginTop: 6 } },
                    h('button', {
                      type: 'button',
                      className: 'th-btn',
                      disabled: saving !== '' || projectsDraft.length === 0,
                      onClick: () => saveField('projects', { projects: projectsDraft.slice() }, tr('toast.fieldSaved')),
                    }, tr('action.save')),
                    projectsDraft.length === 0
                      ? h('span', { className: 'th-hint' }, tr('warn.projectRequired'))
                      : null)),
                // 等待原因（任何状态都能设为等待）
                h('div', { className: 'th-field', style: { marginTop: 8 } },
                  h('label', { className: 'th-label' }, tr('field.waitingOn')),
                  h('div', { className: 'th-btn-row' },
                    h('input', {
                      className: 'th-input',
                      value: waiting,
                      placeholder: tr('placeholder.waiting'),
                      onChange: (event) => setWaiting(event.target.value),
                    }),
                    h('button', {
                      type: 'button',
                      className: 'th-btn' + (waitingNow ? '' : ' th-btn--primary'),
                      disabled: saving !== '' || waitEmpty,
                      onClick: () => saveField('waiting',
                        waitingNow ? { waiting_on: waiting.trim() } : { status: 'waiting', waiting_on: waiting.trim() },
                        waitingNow ? tr('toast.fieldSaved') : tr('toast.toWaiting')),
                    }, waitingNow ? tr('action.saveWaiting') : tr('action.setWaiting'))),
                  waitEmpty ? h('div', { className: 'th-hint', style: { marginTop: 3 } }, tr('drawer.waitRequired')) : null),
                // 验收判据 / 证据
                h('div', { className: 'th-field', style: { marginTop: 8 } },
                  h('label', { className: 'th-label' }, tr('drawer.acceptanceLabel')),
                  h('div', { className: 'th-btn-row', style: { flexDirection: 'column', alignItems: 'stretch' } },
                    h('input', {
                      className: 'th-input',
                      value: criteriaDraft,
                      placeholder: tr('drawer.criteriaPlaceholder'),
                      onChange: (event) => setCriteriaDraft(event.target.value),
                    }),
                    h('input', {
                      className: 'th-input',
                      value: acceptEvidence,
                      placeholder: tr('drawer.evidencePlaceholder'),
                      onChange: (event) => setAcceptEvidence(event.target.value),
                    })),
                  h('div', { className: 'th-btn-row', style: { marginTop: 6 } },
                    h('button', {
                      type: 'button',
                      className: 'th-btn',
                      disabled: saving !== '',
                      onClick: () => saveField('acceptance', {
                        acceptance: { criteria: criteriaDraft, evidence: acceptEvidence },
                      }, tr('toast.fieldSaved')),
                    }, tr('action.save')))),
                // 前置任务 depends（chips 移除 + 下拉添加，增删统一走 saveField → POST /task/update）
                h('div', { className: 'th-field', style: { marginTop: 8 } },
                  h('label', { className: 'th-label' }, tr('field.depends')),
                  depends.length === 0
                    ? h('div', { className: 'th-hint' }, tr('drawer.depNone'))
                    : h('div', { className: 'th-btn-row' }, depends.map((id) => {
                      const other = props.taskById.get(id);
                      const chipText = other === undefined || other === null
                        ? id
                        : id + ' ' + shortTitle(other.title) + '（' + tr((STATUS_META[other.status] || STATUS_META.todo).key) + '）';
                      return h('span', { key: id, className: 'th-chip' },
                        chipText,
                        h('button', {
                          type: 'button',
                          className: 'th-iconbtn',
                          style: { width: 16, height: 16, fontSize: 13 },
                          'aria-label': tr('toast.depRemoved', { id: id }),
                          disabled: busy || saving !== '',
                          onClick: () => saveField('depends',
                            { depends: depends.filter((entry) => entry !== id) },
                            tr('toast.depRemoved', { id: id })),
                        }, '×'));
                    })),
                  depCandidates.length === 0 ? null : h('select', {
                    className: 'th-select',
                    value: '',
                    'aria-label': tr('drawer.depAdd'),
                    disabled: busy || saving !== '',
                    onChange: (event) => {
                      const next = event.target.value;
                      if (next === '' || depends.indexOf(next) >= 0) return;
                      saveField('depends', { depends: depends.concat([next]) }, tr('toast.depAdded', { id: next }));
                    },
                  },
                    [h('option', { key: 'add', value: '' }, tr('drawer.depAdd'))].concat(
                      depCandidates.map((entry) => h('option', { key: entry.id, value: entry.id }, entry.label)))),
                  h('div', { className: 'th-hint', style: { marginTop: 3 } }, tr('drawer.dependsHint'))),
                h('dl', { className: 'th-kv', style: { marginTop: 10 } },
                  h('dt', null, tr('field.every')),
                  h('dd', null, task.every
                    ? h('span', null, String(task.every), h('span', { className: 'th-mono th-muted', style: { marginLeft: 6 } },
                      JSON.stringify(task.every_parsed || {})))
                    : h('span', { className: 'th-muted' }, tr('value.once'))),
                  h('dt', null, tr('field.source')),
                  h('dd', {
                    title: sourceRef(task) === '' ? tr('src.unknown') : sourceRef(task),
                  }, describeSource(task)),
                  h('dt', null, tr('field.created')),
                  h('dd', { className: 'th-mono th-muted' }, fmtDateTime(task.created_at)),
                  h('dt', null, tr('field.updated')),
                  h('dd', { className: 'th-mono th-muted' }, fmtDateTime(task.updated_at)),
                  task.done_at ? h('dt', null, tr('field.doneAt')) : null,
                  task.done_at ? h('dd', { className: 'th-mono th-muted' }, fmtDateTime(task.done_at)) : null,
                  h('dt', null, tr('field.session')),
                  h('dd', { className: 'th-mono th-muted' }, tr('value.sessionReserved')))),

              h('section', { className: 'th-section' },
                h('h4', { className: 'th-section-title' }, tr('drawer.notes')),
                noteNodes.length === 0 ? h('div', { className: 'th-hint' }, tr('value.none')) : noteNodes,
                noteOpen
                  ? h('div', { className: 'th-field', style: { marginTop: 8 } },
                    h('textarea', {
                      className: 'th-textarea',
                      value: note,
                      placeholder: tr('drawer.notePlaceholder'),
                      onChange: (event) => setNote(event.target.value),
                    }),
                    h('div', { className: 'th-btn-row', style: { marginTop: 6 } },
                      h('button', {
                        type: 'button',
                        className: 'th-btn th-btn--primary',
                        disabled: busy,
                        onClick: () => {
                          if (note.trim() === '') return;
                          props.onNote(task.id, note.trim());
                          setNote('');
                          setNoteOpen(false);
                        },
                      }, tr('drawer.noteSave'))))
                  : h('button', {
                    type: 'button',
                    className: 'th-btn th-btn--sm',
                    onClick: () => setNoteOpen(true),
                  }, tr('drawer.noteAdd')))),

            h('div', { className: 'th-drawer-foot' },
              h('button', { type: 'button', className: 'th-btn th-btn--ghost', onClick: props.onClose }, tr('action.close')),
              h('span', { className: 'th-hint', style: { marginLeft: 'auto' } }, tr('drawer.footHint')))),
          lightboxNode);
      }

      function NewTaskDrawer(props) {
        const activeProjects = props.projects.filter((project) => project !== null && project !== undefined && project.status !== 'archived');
        // 已归档项目也可选（如给已 TO 项目补 ATE 测试任务）：灰显 + 保存时自动恢复活跃。
        const archivedProjects = props.projects.filter((project) => project !== null && project !== undefined && project.status === 'archived');
        const [newProjectOpen, setNewProjectOpen] = useState(false);
        const [newProjectName, setNewProjectName] = useState('');
        const [submitting, setSubmitting] = useState(false);
        const [fieldError, setFieldError] = useState('');
        const [form, setForm] = useState(() => {
          const now = new Date();
          // 默认截止：今天向后推 3 天的 18:00（当日 18:00 已过也不影响——
          // 基准日就是今天，+3 天必然在未来）。
          const due = new Date(now.getTime());
          due.setDate(due.getDate() + 3);
          due.setHours(18, 0, 0, 0);
          const misc = activeProjects.filter((project) => project.kind === 'company-misc');
          return {
            title: '',
            projects: misc.length > 0 ? [misc[0].id] : (activeProjects.length > 0 ? [activeProjects[0].id] : []),
            priority: 'P1',
            status: 'todo',
            due: toLocalInput(due.toISOString()),
            detail: '',
            criteria: '',
            waiting: '',
            assignee: '',
            watch: false,
          };
        });
        const patch = (next) => setForm((previous) => Object.assign({}, previous, next));

        useEffect(() => {
          const onKey = (event) => {
            if (event.key === 'Escape' && !event.isComposing) {
              event.stopPropagation();
              props.onClose();
            }
          };
          document.addEventListener('keydown', onKey);
          return () => document.removeEventListener('keydown', onKey);
        }, [props.onClose]);

        const toggleProject = (id) => setForm((previous) => {
          const has = previous.projects.indexOf(id) >= 0;
          return Object.assign({}, previous, {
            projects: has ? previous.projects.filter((item) => item !== id) : previous.projects.concat([id]),
          });
        });

        // 选中的已归档项目（保存时自动恢复活跃）
        const selectedArchived = form.projects.some((id) => {
          const project = props.projects.find((entry) => entry !== null && entry !== undefined && entry.id === id);
          return project !== undefined && project.status === 'archived';
        });

        const save = async () => {
          if (submitting) return;
          const title = form.title.trim();
          if (title === '') {
            props.onWarn(tr('warn.titleRequired'), tr('warn.titleRequiredBody'));
            return;
          }
          if (form.status === 'waiting' && form.waiting.trim() === '') {
            props.onWarn(tr('warn.waitingRequired'), tr('warn.waitingRequiredBody'));
            return;
          }
          setSubmitting(true);
          setFieldError('');
          try {
            // 就地新建项目：重名（精确匹配）直接复用；否则按名称前缀推断分类创建。
            const projectIds = form.projects.slice();
            const trimmedNew = newProjectName.trim();
            if (trimmedNew !== '') {
              const existing = props.projects.find((entry) => entry !== null && entry !== undefined && String(entry.name).trim() === trimmedNew);
              if (existing !== undefined) {
                if (projectIds.indexOf(existing.id) < 0) projectIds.push(existing.id);
              } else {
                const kind = trimmedNew.startsWith('公司项目/') ? 'company-project'
                  : (trimmedNew.startsWith('个人') ? 'personal' : 'company-misc');
                const today = new Date();
                const startedAt = today.getFullYear() + '-' + pad2(today.getMonth() + 1) + '-' + pad2(today.getDate());
                const result = await requestSoft('/projects', { name: trimmedNew, kind, started_at: startedAt });
                const payload = result.payload !== null && typeof result.payload === 'object' ? result.payload : {};
                if (!result.ok || payload.project === undefined || payload.project === null || !payload.project.id) {
                  setFieldError(tr('newTask.projectCreateFailed', { message: result.error || payload.error || ('HTTP ' + result.status) }));
                  return;
                }
                projectIds.push(payload.project.id);
              }
            }
            if (projectIds.length === 0) {
              props.onWarn(tr('warn.projectRequired'), tr('warn.projectRequiredBody'));
              return;
            }
            // 恢复选中的已归档项目（任务要挂上去，项目理应回到活跃）。
            for (const id of projectIds) {
              const project = props.projects.find((entry) => entry !== null && entry !== undefined && entry.id === id);
              if (project !== undefined && project.status === 'archived') {
                await requestSoft('/projects/update', { id: id, status: 'active' });
              }
            }
            props.onSave({
              title: title,
              projects: projectIds,
              priority: form.priority,
              status: form.status,
              due: form.due === '' ? null : new Date(form.due).toISOString(),
              detail: form.detail,
              waiting_on: form.status === 'waiting' ? form.waiting.trim() : '',
              assignee: form.assignee.trim() === '' ? null : form.assignee.trim(),
              watch: form.watch === true,
              acceptance: { criteria: form.criteria.trim(), evidence: '' },
              source: { type: 'chat', ref: tr('newTask.sourceRef') },
            });
          } finally {
            setSubmitting(false);
          }
        };

        return h('div', { className: 'th-scrim', onMouseDown: (event) => { if (event.target === event.currentTarget) props.onClose(); } },
          h('aside', { className: 'th-drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': tr('newTask.title') },
            h('div', { className: 'th-drawer-head' },
              h('div', { className: 'th-drawer-main' },
                h('h3', { className: 'th-drawer-title' }, tr('newTask.title')),
                h('div', { className: 'th-hint' }, tr('newTask.intro'))),
              h('button', { type: 'button', className: 'th-iconbtn', 'aria-label': tr('action.close'), onClick: props.onClose }, '×')),

            h('div', { className: 'th-drawer-body' },
              h('div', { className: 'th-field' },
                h('label', { className: 'th-label' }, tr('newTask.titleLabel')),
                h('input', {
                  className: 'th-input',
                  autoFocus: true,
                  value: form.title,
                  placeholder: tr('newTask.titlePlaceholder'),
                  onChange: (event) => patch({ title: event.target.value }),
                  onKeyDown: (event) => { if (event.key === 'Enter') { event.preventDefault(); save(); } },
                })),

              h('div', { className: 'th-field' },
                h('label', { className: 'th-label' }, tr('newTask.detailLabel')),
                h('textarea', {
                  className: 'th-textarea',
                  style: { minHeight: 88 },
                  value: form.detail,
                  placeholder: tr('drawer.detailPlaceholder'),
                  onChange: (event) => patch({ detail: event.target.value }),
                })),

              h('div', { className: 'th-field' },
                h('label', { className: 'th-label' }, tr('newTask.projectsLabel')),
                h('div', { className: 'th-checks' },
                  activeProjects.map((project) => {
                    const on = form.projects.indexOf(project.id) >= 0;
                    return h('label', { key: project.id, className: 'th-check', 'data-on': on ? 'true' : 'false' },
                      h('input', { type: 'checkbox', checked: on, onChange: () => toggleProject(project.id) }),
                      h(Dot, { color: colorOf(project) }),
                      projectShort(project));
                  }),
                  archivedProjects.length > 0 ? archivedProjects.map((project) => {
                    const on = form.projects.indexOf(project.id) >= 0;
                    return h('label', {
                      key: project.id,
                      className: 'th-check',
                      'data-on': on ? 'true' : 'false',
                      'data-archived': 'true',
                      title: tr('newTask.archivedHint'),
                    },
                      h('input', { type: 'checkbox', checked: on, onChange: () => toggleProject(project.id) }),
                      h(Dot, { color: colorOf(project) }),
                      projectShort(project),
                      h('span', { className: 'th-muted', style: { marginLeft: 4 } }, '·' + tr('proj.archive')));
                  }) : null),
                // 就地新建项目（新项目调研第一件事就是任务）
                h('div', { className: 'th-btn-row', style: { marginTop: 6 } },
                  newProjectOpen
                    ? h('div', { style: { flex: 1, minWidth: 0 } },
                      h('input', {
                        className: 'th-input',
                        value: newProjectName,
                        placeholder: tr('newTask.newProjectPlaceholder'),
                        onChange: (event) => setNewProjectName(event.target.value),
                      }),
                      h('div', { className: 'th-hint', style: { marginTop: 3 } },
                        tr('newTask.newProjectHint') + (newProjectName.trim() === '' ? '' : ' · ' + tr('newTask.newProjectWill', { name: newProjectName.trim() }))))
                    : h('button', {
                      type: 'button',
                      className: 'th-btn th-btn--sm',
                      onClick: () => setNewProjectOpen(true),
                    }, tr('newTask.newProject')),
                  newProjectOpen ? h('button', {
                    type: 'button',
                    className: 'th-iconbtn',
                    'aria-label': tr('action.close'),
                    onClick: () => { setNewProjectOpen(false); setNewProjectName(''); },
                  }, '×') : null),
                selectedArchived ? h('div', { className: 'th-hint', style: { marginTop: 4 } }, tr('newTask.archivedHint')) : null,
                fieldError === '' ? null : h('div', { className: 'th-error', style: { marginTop: 6 } },
                  h('span', { className: 'th-error-text' }, fieldError))),

              h('div', { className: 'th-field' },
                h('label', { className: 'th-label' }, tr('newTask.priorityLabel')),
                h('div', { className: 'th-checks' }, PRIORITY_ORDER.map((priority) => h('label', {
                  key: priority,
                  className: 'th-check',
                  'data-on': form.priority === priority ? 'true' : 'false',
                },
                  h('input', {
                    type: 'radio',
                    name: 'th-priority',
                    checked: form.priority === priority,
                    onChange: () => patch({ priority: priority }),
                  }),
                  priority)))),

              h('div', { className: 'th-field' },
                h('label', { className: 'th-label' }, tr('newTask.statusLabel')),
                h('select', {
                  className: 'th-select',
                  value: form.status,
                  onChange: (event) => patch({ status: event.target.value }),
                },
                  h('option', { value: 'todo' }, tr('status.todo')),
                  h('option', { value: 'doing' }, tr('status.doing')),
                  h('option', { value: 'waiting' }, tr('status.waiting')))),

              h('div', { className: 'th-field' },
                h('label', { className: 'th-label' }, tr('newTask.dueLabel')),
                h('input', {
                  className: 'th-input',
                  type: 'datetime-local',
                  value: form.due,
                  onChange: (event) => patch({ due: event.target.value }),
                })),

              h('div', { className: 'th-field' },
                h('label', { className: 'th-label' }, tr('newTask.acceptanceLabel')),
                h('input', {
                  className: 'th-input',
                  value: form.criteria,
                  placeholder: tr('newTask.acceptancePlaceholder'),
                  onChange: (event) => patch({ criteria: event.target.value }),
                })),

              h('div', { className: 'th-field' },
                h('label', { className: 'th-label' }, tr('owner.assignee')),
                h('div', { className: 'th-btn-row' },
                  h('input', {
                    className: 'th-input',
                    style: { maxWidth: 220 },
                    value: form.assignee,
                    placeholder: tr('owner.assigneePlaceholder'),
                    onChange: (event) => patch({ assignee: event.target.value }),
                  }),
                  h('label', { className: 'th-check', 'data-on': form.watch === true ? 'true' : 'false' },
                    h('input', {
                      type: 'checkbox',
                      checked: form.watch === true,
                      onChange: () => patch({ watch: form.watch !== true }),
                    }),
                    tr('owner.watchOnly')))),

              form.status === 'waiting' ? h('div', { className: 'th-field' },
                h('label', { className: 'th-label' }, tr('newTask.waitingLabel')),
                h('input', {
                  className: 'th-input',
                  value: form.waiting,
                  placeholder: tr('placeholder.waiting'),
                  onChange: (event) => patch({ waiting: event.target.value }),
                })) : null),

            h('div', { className: 'th-drawer-foot' },
              h('button', { type: 'button', className: 'th-btn th-btn--primary', disabled: props.busy || submitting, onClick: save },
                props.busy || submitting ? tr('action.saving') : tr('action.save')),
              h('button', { type: 'button', className: 'th-btn th-btn--ghost', onClick: props.onClose }, tr('action.cancel')),
              h('span', { className: 'th-hint', style: { marginLeft: 'auto' } }, tr('newTask.footnote')))));
      }

      // ---------------- 采集导入（GET /candidates → 勾选 → POST /candidates/commit） ----------------
      const IMPORT_GROUPS = ['notes', 'daily'];
      const IMPORT_RISKY_FLAGS = ['maybe-memo', 'image-embed'];
      const IMPORT_FLAG_KEYS = {
        'maybe-memo': 'import.item.memo',
        'image-embed': 'import.item.image',
        'multi-project-title': 'import.item.multiTitle',
        'orphan-child': 'import.item.orphan',
      };

      function importFlagLabel(flag) {
        if (typeof flag !== 'string') return String(flag);
        if (IMPORT_FLAG_KEYS[flag] !== undefined) return tr(IMPORT_FLAG_KEYS[flag]);
        if (flag.indexOf('unknown-project:') === 0) {
          return tr('import.item.unknownProject', { ref: flag.slice('unknown-project:'.length) });
        }
        return flag;
      }

      function candidateOrigin(candidate) {
        if (candidate !== null && candidate !== undefined
          && typeof candidate.origin === 'string' && IMPORT_GROUPS.indexOf(candidate.origin) >= 0) {
          return candidate.origin;
        }
        return 'notes';
      }

      function candidateKey(candidate) {
        if (candidate === null || candidate === undefined) return '';
        if (typeof candidate.key === 'string' && candidate.key !== '') return candidate.key;
        return typeof candidate.external_key === 'string' ? candidate.external_key : '';
      }

      // 默认只勾「新建且无风险旗标」的候选：maybe-memo / image-embed 默认不勾（采集红线）。
      function defaultImportSelection(items) {
        const next = {};
        for (const item of items) {
          const key = candidateKey(item);
          if (key === '') continue;
          if (String(item.kind || 'new') !== 'new') continue;
          const flags = Array.isArray(item.flags) ? item.flags : [];
          if (flags.some((flag) => IMPORT_RISKY_FLAGS.indexOf(flag) >= 0)) continue;
          next[key] = true;
        }
        return next;
      }

      function ImportDrawer(props) {
        const [load, setLoad] = useState({ status: 'loading', items: [], error: '' });
        const [selected, setSelected] = useState({});
        const [submitting, setSubmitting] = useState(false);
        const [submitError, setSubmitError] = useState('');
        const [round, setRound] = useState(0);
        // 提交中的硬闸门：不依赖渲染后的 submitting 值，避免同一帧内连点两次造成重复入库。
        const inFlight = React.useRef(false);

        useEffect(() => {
          const onKey = (event) => {
            if (event.key === 'Escape' && !event.isComposing) {
              event.stopPropagation();
              props.onClose();
            }
          };
          document.addEventListener('keydown', onKey);
          return () => document.removeEventListener('keydown', onKey);
        }, [props.onClose]);

        // 每次打开（以及点「重新扫描」）都重新拉；不缓存候选，Host 是唯一真相。
        useEffect(() => {
          let live = true;
          setLoad({ status: 'loading', items: [], error: '' });
          setSubmitError('');
          requestSoft('/candidates?source=all').then((result) => {
            if (!live) return;
            const payload = result.payload !== null && typeof result.payload === 'object' ? result.payload : {};
            const items = Array.isArray(payload.candidates)
              ? payload.candidates.filter((item) => item !== null && item !== undefined)
              : [];
            if (!result.ok && items.length === 0) {
              setLoad({ status: 'failed', items: [], error: result.error || ('HTTP ' + result.status) });
              setSelected({});
              return;
            }
            setLoad({ status: 'ready', items: items, error: '' });
            setSelected(defaultImportSelection(items));
          });
          return () => { live = false; };
        }, [round]);

        const pickedKeys = Object.keys(selected).filter((key) => selected[key] === true);
        const allKeys = load.items.map(candidateKey).filter((key) => key !== '');

        const toggle = (key) => setSelected((previous) => {
          const next = Object.assign({}, previous);
          if (next[key]) delete next[key];
          else next[key] = true;
          return next;
        });
        const setMany = (keys, value) => setSelected((previous) => {
          const next = Object.assign({}, previous);
          for (const key of keys) {
            if (value) next[key] = true;
            else delete next[key];
          }
          return next;
        });

        const commit = () => {
          if (inFlight.current || pickedKeys.length === 0) return;
          inFlight.current = true;
          setSubmitting(true);
          setSubmitError('');
          hub.run('/candidates/commit', { keys: pickedKeys, source: 'all' }).then((result) => {
            inFlight.current = false;
            setSubmitting(false);
            if (!result.ok) {
              setSubmitError(result.message || tr('error.title'));
              return;
            }
            const payload = result.payload || {};
            props.onCommitted({
              created: Array.isArray(payload.created) ? payload.created.length : 0,
              updated: Array.isArray(payload.updated) ? payload.updated.length : 0,
              skipped: Array.isArray(payload.skipped) ? payload.skipped.length : 0,
            });
          }).catch((error) => {
            inFlight.current = false;
            setSubmitting(false);
            setSubmitError(messageOf(error));
          });
        };

        const renderItem = (item) => {
          const key = candidateKey(item);
          const draft = item.draft !== null && typeof item.draft === 'object' ? item.draft : {};
          const title = String(item.title === undefined ? (draft.title || '') : item.title);
          const flags = Array.isArray(item.flags) ? item.flags : [];
          const risky = flags.some((flag) => IMPORT_RISKY_FLAGS.indexOf(flag) >= 0);
          const kind = String(item.kind || 'new');
          const projectIds = Array.isArray(draft.projects) ? draft.projects : [];
          const projects = projectIds
            .map((id) => props.projectsById.get(id))
            .filter((project) => project !== undefined && project !== null);
          const due = dueInfo({ due: draft.due === undefined ? null : draft.due, status: 'todo' });
          const parentKey = draft.parentKey !== undefined && draft.parentKey !== null
            ? draft.parentKey
            : (draft.parent !== undefined ? draft.parent : null);
          const metas = [];
          if (projects.length === 0) {
            metas.push(h('span', { key: 'noproj' }, tr('value.unassigned')));
          }
          for (const project of projects) {
            metas.push(h('span', { key: 'p-' + project.id, className: 'th-pname' },
              h(Dot, { color: colorOf(project) }),
              projectShort(project)));
          }
          metas.push(h('span', { key: 'prio', className: 'th-prio', 'data-prio': draft.priority || 'P1' }, draft.priority || 'P1'));
          // 负责人（外部源会带）：self 只显示「我」，不回显名字
          const assignee = typeof draft.assignee === 'string' ? draft.assignee.trim() : '';
          if (assignee !== '') {
            metas.push(h('span', { key: 'assignee', className: 'th-owner-chip' },
              isSelfAssignee(assignee) ? tr('owner.selfShort') : tr('owner.chip', { name: assignee })));
          }
          if (due.text !== '') {
            metas.push(h('span', { key: 'due', className: 'th-due', 'data-tone': due.tone || undefined, style: { marginLeft: 0 } }, due.text));
          }
          if (parentKey !== null && parentKey !== '') {
            metas.push(h(Badge, { key: 'sub', tone: 'gray', text: tr('import.item.sub') }));
          }
          if (kind === 'update') {
            metas.push(h(Badge, { key: 'kind', tone: 'blue', text: tr('import.item.update') }));
          } else if (kind === 'duplicate') {
            metas.push(h(Badge, { key: 'kind', tone: 'amber', text: tr('import.item.dup') }));
          }
          const targetId = item.target !== null && typeof item.target === 'object' ? item.target.id : null;
          if (targetId !== null && targetId !== undefined) {
            metas.push(h('span', { key: 'target', className: 'th-mono' }, tr('import.item.existing', { id: String(targetId) })));
          }
          for (const flag of flags) {
            metas.push(h(Badge, { key: 'flag-' + String(flag), tone: 'gray', text: importFlagLabel(flag) }));
          }
          return h('label', {
            key: key === '' ? 'item-' + title : key,
            className: 'th-import-item',
            'data-risky': risky ? 'true' : 'false',
            'data-sub': parentKey !== null && parentKey !== '' ? 'true' : 'false',
            title: title,
          },
            h('input', {
              type: 'checkbox',
              checked: selected[key] === true,
              onChange: () => toggle(key),
            }),
            h('div', { className: 'th-import-main' },
              h('div', { className: 'th-import-title' }, title),
              h('div', { className: 'th-import-meta' }, metas)));
        };

        const renderGroup = (id) => {
          const items = load.items.filter((item) => candidateOrigin(item) === id);
          const keys = items.map(candidateKey).filter((key) => key !== '');
          const groupPicked = keys.filter((key) => selected[key] === true).length;
          const emptyHint = tr('import.empty');
          return h('section', { key: id, className: 'th-import-group' },
            h('header', { className: 'th-import-head' },
              h('span', { className: 'th-import-group-title' }, tr('import.group.' + id)),
              h('span', { className: 'th-count' }, tr('import.count', { n: items.length })),
              keys.length === 0 ? null : h('span', { className: 'th-import-picked' },
                tr('import.picked', { n: groupPicked, total: keys.length })),
              keys.length === 0 ? null : h('span', { className: 'th-btn-row', style: { marginLeft: 'auto' } },
                h('button', {
                  type: 'button',
                  className: 'th-btn th-btn--sm th-btn--ghost',
                  onClick: () => setMany(keys, true),
                }, tr('import.selectAll')),
                h('button', {
                  type: 'button',
                  className: 'th-btn th-btn--sm th-btn--ghost',
                  onClick: () => setMany(keys, false),
                }, tr('import.selectNone')))),
            items.length === 0
              ? h('div', { className: 'th-import-empty' }, emptyHint)
              : h('div', { className: 'th-import-list' }, items.map(renderItem)));
        };

        const body = [];
        if (submitError !== '') {
          body.push(h('div', { key: 'submit-error', className: 'th-error', style: { marginTop: 0, marginBottom: 10 } },
            h('span', { className: 'th-error-text' }, submitError)));
        }
        if (load.status === 'loading') {
          body.push(h('div', { key: 'loading', className: 'th-hint' }, tr('import.loading')));
        } else if (load.status === 'failed') {
          body.push(h('div', { key: 'failed', className: 'th-callout th-callout--warn' },
            tr('import.failed', { message: load.error }),
            h('div', { className: 'th-btn-row', style: { marginTop: 6 } },
              h('button', {
                type: 'button',
                className: 'th-btn th-btn--sm',
                onClick: () => setRound((value) => value + 1),
              }, tr('import.retry')))));
        } else {
          body.push(h('div', { key: 'global', className: 'th-btn-row', style: { marginBottom: 10 } },
            h('button', {
              type: 'button',
              className: 'th-btn th-btn--sm',
              disabled: allKeys.length === 0,
              onClick: () => setMany(allKeys, true),
            }, tr('import.selectAll')),
            h('button', {
              type: 'button',
              className: 'th-btn th-btn--sm',
              disabled: allKeys.length === 0,
              onClick: () => setMany(allKeys, false),
            }, tr('import.selectNone')),
            h('span', { className: 'th-import-picked', style: { marginLeft: 'auto' } },
              tr('import.picked', { n: pickedKeys.length, total: allKeys.length }))));
          if (load.items.length === 0) {
            body.push(h('div', { key: 'empty', className: 'th-hint' }, tr('import.empty')));
          }
          for (const id of IMPORT_GROUPS) body.push(renderGroup(id));
        }

        return h('div', { className: 'th-scrim', onMouseDown: (event) => { if (event.target === event.currentTarget) props.onClose(); } },
          h('aside', { className: 'th-drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': tr('import.title') },
            h('div', { className: 'th-drawer-head' },
              h('div', { className: 'th-drawer-main' },
                h('h3', { className: 'th-drawer-title' }, tr('import.title')),
                h('div', { className: 'th-hint' }, tr('import.intro'))),
              h('button', { type: 'button', className: 'th-iconbtn', 'aria-label': tr('action.close'), onClick: props.onClose }, '×')),
            h('div', { className: 'th-drawer-body' }, body),
            h('div', { className: 'th-drawer-foot' },
              h('button', {
                type: 'button',
                className: 'th-btn th-btn--primary',
                disabled: submitting || pickedKeys.length === 0,
                onClick: commit,
              }, submitting ? tr('import.committing') : tr('import.commit', { n: pickedKeys.length })),
              h('button', {
                type: 'button',
                className: 'th-btn th-btn--ghost',
                disabled: submitting,
                onClick: props.onClose,
              }, tr('action.cancel')))));
      }

      // ---------------- 新建项目（GET /projects/suggestions → POST /projects/bootstrap，404 降级） ----------------
      function NewProjectDrawer(props) {
        const [form, setForm] = useState(() => ({ name: '公司项目/', kind: 'company-project', deadline: '', notes: '' }));
        const [suggest, setSuggest] = useState({ status: 'idle', error: '' });
        const [rows, setRows] = useState([]);
        const [picked, setPicked] = useState({});
        const [busy, setBusy] = useState(false);
        const inFlight = React.useRef(false);

        useEffect(() => {
          const onKey = (event) => {
            if (event.key === 'Escape' && !event.isComposing) {
              event.stopPropagation();
              props.onClose();
            }
          };
          document.addEventListener('keydown', onKey);
          return () => document.removeEventListener('keydown', onKey);
        }, [props.onClose]);

        const patch = (next) => setForm((previous) => Object.assign({}, previous, next));
        const togglePick = (index) => setPicked((previous) => {
          const next = Object.assign({}, previous);
          const key = String(index);
          if (next[key] === true) delete next[key];
          else next[key] = true;
          return next;
        });
        const patchRow = (index, next) => setRows((previous) => previous.map((row, at) => (at === index ? Object.assign({}, row, next) : row)));
        const pickedRows = () => rows
          .map((row, index) => ({ row: row, index: index }))
          .filter((entry) => picked[String(entry.index)] === true && entry.row.title.trim() !== '');

        const isMissingRoute = (result) => result.status === 404
          || /404|not[- ]?found|unknown[- ]?route/i.test(String(result.error || ''));

        const loadSuggestions = () => {
          const name = form.name.trim();
          if (name === '') {
            props.onWarn(tr('proj.nameRequired'), '');
            return;
          }
          setSuggest({ status: 'loading', error: '' });
          // 项目截止一起传给后端，让它按「项目窗口 / 模板典型天数总和」缩放 typicalDays
          const deadlineIso = form.deadline === '' ? '' : isoWithOffset(new Date(form.deadline));
          let url = '/projects/suggestions?kind=' + encodeURIComponent(form.kind) + '&name=' + encodeURIComponent(name);
          if (deadlineIso !== '') url += '&deadline=' + encodeURIComponent(deadlineIso);
          requestSoft(url)
            .then((result) => {
              const payload = result.payload !== null && typeof result.payload === 'object' ? result.payload : {};
              if (!result.ok) {
                setSuggest({ status: 'failed', error: result.error || ('HTTP ' + result.status) });
                return;
              }
              const items = Array.isArray(payload.items) ? payload.items.filter((item) => item !== null && item !== undefined) : [];
              const nextRows = items.map((item) => {
                const original = typeof item.typicalDays === 'number' ? item.typicalDays : null;
                // 后端可能给 scaledDays，也可能直接改 typicalDays：两者都兼容，优先 scaledDays
                const scaled = typeof item.scaledDays === 'number' ? item.scaledDays : original;
                return {
                  title: String(item.title === undefined ? '' : item.title),
                  priority: ['P0', 'P1', 'P2'].indexOf(item.priority) >= 0 ? item.priority : 'P1',
                  typicalDays: original,
                  days: scaled,
                  sourceRef: item.sourceRef === undefined || item.sourceRef === null ? '' : String(item.sourceRef),
                };
              });
              const nextPicked = {};
              nextRows.forEach((row, index) => { nextPicked[String(index)] = true; }); // 默认全勾
              setRows(nextRows);
              setPicked(nextPicked);
              setSuggest({ status: 'ready', error: '' });
            });
        };

        // bootstrap 未上线时的降级：先 POST /projects，再逐条 POST /task
        const fallbackCreate = (name, items, project) => {
          requestSoft('/projects', project).then((created) => {
            const createdPayload = created.payload !== null && typeof created.payload === 'object' ? created.payload : {};
            const createdProject = createdPayload.project !== null && typeof createdPayload.project === 'object'
              ? createdPayload.project : null;
            if (!created.ok) {
              inFlight.current = false;
              setBusy(false);
              props.onWarn(tr('proj.failed', { message: created.error || ('HTTP ' + created.status) }), '');
              return;
            }
            const projectId = createdProject !== null && createdProject.id !== undefined ? createdProject.id : null;
            const tasks = items.map((item) => {
              const task = { title: item.title, priority: item.priority, source: { type: 'chat', ref: tr('proj.sourceRef') } };
              if (projectId !== null) task.projects = [projectId];
              return task;
            });
            Promise.all(tasks.map((task) => requestSoft('/task', task))).then((results) => {
              inFlight.current = false;
              setBusy(false);
              props.onCreated({
                project: createdProject,
                name: name,
                tasks: results.filter((entry) => entry.ok).length,
                fallback: true,
              });
            });
          });
        };

        const create = () => {
          if (inFlight.current) return;
          const name = form.name.trim();
          const items = pickedRows().map((entry) => ({
            title: entry.row.title.trim(),
            priority: entry.row.priority,
            typicalDays: entry.row.typicalDays,
          }));
          if (name === '' || items.length === 0) return;
          inFlight.current = true;
          setBusy(true);
          const project = {
            name: name,
            kind: form.kind,
            deadline: form.deadline === '' ? null : isoWithOffset(new Date(form.deadline)),
          };
          if (form.notes.trim() !== '') project.notes = form.notes.trim();
          requestSoft('/projects/bootstrap', { project: project, items: items }).then((result) => {
            if (result.ok) {
              inFlight.current = false;
              setBusy(false);
              const payload = result.payload !== null && typeof result.payload === 'object' ? result.payload : {};
              props.onCreated({
                project: payload.project !== null && typeof payload.project === 'object' ? payload.project : null,
                name: name,
                tasks: Array.isArray(payload.tasks) ? payload.tasks.length : items.length,
                fallback: false,
              });
              return;
            }
            if (isMissingRoute(result)) {
              fallbackCreate(name, items, project);
              return;
            }
            inFlight.current = false;
            setBusy(false);
            props.onWarn(tr('proj.failed', { message: result.error || ('HTTP ' + result.status) }), '');
          });
        };

        const sourceBadge = (sourceRef) => {
          const text = String(sourceRef || '');
          if (/历史|history/i.test(text)) return { key: 'proj.history', tone: 'gray' };
          return { key: 'proj.tpl', tone: 'blue' };
        };
        const canCreate = form.name.trim() !== '' && pickedRows().length > 0 && !busy;

        const suggestBody = [];
        if (suggest.status === 'loading') {
          suggestBody.push(h('div', { key: 'loading', className: 'th-hint' }, tr('proj.suggesting')));
        } else if (suggest.status === 'failed') {
          suggestBody.push(h('div', { key: 'failed', className: 'th-callout th-callout--warn' },
            tr('proj.suggestFailed', { message: suggest.error })));
        } else if (suggest.status === 'ready') {
          if (rows.length === 0) {
            suggestBody.push(h('div', { key: 'empty', className: 'th-hint' }, tr('proj.suggestEmpty')));
          } else {
            suggestBody.push(h('div', { key: 'list', className: 'th-sug-list' }, rows.map((row, index) => h('div', {
              key: 'sug-' + index,
              className: 'th-sug-item',
              'data-on': picked[String(index)] === true ? 'true' : 'false',
            },
              h('input', {
                type: 'checkbox',
                checked: picked[String(index)] === true,
                onChange: () => togglePick(index),
              }),
              h('input', {
                className: 'th-input th-sug-title',
                value: row.title,
                onChange: (event) => patchRow(index, { title: event.target.value }),
              }),
              h('select', {
                className: 'th-select th-sug-prio',
                value: row.priority,
                onChange: (event) => patchRow(index, { priority: event.target.value }),
                'aria-label': tr('newTask.priorityLabel'),
              }, ['P0', 'P1', 'P2'].map((priority) => h('option', { key: priority, value: priority }, priority))),
              h('span', { className: 'th-badge th-badge--' + sourceBadge(row.sourceRef).tone }, tr(sourceBadge(row.sourceRef).key)),
              row.days === null || row.days === undefined ? null
                : h('span', { className: 'th-hint' }, tr('proj.daysApprox', { n: row.days }))))));
          }
        }

        return h('div', { className: 'th-scrim', onMouseDown: (event) => { if (event.target === event.currentTarget) props.onClose(); } },
          h('aside', { className: 'th-drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': tr('proj.title') },
            h('div', { className: 'th-drawer-head' },
              h('div', { className: 'th-drawer-main' },
                h('h3', { className: 'th-drawer-title' }, tr('proj.title')),
                h('div', { className: 'th-hint' }, tr('proj.intro'))),
              h('button', { type: 'button', className: 'th-iconbtn', 'aria-label': tr('action.close'), onClick: props.onClose }, '×')),

            h('div', { className: 'th-drawer-body' },
              h('div', { className: 'th-field' },
                h('label', { className: 'th-label' }, tr('proj.nameLabel')),
                h('input', {
                  className: 'th-input',
                  autoFocus: true,
                  value: form.name,
                  placeholder: tr('proj.namePlaceholder'),
                  onChange: (event) => patch({ name: event.target.value }),
                })),
              h('div', { className: 'th-field' },
                h('label', { className: 'th-label' }, tr('proj.kindLabel')),
                h('select', {
                  className: 'th-select',
                  value: form.kind,
                  onChange: (event) => patch({ kind: event.target.value }),
                }, PROJECT_KINDS.map((kind) => h('option', { key: kind, value: kind }, tr('proj.kind.' + kind))))),
              h('div', { className: 'th-field' },
                h('label', { className: 'th-label' }, tr('proj.deadlineLabel')),
                h('input', {
                  className: 'th-input',
                  type: 'datetime-local',
                  value: form.deadline,
                  onChange: (event) => patch({ deadline: event.target.value }),
                })),
              h('div', { className: 'th-field' },
                h('label', { className: 'th-label' }, tr('proj.notesLabel')),
                h('textarea', {
                  className: 'th-textarea',
                  value: form.notes,
                  onChange: (event) => patch({ notes: event.target.value }),
                })),
              h('div', { className: 'th-field' },
                h('div', { className: 'th-btn-row' },
                  h('button', {
                    type: 'button',
                    className: 'th-btn',
                    disabled: suggest.status === 'loading' || busy,
                    onClick: loadSuggestions,
                  }, suggest.status === 'loading' ? tr('proj.suggesting') : tr('proj.suggest')),
                  h('span', { className: 'th-hint' }, tr('proj.suggestHint')))),
              suggestBody),

            h('div', { className: 'th-drawer-foot' },
              h('button', {
                type: 'button',
                className: 'th-btn th-btn--primary',
                disabled: !canCreate,
                onClick: create,
              }, busy ? tr('proj.creating') : tr('proj.create', { n: pickedRows().length })),
              h('button', { type: 'button', className: 'th-btn th-btn--ghost', disabled: busy, onClick: props.onClose }, tr('action.cancel')))));
      }

      // ---------------- 疑似重复（GET /duplicates 只给 id，这里按 id 从本地 /state 补全） ----------------
      function DuplicatesDrawer(props) {
        const [busyKey, setBusyKey] = useState('');
        const [error, setError] = useState('');
        const [onlySameKey, setOnlySameKey] = useState(false);
        // 正文展开状态：key = <pairIndex>-<a|b>
        const [expanded, setExpanded] = useState({});

        useEffect(() => {
          const onKey = (event) => {
            if (event.key === 'Escape' && !event.isComposing) {
              event.stopPropagation();
              props.onClose();
            }
          };
          document.addEventListener('keydown', onKey);
          return () => document.removeEventListener('keydown', onKey);
        }, [props.onClose]);

        // /duplicates 只保证 id；用本地 state 的完整任务覆盖，缺失字段才回落到 pair 里带的
        const resolve = (side) => {
          if (side === null || side === undefined) return null;
          const id = typeof side.id === 'string' ? side.id : '';
          const full = id !== '' && props.taskById !== undefined && props.taskById !== null ? props.taskById.get(id) : undefined;
          return full === undefined || full === null ? side : Object.assign({}, side, full);
        };
        const externalKeyOf = (task) => (task !== null && task !== undefined && typeof task.external_key === 'string'
          ? task.external_key : '');
        const sameKeyOf = (a, b) => externalKeyOf(a) !== '' && externalKeyOf(a) === externalKeyOf(b);

        // 标题差异：前缀/后缀相同的部分原样，中间差异用 <mark>
        const diffParts = (left, right) => {
          const a = String(left || '');
          const b = String(right || '');
          if (a === '' || b === '' || a === b) return null;
          const max = Math.min(a.length, b.length);
          let prefix = 0;
          while (prefix < max && a[prefix] === b[prefix]) prefix += 1;
          let suffix = 0;
          while (suffix < max - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
          return { prefix: prefix, suffix: suffix };
        };
        const titleNode = (text, other) => {
          const value = String(text || '');
          const parts = diffParts(value, other);
          if (parts === null) return h('div', { className: 'th-dup-title' }, value);
          const middle = value.slice(parts.prefix, value.length - parts.suffix);
          return h('div', { className: 'th-dup-title' },
            parts.prefix > 0 ? value.slice(0, parts.prefix) : null,
            middle === '' ? null : h('mark', { className: 'th-dup-mark' }, middle),
            parts.suffix > 0 ? value.slice(value.length - parts.suffix) : null);
        };

        const fieldRow = (label, value, title) => (value === null || value === undefined || value === '')
          ? null
          : h('div', { className: 'th-df' },
            h('span', { className: 'th-df-label' }, label),
            h('span', { className: 'th-df-value', title: title === undefined ? undefined : String(title) }, value));

        const notesNode = (task) => {
          const notes = Array.isArray(task.notes) ? task.notes : [];
          if (notes.length === 0) return null;
          const texts = notes.map((entry) => (entry !== null && typeof entry === 'object'
            ? String(entry.text === undefined ? '' : entry.text)
            : String(entry)));
          return h('div', { className: 'th-df th-df-block' },
            h('span', { className: 'th-df-label' }, tr('dup.f.notes') + ' · ' + tr('dup.notesCount', { n: notes.length })),
            h('span', { className: 'th-df-value' },
              texts.slice(0, 2).map((text, index) => h('span', { key: 'note-' + index }, '· ' + text))));
        };

        const detailNode = (task, key) => {
          const raw = typeof task.detail === 'string' ? task.detail : '';
          if (raw.trim() === '') return null;
          const lines = raw.split(/\r?\n/);
          const isOpen = expanded[key] === true;
          const shown = isOpen ? lines : lines.slice(0, 3);
          return h('div', { className: 'th-df th-df-block' },
            h('span', { className: 'th-df-label' }, tr('dup.f.detail')),
            h('span', { className: 'th-df-value' },
              shown.map((line, index) => h('span', { key: 'line-' + index }, line === '' ? ' ' : line)),
              lines.length > 3 ? h('button', {
                type: 'button',
                className: 'th-btn th-btn--sm th-btn--ghost',
                onClick: () => setExpanded((previous) => {
                  const next = Object.assign({}, previous);
                  if (next[key] === true) delete next[key];
                  else next[key] = true;
                  return next;
                }),
              }, isOpen ? tr('dup.collapse') : tr('dup.expand') + '（' + tr('dup.moreLines', { n: lines.length - 3 }) + '）') : null));
        };

        const sideNode = (task, other, label, expandKey) => {
          if (task === null || task === undefined) return h('div', { className: 'th-dup-side' }, tr('value.none'));
          const source = sourceLabel(task);
          const reference = sourceRef(task);
          const statusMeta = STATUS_META[task.status] || STATUS_META.todo;
          const assignee = typeof task.assignee === 'string' ? task.assignee.trim() : '';
          const projectIds = Array.isArray(task.projects) ? task.projects : [];
          const projectNames = projectIds.map((id) => {
            const project = props.projectsById !== undefined && props.projectsById !== null ? props.projectsById.get(id) : undefined;
            return project === undefined || project === null ? String(id) : String(project.name || id);
          });
          const acceptance = task.acceptance !== null && typeof task.acceptance === 'object' ? task.acceptance : {};
          const key = externalKeyOf(task);
          const same = sameKeyOf(task, other);
          return h('div', { className: 'th-dup-side' + (same ? ' th-dup-side--same' : '') },
            h('div', { className: 'th-dup-side-head' },
              h('span', { className: 'th-badge th-badge--gray' }, label),
              h('span', { className: 'th-id' }, String(task.id || '')),
              same ? h('span', { className: 'th-dup-same' }, tr('dup.sameKey')) : null),
            titleNode(task.title, other !== null && other !== undefined ? other.title : ''),
            h('div', { className: 'th-dup-fields' },
              fieldRow(tr('dup.f.status'), h('span', { className: 'th-badge th-badge--gray' }, tr(statusMeta.key))),
              fieldRow(tr('dup.f.prio'), h('span', { className: 'th-prio', 'data-prio': task.priority || 'P1' }, task.priority || 'P1')),
              h('div', { className: 'th-df' },
                h('span', { className: 'th-df-label' }, tr('dup.f.source')),
                h('span', { className: 'th-df-value' },
                  h('span', {
                    className: 'th-src-chip',
                    'data-src': source.key,
                    style: { '--th-src': source.color },
                  }, source.label),
                  reference === '' ? null : h('span', { className: 'th-dup-ref', title: reference }, reference))),
              fieldRow(tr('dup.f.projects'), projectNames.length === 0 ? null : projectNames.join('、')),
              fieldRow(tr('dup.f.due'), task.due ? fmtDateTime(task.due) : null),
              fieldRow(tr('dup.f.created'), task.created_at ? fmtDateTime(task.created_at) : null),
              fieldRow(tr('dup.f.done'), task.done_at ? fmtDateTime(task.done_at) : null),
              fieldRow(tr('dup.f.assignee'), assignee === '' ? null
                : (isSelfAssignee(assignee) ? tr('owner.self', { name: SELF_MARK }) : assignee)),
              fieldRow(tr('dup.f.key'), key === '' ? null : h('span', { className: 'th-mono' }, key)),
              fieldRow(tr('dup.f.criteria'), acceptance.criteria ? String(acceptance.criteria) : null),
              fieldRow(tr('dup.f.evidence'), acceptance.evidence ? String(acceptance.evidence) : null)),
            notesNode(task),
            detailNode(task, expandKey));
        };

        // reason 只有两种新值；未知 key 原样显示（不报错）。score 只在「跨文件相似」时有意义。
        const reasonLabel = (reason) => {
          const key = String(reason || '');
          if (key === 'cross-file-same-title') return tr('dup.reason.sameTitle');
          if (key === 'cross-file-similar') return tr('dup.reason.similar');
          return key;
        };
        const reasonNode = (pair) => {
          const key = String((pair && pair.reason) || '');
          const label = reasonLabel(key);
          if (key !== 'cross-file-similar') return label;
          const score = pair.score === undefined || pair.score === null ? '—' : String(pair.score);
          return tr('dup.reason', { reason: label, score: score });
        };

        // docs 形如 file:...\x.xlsx / url:https://... / task:t12；短化只影响显示，title 保留全文
        const docText = (doc) => {
          const raw = String(doc === undefined || doc === null ? '' : doc);
          if (raw === '') return '';
          if (raw.indexOf('task:') === 0) return tr('dup.doc.manual');
          if (raw.indexOf('file:') === 0) return raw.slice(5);
          if (raw.indexOf('url:') === 0) return raw.slice(4);
          return raw;
        };
        const shortDoc = (doc) => {
          const text = docText(doc);
          if (text.length <= 64) return text;
          return text.slice(0, 42) + '…' + text.slice(text.length - 18);
        };
        const docsNode = (pair) => {
          const docs = pair !== null && pair !== undefined && pair.docs !== null && typeof pair.docs === 'object' ? pair.docs : {};
          const left = docs.a === undefined || docs.a === null ? '' : String(docs.a);
          const right = docs.b === undefined || docs.b === null ? '' : String(docs.b);
          if (left === '' && right === '') return null;
          return h('div', { className: 'th-dup-docs' },
            h('span', { key: 'label' }, tr('dup.docs') + '：'),
            left === '' ? null : h('span', { key: 'a', className: 'th-dup-doc', title: docText(left) }, shortDoc(left)),
            h('span', { key: 'vs' }, '↔'),
            right === '' ? null : h('span', { key: 'b', className: 'th-dup-doc', title: docText(right) }, shortDoc(right)));
        };

        const entries = (Array.isArray(props.pairs) ? props.pairs : [])          .map((pair, index) => ({ pair: pair, index: index, a: resolve(pair.a), b: resolve(pair.b) }))
          .filter((entry) => !onlySameKey || sameKeyOf(entry.a, entry.b));

        const keep = (entry, kept) => {
          const loser = kept === 'a' ? entry.b : entry.a;
          const winner = kept === 'a' ? entry.a : entry.b;
          if (loser === null || loser === undefined || typeof loser.id !== 'string' || busyKey !== '') return;
          const key = String((entry.a && entry.a.id) || '') + '|' + String((entry.b && entry.b.id) || '');
          setBusyKey(key);
          setError('');
          requestJson('/task/update', {
            id: loser.id,
            patch: {
              status: 'done',
              acceptance: { criteria: '重复任务', evidence: 'duplicate of ' + String(winner && winner.id ? winner.id : '') },
            },
          }).then(() => {
            setBusyKey('');
            props.onResolved(entry.pair, loser, winner);
          }).catch((err) => {
            setBusyKey('');
            setError(messageOf(err));
          });
        };

        return h('div', { className: 'th-scrim', onMouseDown: (event) => { if (event.target === event.currentTarget) props.onClose(); } },
          h('aside', { className: 'th-drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': tr('dup.title') },
            h('div', { className: 'th-drawer-head' },
              h('div', { className: 'th-drawer-main' },
                h('h3', { className: 'th-drawer-title' }, tr('dup.title') + ' · ' + entries.length),
                h('div', { className: 'th-hint' }, tr('dup.intro'))),
              h('button', { type: 'button', className: 'th-iconbtn', 'aria-label': tr('action.close'), onClick: props.onClose }, '×')),
            h('div', { className: 'th-drawer-body' },
              h('div', { className: 'th-merge-row' },
                h('label', { className: 'th-check', 'data-on': onlySameKey ? 'true' : 'false' },
                  h('input', {
                    type: 'checkbox',
                    checked: onlySameKey === true,
                    onChange: () => setOnlySameKey((value) => !value),
                  }),
                  tr('dup.onlySameKey'))),
              error === '' ? null : h('div', { className: 'th-error', style: { marginTop: 0, marginBottom: 10 } },
                h('span', { className: 'th-error-text' }, error)),
              entries.length === 0
                ? h('div', { className: 'th-hint' }, onlySameKey ? tr('dup.noSameKey') : tr('dup.empty'))
                : null,
              entries.map((entry) => {
                const pairKey = String((entry.a && entry.a.id) || '') + '|' + String((entry.b && entry.b.id) || '') + '#' + entry.index;
                return h('div', { key: 'pair-' + entry.index, className: 'th-dup-pair' },
                  h('div', { className: 'th-dup-reason' }, reasonNode(entry.pair)),
                  docsNode(entry.pair),
                  h('div', { className: 'th-dup-grid' },
                    sideNode(entry.a, entry.b, tr('dup.sideA'), entry.index + '-a'),
                    h('span', { className: 'th-dup-vs' }, 'vs'),
                    sideNode(entry.b, entry.a, tr('dup.sideB'), entry.index + '-b')),
                  h('div', { className: 'th-dup-actions' },
                    h('button', {
                      type: 'button',
                      className: 'th-btn th-btn--sm',
                      onClick: () => props.onOpenTask(String((entry.a && entry.a.id) || '')),
                    }, tr('dup.openA')),
                    h('button', {
                      type: 'button',
                      className: 'th-btn th-btn--sm',
                      onClick: () => props.onOpenTask(String((entry.b && entry.b.id) || '')),
                    }, tr('dup.openB')),
                    h('button', {
                      type: 'button',
                      className: 'th-btn th-btn--sm th-btn--primary',
                      disabled: busyKey !== '',
                      onClick: () => keep(entry, 'a'),
                    }, tr('dup.keepA')),
                    h('button', {
                      type: 'button',
                      className: 'th-btn th-btn--sm th-btn--primary',
                      disabled: busyKey !== '',
                      onClick: () => keep(entry, 'b'),
                    }, tr('dup.keepB'))));
              })),
            h('div', { className: 'th-drawer-foot' },
              h('button', { type: 'button', className: 'th-btn th-btn--ghost', onClick: props.onClose }, tr('action.close')))));
      }

      // ---------------- 周报（GET /report/weekly） ----------------
      function ReportView(props) {
        const [report, setReport] = useState({ status: 'loading', weeks: [], totals: null, error: '' });
        const [round, setRound] = useState(0);

        useEffect(() => {
          let live = true;
          setReport({ status: 'loading', weeks: [], totals: null, error: '' });
          requestSoft('/report/weekly?weeks=4').then((result) => {
            if (!live) return;
            const payload = result.payload !== null && typeof result.payload === 'object' ? result.payload : {};
            if (!result.ok) {
              setReport({ status: 'failed', weeks: [], totals: null, error: result.error || ('HTTP ' + result.status) });
              return;
            }
            setReport({
              status: 'ready',
              weeks: Array.isArray(payload.weeks) ? payload.weeks.filter((week) => week !== null && week !== undefined) : [],
              totals: payload.totals !== null && typeof payload.totals === 'object' ? payload.totals : null,
              error: '',
            });
          });
          return () => { live = false; };
        }, [round]);

        const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
        const weekRange = (week) => {
          const start = parseDate(week && week.start);
          const end = parseDate(week && week.end);
          const fmt = (date) => (date.getMonth() + 1) + '/' + date.getDate();
          if (start === null) return String((week && week.start) || '');
          return fmt(start) + '–' + (end === null ? '' : fmt(end));
        };

        // Host 返回顺序不保证：一律按 start 倒序，让「本周」永远是第 0 行
        const weeks = report.weeks.slice().sort((a, b) => String((b && b.start) || '').localeCompare(String((a && a.start) || '')));
        const totals = report.totals !== null && report.totals !== undefined ? report.totals : {};
        const current = weeks.length > 0 ? weeks[0] : {};
        const kpis = {
          done: num(current.done !== undefined ? current.done : totals.done),
          created: num(current.created !== undefined ? current.created : totals.created),
          open: num(current.open !== undefined ? current.open : totals.open),
          overdue: num(current.overdue !== undefined ? current.overdue : totals.overdue),
        };

        // 按项目分布：优先本周 byProject，缺失则把四周的按项目数据累加
        const bars = (() => {
          const source = Array.isArray(current.byProject) && current.byProject.length > 0
            ? current.byProject
            : weeks.reduce((all, week) => all.concat(Array.isArray(week.byProject) ? week.byProject : []), []);
          const byName = new Map();
          for (const entry of source) {
            if (entry === null || typeof entry !== 'object') continue;
            const name = String(entry.name || entry.project || entry.projectId || entry.id || '?');
            const value = num(entry.open !== undefined ? entry.open : (entry.count !== undefined ? entry.count : (entry.done !== undefined ? entry.done : entry.total)));
            byName.set(name, (byName.get(name) || 0) + value);
          }
          const list = [...byName.entries()].map(([name, value]) => ({ name: name, value: value }))
            .sort((a, b) => b.value - a.value).slice(0, 10);
          const max = list.reduce((best, bar) => Math.max(best, bar.value), 0);
          return list.map((bar) => Object.assign({}, bar, { ratio: max === 0 ? 0 : bar.value / max }));
        })();

        const buildMarkdown = () => {
          const lines = [];
          lines.push('# ' + tr('report.mdTitle'));
          lines.push('');
          lines.push('- ' + tr('report.kpi.done') + '：' + kpis.done);
          lines.push('- ' + tr('report.kpi.created') + '：' + kpis.created);
          lines.push('- ' + tr('report.kpi.open') + '：' + kpis.open);
          lines.push('- ' + tr('report.kpi.overdue') + '：' + kpis.overdue);
          lines.push('');
          lines.push('| ' + [tr('report.col.week'), tr('report.col.done'), tr('report.col.created'), tr('report.col.overdue'), tr('report.col.open')].join(' | ') + ' |');
          lines.push('| --- | --- | --- | --- | --- |');
          weeks.forEach((week, index) => {
            lines.push('| ' + [
              weekRange(week) + (index === 0 ? tr('report.thisWeek') : ''),
              num(week.done), num(week.created), num(week.overdue), num(week.open),
            ].join(' | ') + ' |');
          });
          if (bars.length > 0) {
            lines.push('');
            lines.push('## ' + tr('report.byProject'));
            for (const bar of bars) lines.push('- ' + bar.name + '：' + bar.value);
          }
          return lines.join('\n');
        };

        const exportMd = () => {
          const md = buildMarkdown();
          const clipboard = typeof navigator !== 'undefined' && navigator !== null
            && navigator.clipboard !== undefined && navigator.clipboard !== null
            && typeof navigator.clipboard.writeText === 'function' ? navigator.clipboard : null;
          const fallback = () => {
            if (typeof window !== 'undefined' && window !== null && typeof window.prompt === 'function') {
              window.prompt(tr('report.export'), md);
            }
            props.onToast(tr('report.copyFailed'), '', 'warn');
          };
          if (clipboard === null) {
            fallback();
            return;
          }
          Promise.resolve(clipboard.writeText(md)).then(() => {
            props.onToast(tr('report.copied'), '', 'ok');
          }).catch(() => { fallback(); });
        };

        if (report.status === 'loading') {
          return h('div', { className: 'th-report' }, h('div', { className: 'th-hint' }, tr('report.loading')));
        }
        if (report.status === 'failed') {
          return h('div', { className: 'th-report' },
            h('div', { className: 'th-callout th-callout--warn' },
              tr('report.failed', { message: report.error }),
              h('div', { className: 'th-btn-row', style: { marginTop: 6 } },
                h('button', { type: 'button', className: 'th-btn th-btn--sm', onClick: () => setRound((value) => value + 1) }, tr('report.retry')))));
        }

        const kpi = (tone, label, value) => h('div', { className: 'th-kpi', 'data-tone': tone },
          h('span', { className: 'th-kpi-value' }, String(value)),
          h('span', { className: 'th-kpi-label' }, label));

        return h('div', { className: 'th-report' },
          h('div', { className: 'th-btn-row' },
            h('span', { className: 'th-hint' }, tr('hint.report')),
            h('button', { type: 'button', className: 'th-btn th-btn--sm', style: { marginLeft: 'auto' }, onClick: exportMd }, tr('report.export'))),
          h('div', { className: 'th-kpis' },
            kpi('done', tr('report.kpi.done'), kpis.done),
            kpi('created', tr('report.kpi.created'), kpis.created),
            kpi('open', tr('report.kpi.open'), kpis.open),
            kpi('overdue', tr('report.kpi.overdue'), kpis.overdue)),
          weeks.length === 0
            ? h('div', { className: 'th-hint' }, tr('report.empty'))
            : h('div', null,
              h('div', { className: 'th-section-title' }, tr('report.table')),
              h('table', { className: 'th-rep-table' },
                h('thead', null, h('tr', null,
                  h('th', null, tr('report.col.week')),
                  h('th', null, tr('report.col.done')),
                  h('th', null, tr('report.col.created')),
                  h('th', null, tr('report.col.overdue')),
                  h('th', null, tr('report.col.open')))),
                h('tbody', null, weeks.map((week, index) => h('tr', {
                  key: 'week-' + index,
                  'data-current': index === 0 ? 'true' : undefined,
                },
                  h('td', null, weekRange(week) + (index === 0 ? tr('report.thisWeek') : '')),
                  h('td', null, String(num(week.done))),
                  h('td', null, String(num(week.created))),
                  h('td', null, String(num(week.overdue))),
                  h('td', null, String(num(week.open)))))))),
          bars.length === 0 ? null : h('div', null,
            h('div', { className: 'th-section-title' }, tr('report.byProject')),
            h('div', { className: 'th-rep-bars' }, bars.map((bar) => h('div', { key: 'bar-' + bar.name, className: 'th-rep-bar' },
              h('span', { className: 'th-rep-bar-name', title: bar.name }, bar.name),
              h('span', { className: 'th-rep-bar-track' },
                h('span', { className: 'th-rep-bar-fill', style: { width: Math.round(bar.ratio * 100) + '%' } })),
              h('span', { className: 'th-rep-bar-value' }, String(bar.value)))))));
      }

      // ---------------- 经验模板（检查 → 编辑 → 入库） ----------------
      function TemplatesDrawer(props) {
        const [load, setLoad] = useState({ status: 'loading', items: [], error: '' });
        const [scan, setScan] = useState({ status: 'idle', candidates: [], error: '', breakdown: null });
        // 编辑态：一次只编一条模板；candidates 存在 scan 里（可勾选/改/删）
        const [editing, setEditing] = useState(null);
        const [saveBusy, setSaveBusy] = useState(false);
        const [saveError, setSaveError] = useState('');
        const [merge, setMerge] = useState(true);
        const [applyBusy, setApplyBusy] = useState(false);
        const [applyError, setApplyError] = useState('');
        const saveRef = React.useRef(false);
        const applyRef = React.useRef(false);

        // 显式重载：保存/入库成功后直接调用，不依赖 effect 依赖变化
        const loadTemplates = () => {
          setLoad({ status: 'loading', items: [], error: '' });
          requestSoft('/templates').then((result) => {
            const payload = result.payload !== null && typeof result.payload === 'object' ? result.payload : {};
            if (!result.ok) {
              setLoad({ status: 'failed', items: [], error: result.error || ('HTTP ' + result.status) });
              return;
            }
            setLoad({
              status: 'ready',
              items: Array.isArray(payload.templates) ? payload.templates.filter((item) => item !== null && item !== undefined) : [],
              error: '',
            });
          });
        };

        useEffect(() => {
          const onKey = (event) => {
            if (event.key === 'Escape' && !event.isComposing) {
              event.stopPropagation();
              props.onClose();
            }
          };
          document.addEventListener('keydown', onKey);
          return () => document.removeEventListener('keydown', onKey);
        }, [props.onClose]);

        useEffect(() => {
          loadTemplates();
        }, []);

        const priorityOf = (value) => (['P0', 'P1', 'P2'].indexOf(value) >= 0 ? value : 'P1');
        const toCandidate = (raw, index) => {
          const items = Array.isArray(raw.items) ? raw.items : [];
          return {
            key: String(raw.name || raw.id || 'c') + '#' + index,
            checked: true,
            name: String(raw.name || raw.title || ''),
            kind: String(raw.kind || 'company-misc'),
            sourceRef: raw.sourceRef === undefined || raw.sourceRef === null ? '' : String(raw.sourceRef),
            evidence: raw.evidence === undefined || raw.evidence === null ? '' : String(raw.evidence),
            items: items.map((item) => ({
              title: String(item && item.title ? item.title : ''),
              defaultPriority: priorityOf(item && item.defaultPriority),
              estimatedDays: item && typeof item.estimatedDays === 'number' ? item.estimatedDays : null,
            })),
          };
        };

        const doScan = () => {
          if (scan.status === 'loading') return;
          setScan({ status: 'loading', candidates: [], error: '', breakdown: null });
          setApplyError('');
          requestSoft('/templates/scan').then((result) => {
            const payload = result.payload !== null && typeof result.payload === 'object' ? result.payload : {};
            if (!result.ok) {
              setScan({ status: 'failed', candidates: [], error: result.error || ('HTTP ' + result.status), breakdown: null });
              return;
            }
            const raw = Array.isArray(payload.candidates) ? payload.candidates.filter((item) => item !== null && item !== undefined) : [];
            setScan({
              status: 'ready',
              candidates: raw.map(toCandidate),
              error: '',
              breakdown: payload.sourceBreakdown !== null && typeof payload.sourceBreakdown === 'object' ? payload.sourceBreakdown : null,
            });
            props.onToast(tr('tpl.scanned', { n: raw.length }), raw.length === 0 ? tr('tpl.scanEmpty') : '', 'ok');
          });
        };

        const patchScan = (next) => setScan((previous) => Object.assign({}, previous, next));
        const patchCandidate = (key, next) => setScan((previous) => Object.assign({}, previous, {
          candidates: previous.candidates.map((candidate) => (candidate.key === key ? Object.assign({}, candidate, next) : candidate)),
        }));
        const patchCandidateItem = (key, index, next) => setScan((previous) => Object.assign({}, previous, {
          candidates: previous.candidates.map((candidate) => (candidate.key !== key ? candidate : Object.assign({}, candidate, {
            items: candidate.items.map((item, at) => (at === index ? Object.assign({}, item, next) : item)),
          }))),
        }));

        // ---- 模板编辑 ----
        const startEdit = (template) => {
          setSaveError('');
          setEditing({
            id: template.id,
            name: String(template.name || ''),
            items: (Array.isArray(template.items) ? template.items : []).map((item) => ({
              title: String(item && item.title ? item.title : ''),
              defaultPriority: priorityOf(item && item.defaultPriority),
              typicalDays: item && typeof item.typicalDays === 'number' ? item.typicalDays : null,
            })),
          });
        };
        const patchEditing = (next) => setEditing((previous) => Object.assign({}, previous, next));
        const patchEditingItem = (index, next) => setEditing((previous) => Object.assign({}, previous, {
          items: previous.items.map((item, at) => (at === index ? Object.assign({}, item, next) : item)),
        }));

        const saveTemplate = () => {
          if (saveRef.current || editing === null) return;
          const name = editing.name.trim();
          if (name === '') {
            setSaveError(tr('proj.nameEmpty'));
            return;
          }
          const items = editing.items
            .filter((item) => item.title.trim() !== '')
            .map((item) => ({ title: item.title.trim(), defaultPriority: item.defaultPriority, typicalDays: item.typicalDays }));
          // Host 是整体替换：未编辑的模板必须原样一起回传，别丢
          const templates = load.items.map((template) => (template.id === editing.id
            ? Object.assign({}, template, { name: name, items: items })
            : template));
          saveRef.current = true;
          setSaveBusy(true);
          setSaveError('');
          requestSoft('/templates', { templates: templates }).then((result) => {
            saveRef.current = false;
            setSaveBusy(false);
            if (!result.ok) {
              setSaveError(tr('tpl.saveFailed', { message: result.error || ('HTTP ' + result.status) }));
              return;
            }
            setEditing(null);
            props.onToast(tr('tpl.saved'), name, 'ok');
            loadTemplates();
          });
        };

        // ---- 入库 ----
        const pickedCandidates = scan.status === 'ready'
          ? scan.candidates.filter((candidate) => candidate.checked === true && candidate.name.trim() !== '')
          : [];

        const applyCandidates = () => {
          if (applyRef.current) return;
          const picked = pickedCandidates;
          if (picked.length === 0) return;
          applyRef.current = true;
          setApplyBusy(true);
          setApplyError('');
          const payload = {
            candidates: picked.map((candidate) => ({
              name: candidate.name.trim(),
              kind: candidate.kind,
              sourceRef: candidate.sourceRef,
              items: candidate.items
                .filter((item) => item.title.trim() !== '')
                .map((item) => ({
                  title: item.title.trim(),
                  defaultPriority: item.defaultPriority,
                  estimatedDays: item.estimatedDays,
                })),
            })),
            merge: merge === true ? 'merge' : 'new',
          };
          requestSoft('/templates/apply', payload).then((result) => {
            applyRef.current = false;
            setApplyBusy(false);
            if (!result.ok) {
              setApplyError(tr('tpl.applyFailed', { message: result.error || ('HTTP ' + result.status) }));
              return;
            }
            const payloadOut = result.payload !== null && typeof result.payload === 'object' ? result.payload : {};
            const applied = Number.isFinite(Number(payloadOut.applied)) ? Number(payloadOut.applied) : payload.candidates.length;
            props.onToast(tr('tpl.applied', { n: applied }), '', 'ok');
            setScan({ status: 'idle', candidates: [], error: '', breakdown: null });
            loadTemplates();
          });
        };

        const summaryText = (() => {
          const breakdown = scan.breakdown;
          if (breakdown === null || typeof breakdown !== 'object') return '';
          const n = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
          return tr('tpl.scanSummary', {
            skills: n(breakdown.skill),
            methodology: n(breakdown.methodology),
            history: n(breakdown.history),
            lesson: n(breakdown.lesson),
          });
        })();

        const prioritySelect = (value, onChange, label) => h('select', {
          className: 'th-select',
          value: value,
          'aria-label': label,
          onChange: (event) => onChange(event.target.value),
        }, ['P0', 'P1', 'P2'].map((priority) => h('option', { key: priority, value: priority }, priority)));

        const body = [];
        if (load.status === 'loading') {
          body.push(h('div', { key: 'loading', className: 'th-hint' }, tr('report.loading')));
        } else if (load.status === 'failed') {
          body.push(h('div', { key: 'failed', className: 'th-callout th-callout--warn' },
            tr('tpl.failed', { message: load.error }),
            h('div', { className: 'th-btn-row', style: { marginTop: 6 } },
              h('button', { type: 'button', className: 'th-btn th-btn--sm', onClick: loadTemplates }, tr('report.retry')))));
        } else if (load.items.length === 0) {
          body.push(h('div', { key: 'empty', className: 'th-hint' }, tr('tpl.empty')));
        } else {
          body.push(h('div', { key: 'count', className: 'th-hint', style: { marginBottom: 8 } },
            tr('tpl.count', { n: load.items.length })));
          for (const template of load.items) {
            const source = String(template.source || 'plugin');
            const sourceKey = source === 'methodology' || source === 'chat' ? source : 'plugin';
            const items = Array.isArray(template.items) ? template.items : [];
            const isEditing = editing !== null && editing.id === template.id;
            body.push(h('div', { key: 'tpl-' + String(template.id || template.name), className: 'th-tpl-item' },
              h('div', { className: 'th-tpl-head' },
                h('span', { className: 'th-tpl-name' }, String(template.name || template.id || '')),
                h('span', { className: 'th-badge th-badge--gray' }, tr('proj.kind.' + String(template.kind || 'company-misc'))),
                h('span', { className: 'th-badge th-badge--blue' }, tr('tpl.source.' + sourceKey)),
                h('button', {
                  type: 'button',
                  className: 'th-btn th-btn--sm th-btn--ghost',
                  style: { marginLeft: 'auto' },
                  onClick: () => (isEditing ? setEditing(null) : startEdit(template)),
                }, isEditing ? tr('action.cancel') : tr('tpl.edit'))),
              h('div', { className: 'th-tpl-meta' },
                h('span', null, tr('tpl.items', { n: items.length })),
                h('span', null, tr('tpl.usage', { n: Number(template.usageCount) || 0 })),
                items.length === 0 ? null : h('span', null,
                  items.slice(0, 4).map((item) => String(item && item.title ? item.title : '')).filter((title) => title !== '').join(' · '))),
              !isEditing ? null : h('div', { className: 'th-tpl-edit' },
                h('div', { className: 'th-tpl-row' },
                  h('input', {
                    className: 'th-input',
                    value: editing.name,
                    placeholder: tr('tpl.name'),
                    onChange: (event) => patchEditing({ name: event.target.value }),
                  })),
                h('div', { className: 'th-cand-items' }, editing.items.map((item, index) => h('div', { key: 'ei-' + index, className: 'th-tpl-row' },
                  h('input', {
                    className: 'th-input',
                    value: item.title,
                    placeholder: tr('tpl.itemPlaceholder'),
                    onChange: (event) => patchEditingItem(index, { title: event.target.value }),
                  }),
                  prioritySelect(item.defaultPriority, (value) => patchEditingItem(index, { defaultPriority: value }), tr('newTask.priorityLabel')),
                  h('input', {
                    className: 'th-input th-tpl-days',
                    type: 'number',
                    value: item.typicalDays === null ? '' : String(item.typicalDays),
                    placeholder: tr('tpl.days'),
                    onChange: (event) => patchEditingItem(index, {
                      typicalDays: event.target.value === '' ? null : Number(event.target.value),
                    }),
                  }),
                  h('button', {
                    type: 'button',
                    className: 'th-btn th-btn--sm th-btn--ghost',
                    title: tr('tpl.itemRemove'),
                    onClick: () => patchEditing({ items: editing.items.filter((entry, at) => at !== index) }),
                  }, '×')))),
                h('div', { className: 'th-btn-row' },
                  h('button', {
                    type: 'button',
                    className: 'th-btn th-btn--sm',
                    onClick: () => patchEditing({ items: editing.items.concat([{ title: '', defaultPriority: 'P1', typicalDays: null }]) }),
                  }, tr('tpl.itemAdd')),
                  h('button', {
                    type: 'button',
                    className: 'th-btn th-btn--sm th-btn--primary',
                    disabled: saveBusy,
                    onClick: saveTemplate,
                  }, saveBusy ? tr('tpl.scanning') : tr('action.save')),
                  h('button', { type: 'button', className: 'th-btn th-btn--sm th-btn--ghost', onClick: () => setEditing(null) }, tr('action.cancel'))),
                saveError === '' ? null : h('div', { className: 'th-row-menu-error' }, saveError))));
          }
        }

        // ---- 扫描候选 ----
        if (scan.status === 'failed') {
          body.push(h('div', { key: 'scan-failed', className: 'th-callout th-callout--warn', style: { marginTop: 8 } },
            tr('tpl.failed', { message: scan.error })));
        } else if (scan.status === 'ready') {
          body.push(h('div', { key: 'scan-head', className: 'th-btn-row', style: { marginTop: 10 } },
            h('span', { className: 'th-hint' }, tr('tpl.total', { n: scan.candidates.length })),
            summaryText === '' ? null : h('span', { className: 'th-scan-summary' }, summaryText)));
          if (scan.candidates.length === 0) {
            body.push(h('div', { key: 'no-cand', className: 'th-hint' }, tr('tpl.noCandidates')));
          } else {
            body.push(h('div', { key: 'cand-head', className: 'th-hint' }, tr('tpl.candidates', { n: scan.candidates.length })));
            body.push(h('div', { key: 'merge', className: 'th-merge-row' },
              h('label', { className: 'th-check', 'data-on': merge ? 'true' : 'false' },
                h('input', {
                  type: 'checkbox',
                  checked: merge === true,
                  onChange: () => setMerge((value) => !value),
                }),
                tr('tpl.mergeOn')),
              h('span', { className: 'th-hint' }, tr('tpl.mergeHint'))));
            for (const candidate of scan.candidates) {
              body.push(h('div', {
                key: 'cand-' + candidate.key,
                className: 'th-cand',
                'data-on': candidate.checked ? 'true' : 'false',
              },
                h('div', { className: 'th-cand-head' },
                  h('input', {
                    type: 'checkbox',
                    checked: candidate.checked === true,
                    onChange: () => patchCandidate(candidate.key, { checked: candidate.checked !== true }),
                  }),
                  h('input', {
                    className: 'th-input',
                    value: candidate.name,
                    placeholder: tr('tpl.name'),
                    onChange: (event) => patchCandidate(candidate.key, { name: event.target.value }),
                  }),
                  h('span', { className: 'th-badge th-badge--gray' }, tr('proj.kind.' + String(candidate.kind || 'company-misc'))),
                  h('button', {
                    type: 'button',
                    className: 'th-btn th-btn--sm th-btn--ghost',
                    title: tr('tpl.itemRemove'),
                    onClick: () => patchScan({ candidates: scan.candidates.filter((entry) => entry.key !== candidate.key) }),
                  }, '×')),
                h('div', { className: 'th-cand-items' }, candidate.items.map((item, index) => h('div', { key: 'ci-' + index, className: 'th-tpl-row' },
                  h('input', {
                    className: 'th-input',
                    value: item.title,
                    placeholder: tr('tpl.itemPlaceholder'),
                    onChange: (event) => patchCandidateItem(candidate.key, index, { title: event.target.value }),
                  }),
                  prioritySelect(item.defaultPriority, (value) => patchCandidateItem(candidate.key, index, { defaultPriority: value }), tr('newTask.priorityLabel')),
                  h('input', {
                    className: 'th-input th-tpl-days',
                    type: 'number',
                    value: item.estimatedDays === null ? '' : String(item.estimatedDays),
                    placeholder: tr('tpl.days'),
                    onChange: (event) => patchCandidateItem(candidate.key, index, {
                      estimatedDays: event.target.value === '' ? null : Number(event.target.value),
                    }),
                  }),
                  h('button', {
                    type: 'button',
                    className: 'th-btn th-btn--sm th-btn--ghost',
                    title: tr('tpl.itemRemove'),
                    onClick: () => patchCandidate(candidate.key, {
                      items: candidate.items.filter((entry, at) => at !== index),
                    }),
                  }, '×')))),
                h('div', { className: 'th-btn-row' },
                  h('button', {
                    type: 'button',
                    className: 'th-btn th-btn--sm',
                    onClick: () => patchCandidate(candidate.key, {
                      items: candidate.items.concat([{ title: '', defaultPriority: 'P1', estimatedDays: null }]),
                    }),
                  }, tr('tpl.itemAdd'))),
                candidate.sourceRef === '' ? null : h('div', { className: 'th-cand-evidence', title: candidate.sourceRef }, candidate.sourceRef),
                candidate.evidence === '' ? null : h('div', { className: 'th-cand-evidence' },
                  tr('tpl.evidence') + '：' + candidate.evidence)));
            }
          }
          if (applyError !== '') {
            body.push(h('div', { key: 'apply-error', className: 'th-error', style: { marginTop: 8 } },
              h('span', { className: 'th-error-text' }, applyError)));
          }
        }

        return h('div', { className: 'th-scrim', onMouseDown: (event) => { if (event.target === event.currentTarget) props.onClose(); } },
          h('aside', { className: 'th-drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': tr('tpl.title') },
            h('div', { className: 'th-drawer-head' },
              h('div', { className: 'th-drawer-main' },
                h('h3', { className: 'th-drawer-title' }, tr('tpl.title')),
                h('div', { className: 'th-hint' }, tr('tpl.intro'))),
              h('button', { type: 'button', className: 'th-iconbtn', 'aria-label': tr('action.close'), onClick: props.onClose }, '×')),
            h('div', { className: 'th-drawer-body' }, body),
            h('div', { className: 'th-drawer-foot' },
              h('button', {
                type: 'button',
                className: 'th-btn th-btn--primary',
                disabled: applyBusy || pickedCandidates.length === 0,
                onClick: applyCandidates,
              }, applyBusy ? tr('tpl.applying') : tr('tpl.apply', { n: pickedCandidates.length })),
              h('button', {
                type: 'button',
                className: 'th-btn',
                disabled: scan.status === 'loading',
                onClick: doScan,
              }, scan.status === 'loading' ? tr('tpl.scanning') : tr('tpl.scan')),
              h('button', { type: 'button', className: 'th-btn th-btn--ghost', onClick: props.onClose }, tr('action.close')))));
      }

      // ---------------- 搜索（含已完成，本地即时匹配） ----------------
      // 分词 AND 匹配 标题/详情/备注/附件名/标签/项目/负责人/状态，全量任务（done 含）。
      function SearchDrawer(props) {
        const [query, setQuery] = useState('');

        const localResults = useMemo(() => {
          const text = query.trim().toLowerCase();
          if (text === '') return [];
          const terms = text.split(/\s+/);
          const out = [];
          for (const task of props.tasks) {
            if (task === null || task === undefined) continue;
            const title = String(task.title ?? '');
            const detail = String(task.detail ?? '');
            const notes = Array.isArray(task.notes) ? task.notes.join(' ') : '';
            const atts = Array.isArray(task.attachments)
              ? task.attachments.map((att) => (att === null || att === undefined ? '' : String(att.name ?? ''))).join(' ')
              : '';
            const tags = Array.isArray(task.tags) ? task.tags.join(' ') : '';
            const proj = (Array.isArray(task.projects) ? task.projects : [])
              .map((id) => {
                const project = props.projectsById.get(id);
                return project === undefined ? String(id) : String(project.name);
              })
              .join(' ');
            const haystack = [task.id, title, detail, notes, atts, tags, proj,
              typeof task.assignee === 'string' ? task.assignee : '', task.status, task.priority ?? '']
              .join('\n').toLowerCase();
            if (!terms.every((term) => haystack.includes(term))) continue;
            // 简单相关度：标题命中权重最高
            let score = 0;
            for (const term of terms) {
              if (title.toLowerCase().includes(term)) score += 4;
              score += haystack.split(term).length - 1;
            }
            out.push({ task, score });
          }
          return out.sort((a, b) => b.score - a.score).slice(0, 60).map((entry) => entry.task);
        }, [query, props.tasks, props.projectsById]);

        const rowOf = (task, extra) => {
          const meta = STATUS_META[task.status] || STATUS_META.todo;
          const projectLabel = (Array.isArray(task.projects) ? task.projects : [])
            .map((id) => {
              const project = props.projectsById.get(id);
              return project === undefined ? null : String(project.name).split('/').pop();
            })
            .filter((name) => name !== null).join('/');
          return h('div', {
            key: task.id,
            className: 'th-search-row',
            role: 'button',
            tabIndex: 0,
            onClick: () => props.onOpenTask(task.id),
            onKeyDown: (event) => { if (event.key === 'Enter') props.onOpenTask(task.id); },
          },
            h('span', { className: 'th-search-id' }, task.id),
            h('span', {
              className: 'th-search-status',
              style: { color: meta.color },
            }, tr(meta.key)),
            h('span', { className: 'th-search-title' }, String(task.title ?? '')),
            projectLabel === '' ? null : h('span', { className: 'th-search-proj' }, projectLabel),
            typeof task.due === 'string' && task.due !== '' ? h('span', { className: 'th-search-due' }, task.due.slice(0, 10)) : null,
            extra === undefined ? null : extra);
        };

        return h('div', { className: 'th-drawer' },
          h('div', { className: 'th-drawer-head' },
            h('h2', { className: 'th-drawer-title' }, tr('search.title')),
            h('button', { type: 'button', className: 'th-iconbtn', 'aria-label': tr('action.close'), onClick: props.onClose }, '×')),
          h('div', { className: 'th-drawer-body' },
            h('div', { className: 'th-search-bar' },
              h('input', {
                className: 'th-input',
                type: 'search',
                value: query,
                placeholder: tr('search.placeholder'),
                'aria-label': tr('search.title'),
                onChange: (event) => setQuery(event.target.value),
              })),
            query.trim() === '' ? null : h('div', { className: 'th-search-section' },
              h('p', { className: 'th-hint' }, tr('search.results', { n: localResults.length })),
              localResults.length === 0 ? h('p', { className: 'th-hint' }, tr('search.noResults')) : h('div', { className: 'th-search-list' },
                localResults.map((task) => rowOf(task))))));
      }

      // 视图选择在面板卸载后仍记住（换到会话再回来不会跳回第一屏）。
      let lastView = 'status';

      function Page() {
        const snapshot = useHubState();
        const [view, setView] = useState(lastView);
        const [openId, setOpenId] = useState(null);
        const [newOpen, setNewOpen] = useState(false);
        const [searchOpen, setSearchOpen] = useState(false);
        const [importOpen, setImportOpen] = useState(false);
        const [projectOpen, setProjectOpen] = useState(false);
        const [busy, setBusy] = useState(false);
        const [draggingId, setDraggingId] = useState(null);
        // 子任务折叠：全局开关 + 单个父任务的就地展开
        const [expandAll, setExpandAll] = useState(false);
        const [expandedIds, setExpandedIds] = useState({});
        // done 卡默认折叠；这个全局开关一开，所有视图都展开已完成
        const [showDone, setShowDone] = useState(false);
        // 手动刷新（GET /state + GET /patrol）
        const [refreshing, setRefreshing] = useState(false);
        const refreshInFlight = React.useRef(false);
        // 疑似重复 / 经验模板 / 批量关闭二次确认
        const [dupPairs, setDupPairs] = useState([]);
        const [dupOpen, setDupOpen] = useState(false);
        const [templatesOpen, setTemplatesOpen] = useState(false);
        const [closeArmed, setCloseArmed] = useState(false);
        // 逾期批量改期
        const [overdueOpen, setOverdueOpen] = useState(false);
        const [overdueRule, setOverdueRule] = useState('day1');
        const [batchBusy, setBatchBusy] = useState(false);
        const [batchProgress, setBatchProgress] = useState(0);
        // 负责人筛选 + 项目行高亮
        const [ownerFilter, setOwnerFilter] = useState('all');
        const [sourceFilter, setSourceFilter] = useState('all');
        const [highlightProjectId, setHighlightProjectId] = useState(null);
        // 硬闸门：同一帧连点也不会发出第二次批量请求（闭包里的 state 可能是旧值）。
        const batchInFlight = React.useRef(false);

        const data = snapshot.data;
        const tasks = data !== null && data !== undefined && Array.isArray(data.tasks) ? data.tasks : [];
        const projects = data !== null && data !== undefined && Array.isArray(data.projects) ? data.projects : [];
        const projectsById = useMemo(() => {
          const map = new Map();
          for (const project of projects) {
            if (project !== null && project !== undefined && typeof project.id === 'string') map.set(project.id, project);
          }
          return map;
        }, [projects]);
        const taskById = useMemo(() => {
          const map = new Map();
          for (const task of tasks) {
            if (task !== null && task !== undefined && typeof task.id === 'string') map.set(task.id, task);
          }
          return map;
        }, [tasks]);

        useEffect(() => {
          const release = hub.attachPage();
          void hub.refresh();
          void hub.poll();
          // 疑似重复：接口缺失或失败就把按钮藏起来，不打扰用户
          requestSoft('/duplicates').then((result) => {
            const payload = result.payload !== null && typeof result.payload === 'object' ? result.payload : {};
            if (!result.ok) {
              setDupPairs([]);
              return;
            }
            setDupPairs(Array.isArray(payload.pairs) ? payload.pairs.filter((pair) => pair !== null && pair !== undefined) : []);
          });
          return release;
        }, []);

        // 全局热键信号：QuickAddHotkey 常驻助手（Ctrl+Alt+N）唤醒 DSH 窗口后发送 F13，
        // 模块级监听（apply 里注册）负责 selectPanel + 派发本事件，这里只负责弹出新任务抽屉。
        useEffect(() => {
          const onQuickAdd = () => { setNewOpen(true); };
          window.addEventListener('task-hub:quick-add', onQuickAdd);
          return () => window.removeEventListener('task-hub:quick-add', onQuickAdd);
        }, []);

        const visibleTasks = useMemo(() => {
          if (ownerFilter === 'all' && sourceFilter === 'all') return tasks;
          return tasks.filter((task) => {
            if (task === null || task === undefined) return false;
            // 来源筛选与负责人筛选取交集
            if (sourceFilter !== 'all' && sourceLabel(task).key !== sourceFilter) return false;
            if (ownerFilter === 'all') return true;
            const assignee = typeof task.assignee === 'string' ? task.assignee.trim() : '';
            const self = isSelfAssignee(assignee);
            if (ownerFilter === 'me') return assignee === '' || self;
            // self 的 watch 按「我」处理，不出现在「关注中」里
            if (ownerFilter === 'watch') return task.watch === true && !self;
            if (ownerFilter.indexOf('name:') === 0) return assignee === ownerFilter.slice(5) && !self;
            return true;
          });
        }, [tasks, ownerFilter, sourceFilter]);
        const ownerNames = useMemo(() => {
          const seen = new Set();
          const names = [];
          for (const task of tasks) {
            const name = task !== null && task !== undefined && typeof task.assignee === 'string' ? task.assignee.trim() : '';
            if (name === '' || isSelfAssignee(name) || seen.has(name)) continue;
            seen.add(name);
            names.push(name);
          }
          return names.sort((a, b) => a.localeCompare(b));
        }, [tasks]);
        const tree = useMemo(() => buildTaskTree(visibleTasks), [visibleTasks]);
        const topTasks = tree.roots;
        const subTasks = tree.children;

        const changeView = useCallback((next) => {
          lastView = next;
          setView(next);
        }, []);
        const dismissToast = useCallback((id) => { hub.dismissToast(id); }, []);
        const openTask = useCallback((id) => { setOpenId(id); }, []);

        const toast = (title, body, tone) => { hub.pushToast({ title: title, body: body, tone: tone }); };
        const warn = (title, body) => { toast(title, body, 'warn'); };

        const guarded = async (work) => {
          if (busy) return undefined;
          setBusy(true);
          try {
            return await work();
          } finally {
            setBusy(false);
          }
        };

        const runUpdate = (id, patch) => guarded(async () => {
          const result = await hub.run('/task/update', { id: id, patch: patch });
          if (!result.ok) {
            warn(tr('error.title'), result.message || '');
            return false;
          }
          return true;
        });

        const changeStatus = (id, status, extra) => guarded(async () => {
          const patch = Object.assign({ status: status }, extra || {});
          const result = await hub.run('/task/update', { id: id, patch: patch });
          if (!result.ok) {
            warn(tr('error.title'), result.message || '');
            return false;
          }
          toast(tr('toast.status'), id + ' → ' + status, '');
          return true;
        });

        const complete = (id, evidence) => guarded(async () => {
          const text = typeof evidence === 'string' ? evidence : '';
          const result = await hub.run('/task/complete', { id: id, evidence: text });
          if (!result.ok) {
            warn(tr('error.title'), result.message || '');
            return false;
          }
          const payload = result.payload || {};
          if (text.trim() === '') {
            toast(tr('toast.naked'), tr('toast.nakedBody', { id: id }), 'warn');
          } else {
            const spawned = payload.spawned;
            const extra = spawned !== null && spawned !== undefined && spawned.id
              ? ' · ' + tr('toast.spawned', { id: spawned.id })
              : '';
            toast(tr('toast.finished'), tr('toast.finishedBody', { id: id }) + extra, 'ok');
          }
          const unlocked = Array.isArray(payload.unlocked) ? payload.unlocked : [];
          if (unlocked.length > 0) {
            toast(tr('toast.unlocked'), tr('toast.unlockedBody', { ids: unlocked.join('、') }), 'ok');
          }
          // 父任务完成连带的子任务：数量提示（明细看流水，回写已各自完成）
          const cascaded = Array.isArray(payload.cascaded) ? payload.cascaded : [];
          if (cascaded.length > 0) {
            toast(tr('toast.cascaded'), tr('toast.cascadedBody', { n: cascaded.length, ids: cascaded.map((entry) => entry.id).join('、') }), 'ok');
          }
          return true;
        });

        const createTask = (body) => guarded(async () => {
          const result = await hub.run('/task', body);
          if (!result.ok) {
            warn(tr('error.title'), result.message || '');
            return false;
          }
          const created = result.payload && result.payload.task ? result.payload.task : null;
          toast(tr('toast.saved'), tr('toast.savedBody', { id: created && created.id ? created.id : '' }), 'ok');
          setNewOpen(false);
          if (created !== null && created.id) setOpenId(created.id);
          return true;
        });

        const onDropTask = (id, target) => {
          const task = taskById.get(id);
          if (task === undefined || task === null) return;
          if (task.status === target) return;
          if (target === 'blocked') {
            warn(tr('drop.blockedAuto'), tr('drop.blockedAutoBody'));
            return;
          }
          if (target === 'unverified') {
            warn(tr('drop.unverifiedAuto'), tr('drop.unverifiedAutoBody'));
            return;
          }
          if (target === 'waiting') {
            setOpenId(id);
            warn(tr('drop.waitingRequired'), tr('drop.waitingRequiredBody'));
            return;
          }
          if (target === 'done') {
            void complete(id, '');
            return;
          }
          void changeStatus(id, target, { waiting_on: target === 'doing' ? '' : (task.waiting_on || '') });
        };

        const onDragStart = (event, task) => {
          setDraggingId(task.id);
          if (event.dataTransfer !== null && event.dataTransfer !== undefined) {
            event.dataTransfer.setData('text/plain', String(task.id));
            event.dataTransfer.effectAllowed = 'move';
          }
        };
        const onDragEnd = () => { setDraggingId(null); };

        const onWait = (id, waiting) => {
          const who = typeof waiting === 'string' ? waiting.trim() : '';
          if (who === '') {
            warn(tr('drop.waitingRequired'), tr('drop.waitingRequiredBody'));
            return;
          }
          void changeStatus(id, 'waiting', { waiting_on: who });
        };
        const onSetWaiting = (id, waiting) => {
          const who = typeof waiting === 'string' ? waiting.trim() : '';
          if (who === '') {
            warn(tr('drop.waitingRequired'), tr('drop.waitingRequiredBody'));
            return;
          }
          void runUpdate(id, { waiting_on: who }).then((ok) => { if (ok) toast(tr('toast.status'), tr('field.waitingOn') + ' · ' + who, ''); });
        };
        const onPriority = (id, priority) => {
          void runUpdate(id, { priority: priority }).then((ok) => {
            if (ok) toast(tr('toast.status'), tr('toast.prioritySaved', { p: priority }), '');
          });
        };
        const onNote = (id, text) => {
          const task = taskById.get(id);
          if (task === undefined || task === null) return;
          // Host 侧 notes 只收字符串数组（lib/store.js #applyPatch：patch.notes.map(String)），
          // 所以历史里的对象条目先压平成文本再追加，避免落成 "[object Object]"。
          const notes = Array.isArray(task.notes)
            ? task.notes.map((entry) => (entry !== null && typeof entry === 'object'
              ? String(entry.text === undefined ? '' : entry.text)
              : String(entry)))
            : [];
          notes.push(String(text));
          void runUpdate(id, { notes: notes }).then((ok) => { if (ok) toast(tr('toast.noteSaved'), '', 'ok'); });
        };

        const toggleSub = (id) => setExpandedIds((previous) => {
          const next = Object.assign({}, previous);
          if (next[id] === true) delete next[id];
          else next[id] = true;
          return next;
        });

        // 批量改期的目标时刻：本地时间算，发出去是带时区的 ISO。
        const ruleDueIso = (rule) => {
          if (rule === 'clear') return null;
          const now = new Date();
          const target = new Date(now.getTime());
          if (rule === 'friday') {
            target.setHours(18, 0, 0, 0);
            target.setDate(target.getDate() + ((5 - target.getDay() + 7) % 7));
            if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 7);
            return isoWithOffset(target);
          }
          target.setDate(target.getDate() + (rule === 'day3' ? 3 : 1));
          target.setHours(18, 0, 0, 0);
          return isoWithOffset(target);
        };

        // 逐条 POST，一条失败不中断；批量结束只 GET 一次 /state。
        const runBatch = () => {
          if (batchInFlight.current) return;
          const list = overdueTasks.slice();
          if (list.length === 0) {
            setOverdueOpen(false);
            return;
          }
          batchInFlight.current = true;
          const target = ruleDueIso(overdueRule);
          setBatchBusy(true);
          setBatchProgress(0);
          let done = 0;
          let failed = 0;
          const step = (index) => {
            if (index >= list.length) {
              Promise.resolve(hub.refresh()).catch(() => {}).then(() => {
                batchInFlight.current = false;
                setBatchBusy(false);
                setOverdueOpen(false);
                toast(
                  tr('toast.rescheduled', { n: done }),
                  failed > 0 ? tr('toast.rescheduleFailed', { n: failed }) : '',
                  failed > 0 ? 'warn' : 'ok',
                );
              });
              return;
            }
            requestJson('/task/update', { id: list[index].id, patch: { due: target } }).then(() => {
              done += 1;
            }).catch(() => {
              failed += 1;
            }).then(() => {
              setBatchProgress(index + 1);
              step(index + 1);
            });
          };
          step(0);
        };

        // 批量关闭：逐条 /task/complete（evidence 写明用户确认不做），一条失败不中断
        const runBatchClose = () => {
          if (batchInFlight.current) return;
          const list = overdueTasks.slice();
          if (list.length === 0) {
            setOverdueOpen(false);
            return;
          }
          batchInFlight.current = true;
          setBatchBusy(true);
          setBatchProgress(0);
          let done = 0;
          let failed = 0;
          const step = (index) => {
            if (index >= list.length) {
              Promise.resolve(hub.refresh()).catch(() => {}).then(() => {
                batchInFlight.current = false;
                setBatchBusy(false);
                setOverdueOpen(false);
                setCloseArmed(false);
                toast(
                  tr('toast.closed', { n: done }),
                  failed > 0 ? tr('toast.closeFailed', { n: failed }) : '',
                  failed > 0 ? 'warn' : 'ok',
                );
              });
              return;
            }
            requestJson('/task/complete', { id: list[index].id, evidence: tr('overdue.closeEvidence') }).then(() => {
              done += 1;
            }).catch(() => {
              failed += 1;
            }).then(() => {
              setBatchProgress(index + 1);
              step(index + 1);
            });
          };
          step(0);
        };

        const openTaskObject = openId === null ? null : (taskById.get(openId) || null);
        const openCount = tasks.filter((task) => task.status !== 'done').length;
        const topOpenCount = topTasks.filter((task) => task.status !== 'done').length;
        const watchCount = tasks.filter((task) => task.watch === true && task.status !== 'done'
          && !isSelfAssignee(task !== null && task !== undefined && typeof task.assignee === 'string' ? task.assignee : '')).length;
        const dueSoon = dueTodayCount(tasks);

        // 逾期清单：Host today.overdue 的同一口径（未完成且 due 已过），用于「批量改期/批量关闭」的对象与预览。
        const nowStamp = Date.now();
        // 项目行拖拽排序：按屏幕顺序发 ids，失败由调用方回滚（这里只保证错误可见）。
        const reorderProjects = (ids) => requestJson('/projects/reorder', { ids: ids })
          .then(() => hub.refresh())
          .then(() => true)
          .catch((error) => {
            const message = messageOf(error);
            if (message !== '') hub.pushToast({ title: tr('error.title'), body: message, tone: 'warn' });
            return false;
          });

        // 时间轴「项目总览」点条 → 切到「按项目」并高亮那一行（3 秒后自动褪去）。
        const openProject = (id) => {
          changeView('project');
          setHighlightProjectId(id);
          setTimeout(() => { setHighlightProjectId(null); }, 3000);
        };

        // 新项目建成：关抽屉 → toast → 刷新 → 切「按项目」并高亮新行 3 秒
        const onProjectCreated = (info) => {
          setProjectOpen(false);
          const shortName = String(info.name || '').split('/').pop();
          toast(tr('proj.created', { name: shortName }), tr('proj.createdTasks', { n: info.tasks }), 'ok');
          if (info.fallback === true) toast(tr('proj.fallbackNotice'), '', 'warn');
          changeView('project');
          const project = info.project !== null && info.project !== undefined ? info.project : null;
          const id = project !== null && project.id !== undefined && project.id !== null ? project.id : null;
          if (id !== null) {
            setHighlightProjectId(id);
            setTimeout(() => { setHighlightProjectId(null); }, 3000);
          }
          void hub.refresh();
        };

        const onAssignee = (id, name) => {
          const value = typeof name === 'string' ? name.trim() : '';
          // 填回自己也存 null（"留空 = 我"），避免同步回来的英文名把自己变成「别人」。
          const stored = value === '' || isSelfAssignee(value) ? null : value;
          void runUpdate(id, { assignee: stored }).then((ok) => {
            if (ok) toast(tr('toast.status'), tr('owner.assignee') + ' · ' + (stored === null ? tr('owner.self', { name: SELF_MARK }) : stored), '');
          });
        };
        const onWatch = (id, value) => {
          void runUpdate(id, { watch: value === true }).then((ok) => {
            if (ok) toast(tr('toast.status'), tr('owner.watchOnly'), '');
          });
        };

        // 手动刷新 = /patrol + /duplicates 并行，最后统一 GET /state；单步失败不阻塞其它步。
        const manualRefresh = () => {
          if (refreshInFlight.current) return;
          refreshInFlight.current = true;
          setRefreshing(true);
          const steps = [
            requestSoft('/patrol'),
            requestSoft('/duplicates'),
          ];
          Promise.all(steps).then((results) => {
            const dupResult = results[1];
            const dupPayload = dupResult.payload !== null && typeof dupResult.payload === 'object' ? dupResult.payload : {};
            setDupPairs(dupResult.ok && Array.isArray(dupPayload.pairs)
              ? dupPayload.pairs.filter((pair) => pair !== null && pair !== undefined)
              : []);

            refreshInFlight.current = false;
            setRefreshing(false);
            toast(tr('toast.refreshed', { at: clockNow() }), '', 'ok');
            // 同步完再拉一次 state，让外部来源的变更出现在面板上
            void hub.refresh();
          }).catch(() => {
            refreshInFlight.current = false;
            setRefreshing(false);
            void hub.refresh();
          });
        };

        // 项目改名 / 改截止 / 归档 / 恢复：POST /projects/update
        const updateProject = (id, patch) => {
          const body = Object.assign({ id: id }, patch);
          return requestSoft('/projects/update', body).then((result) => {
            if (!result.ok) return { ok: false, error: result.error || ('HTTP ' + result.status) };
            void hub.refresh();
            return { ok: true };
          });
        };

        // 抽屉里改字段：POST /task/update，成功刷新 state（抽屉不关），失败把错误交回抽屉内联显示
        const patchTask = (id, patch) => requestSoft('/task/update', { id: id, patch: patch }).then((result) => {
          if (!result.ok) return { ok: false, error: result.error || ('HTTP ' + result.status) };
          void hub.refresh();
          return { ok: true };
        });

        // 附件上传/删除：请求由抽屉自己发（带二进制大 body），这里只负责事后刷新快照
        const refreshAfterAttachments = () => { void hub.refresh(); };

        // 疑似重复：保留一条，另一条标 done，然后从列表移除并刷新
        const onDuplicatesResolved = (pair, loser, winner) => {
          setDupPairs((previous) => (Array.isArray(previous) ? previous.filter((entry) => entry !== pair) : []));
          const loserId = loser !== null && loser !== undefined && loser.id !== undefined ? String(loser.id) : '';
          const winnerId = winner !== null && winner !== undefined && winner.id !== undefined ? String(winner.id) : '';
          toast(tr('dup.done'), tr('dup.marked', { id: loserId, other: winnerId }), 'ok');
          void hub.refresh();
        };

        const overdueTasks = tasks
          .filter((task) => {
            if (task.status === 'done') return false;
            const date = parseDate(task.due);
            return date !== null && date.getTime() < nowStamp;
          })
          .sort((a, b) => dueMs(a) - dueMs(b));
        const overdueFromHost = data !== null && data !== undefined && data.today !== null && data.today !== undefined
          ? Number(data.today.overdue) : NaN;
        const overdueCount = Number.isFinite(overdueFromHost) ? overdueFromHost : overdueTasks.length;

        const boardProps = {
          tasks: tasks,
          topTasks: topTasks,
          subTasks: subTasks,
          childrenByParent: tree.childrenByParent,
          expandAll: expandAll,
          expandedIds: expandedIds,
          showDone: showDone,
          onToggleSub: toggleSub,
          projects: projects,
          projectsById: projectsById,
          taskById: taskById,
          draggingId: draggingId,
          onOpen: openTask,
          onDragStart: onDragStart,
          onDragEnd: onDragEnd,
          onDropTask: onDropTask,
          onReorder: reorderProjects,
          onWarn: warn,
          onToast: toast,
          onUpdateProject: updateProject,
          onProjectOpen: openProject,
          highlightId: highlightProjectId,
        };

        let board = null;
        if (snapshot.status === 'loading' && data === null) {
          board = h('div', { className: 'th-notice' }, tr('loading'));
        } else if (data === null) {
          board = h('div', { className: 'th-notice' }, tr('empty.nodata'));
        } else if (view === 'status') {
          board = h('div', { className: 'th-board' }, h(StatusView, boardProps));
        } else if (view === 'project') {
          board = h('div', { className: 'th-rows' }, ProjectView(boardProps));
        } else if (view === 'agg') {
          board = h('div', { className: 'th-board th-board--agg' }, AggView(boardProps));
        } else if (view === 'timeline') {
          board = h('div', { className: 'th-board th-board--tl' }, h(TimelineView, boardProps));
        } else if (view === 'report') {
          board = h(ReportView, { onToast: toast });
        } else {
          board = h('div', { className: 'th-board' }, ScheduleView(boardProps));
        }

        const hint = view === 'status' ? tr('hint.status')
          : view === 'project' ? tr('hint.project')
            : view === 'timeline' ? tr('hint.timeline')
              : view === 'report' ? tr('hint.report')
                    : view === 'agg' ? tr('hint.agg') : tr('hint.schedule');

        // 逾期批量改期的小弹层
        const overduePopover = !overdueOpen ? null : h('div', {
          className: 'th-pop',
          role: 'dialog',
          'aria-label': tr('overdue.title', { n: overdueTasks.length }),
        },
          h('div', { className: 'th-pop-title' }, tr('overdue.title', { n: overdueTasks.length })),
          h('div', { className: 'th-pop-rules' }, OVERDUE_RULES.map((rule) => h('label', {
            key: rule,
            className: 'th-pop-rule',
            'data-on': overdueRule === rule ? 'true' : 'false',
          },
            h('input', {
              type: 'radio',
              name: 'th-overdue-rule',
              checked: overdueRule === rule,
              onChange: () => setOverdueRule(rule),
            }),
            tr('overdue.rule.' + rule)))),
          h('div', { className: 'th-pop-list' },
            overdueTasks.slice(0, 5).map((task) => h('div', { key: task.id, className: 'th-pop-item' },
              h('span', { className: 'th-id' }, String(task.id || '')), ' ', String(task.title || ''))),
            overdueTasks.length > 5
              ? h('div', { className: 'th-pop-more' }, tr('overdue.previewMore', { n: overdueTasks.length - 5 }))
              : null),
          h('div', { className: 'th-pop-hint' }, tr('overdue.hint')),
          h('div', { className: 'th-pop-foot' },
            h('button', {
              type: 'button',
              className: 'th-btn th-btn--primary th-btn--sm',
              disabled: batchBusy,
              onClick: runBatch,
            }, tr('overdue.confirm')),
            // 批量关闭：第一下只是「上膛」，第二下才真发请求
            h('button', {
              type: 'button',
              className: closeArmed ? 'th-btn th-btn--sm th-btn--primary' : 'th-btn th-btn--sm',
              disabled: batchBusy,
              'data-armed': closeArmed ? 'true' : 'false',
              onClick: () => {
                if (batchBusy) return;
                if (!closeArmed) {
                  setCloseArmed(true);
                  return;
                }
                runBatchClose();
              },
            }, batchBusy
              ? tr('overdue.closing')
              : (closeArmed ? tr('overdue.closeConfirm', { n: overdueTasks.length }) : tr('overdue.close'))),
            h('button', {
              type: 'button',
              className: 'th-btn th-btn--sm th-btn--ghost',
              onClick: () => { setOverdueOpen(false); setCloseArmed(false); },
            }, tr('action.cancel'))));

        const actionRow = h('div', { className: 'th-actions' },
          h('button', {
            type: 'button',
            className: 'th-btn th-btn--sm',
            'aria-pressed': expandAll ? 'true' : 'false',
            onClick: () => setExpandAll((value) => !value),
          }, expandAll ? tr('filter.collapseSub') : tr('filter.expandSub')),
          h('button', {
            type: 'button',
            className: 'th-btn th-btn--sm',
            'aria-pressed': showDone ? 'true' : 'false',
            onClick: () => setShowDone((value) => !value),
          }, showDone ? tr('filter.hideDone') : tr('filter.showDone')),
          dupPairs.length === 0 ? null : h('button', {
            type: 'button',
            className: 'th-btn th-btn--sm',
            onClick: () => setDupOpen(true),
          }, tr('dup.button', { n: dupPairs.length })),
          h('button', {
            type: 'button',
            className: 'th-btn th-btn--sm th-btn--ghost',
            title: tr('tpl.intro'),
            onClick: () => setTemplatesOpen(true),
          }, tr('action.templates')),
          h('button', {
            type: 'button',
            className: 'th-btn th-btn--sm',
            disabled: refreshing,
            onClick: manualRefresh,
          }, refreshing ? tr('action.refreshing') : tr('action.refresh')),
          overdueCount <= 0 ? null : h('span', { className: 'th-pop-wrap' },
            h('button', {
              type: 'button',
              className: 'th-btn th-btn--sm',
              disabled: batchBusy,
              'aria-expanded': overdueOpen ? 'true' : 'false',
              onClick: () => setOverdueOpen((value) => !value),
            }, batchBusy
              ? tr('overdue.busy', { done: batchProgress, total: overdueTasks.length })
              : tr('overdue.button', { n: overdueCount })),
            overduePopover));

        return h('div', { className: 'th-root' },
          h('header', { className: 'th-head' },
            h('div', null,
              h('h1', { className: 'th-title' }, tr('panel.title')),
              h('p', { className: 'th-intro' }, tr('panel.intro'))),
            h('div', { className: 'th-head-end' },
              h('button', {
                type: 'button',
                className: 'th-btn',
                title: tr('search.title'),
                onClick: () => { setOpenId(null); setNewOpen(false); setImportOpen(false); setProjectOpen(false); setSearchOpen(true); },
              }, tr('action.search')),
              h('button', {
                type: 'button',
                className: 'th-btn',
                title: tr('proj.intro'),
                onClick: () => { setOpenId(null); setNewOpen(false); setImportOpen(false); setSearchOpen(false); setProjectOpen(true); },
              }, tr('proj.new')),
              h('button', {
                type: 'button',
                className: 'th-btn',
                title: tr('import.intro'),
                onClick: () => { setOpenId(null); setNewOpen(false); setProjectOpen(false); setSearchOpen(false); setImportOpen(true); },
              }, tr('action.import')),
              h('button', {
                type: 'button',
                className: 'th-btn th-btn--primary',
                title: tr('newTask.title'),
                onClick: () => { setOpenId(null); setImportOpen(false); setProjectOpen(false); setSearchOpen(false); setNewOpen(true); },
              }, tr('action.newTask')))),

          snapshot.error === '' ? null : h('div', { className: 'th-error', role: 'alert' },
            h('strong', null, tr('error.title')),
            h('span', { className: 'th-error-text' }, snapshot.error),
            h('button', { type: 'button', className: 'th-btn', onClick: () => { void hub.refresh(); } }, tr('action.retry'))),

          h('div', { className: 'th-tabs-row' },
            h('div', { className: 'th-tabs', role: 'group', 'aria-label': tr('panel.title') },
              [['status', 'view.status'], ['project', 'view.project'], ['agg', 'view.agg'], ['schedule', 'view.schedule'], ['timeline', 'view.timeline'], ['report', 'view.report']]
                .map((entry) => h('button', {
                  key: entry[0],
                  type: 'button',
                  className: 'th-tab',
                  'aria-pressed': view === entry[0] ? 'true' : 'false',
                  onClick: () => changeView(entry[0]),
                }, tr(entry[1])))),
            h('select', {
              className: 'th-select th-select--owner',
              value: ownerFilter,
              title: tr('owner.filter'),
              'aria-label': tr('owner.filter'),
              onChange: (event) => setOwnerFilter(event.target.value),
            },
              h('option', { value: 'all' }, tr('owner.all')),
              h('option', { value: 'me' }, tr('owner.me')),
              h('option', { value: 'watch' }, tr('owner.watch')),
              ownerNames.map((name) => h('option', { key: name, value: 'name:' + name }, name))),
            h('select', {
              className: 'th-select th-select--owner',
              value: sourceFilter,
              title: tr('src.filter'),
              'aria-label': tr('src.filter'),
              onChange: (event) => setSourceFilter(event.target.value),
            },
              h('option', { value: 'all' }, tr('src.all')),
              h('option', { value: 'web' }, tr('src.web')),
              h('option', { value: 'nas' }, tr('src.nas')),
              h('option', { value: 'manual' }, tr('src.manual'))),
            h('span', { className: 'th-stat' }, tr('stat.summary', {
              tasks: tasks.length,
              open: openCount,
              top: topOpenCount,
              watch: watchCount,
              due: dueSoon,
            }))),

          h('div', { className: 'th-tabs-row', style: { marginTop: 6 } },
            h('span', { className: 'th-hint' }, hint),
            actionRow),

          board,

          snapshot.toasts.length === 0 ? null : h('div', { className: 'th-toasts' },
            snapshot.toasts.map((entry) => h(ToastItem, {
              key: entry.id,
              toast: entry,
              onDismiss: dismissToast,
              onOpenTask: openTask,
            }))),

          newOpen ? h(NewTaskDrawer, {
            projects: projects,
            busy: busy,
            onSave: createTask,
            onWarn: warn,
            onClose: () => setNewOpen(false),
          }) : null,

          searchOpen ? h(SearchDrawer, {
            tasks: tasks,
            projectsById: projectsById,
            taskById: taskById,
            onClose: () => setSearchOpen(false),
            onOpenTask: (id) => { setSearchOpen(false); openTask(id); },
          }) : null,

          importOpen ? h(ImportDrawer, {
            projectsById: projectsById,
            onClose: () => setImportOpen(false),
            onCommitted: (info) => {
              setImportOpen(false);
              const total = info.created + info.updated;
              const parts = [];
              if (info.created > 0) parts.push(tr('import.result.created', { n: info.created }));
              if (info.updated > 0) parts.push(tr('import.result.updated', { n: info.updated }));
              if (info.skipped > 0) parts.push(tr('import.result.skipped', { n: info.skipped }));
              toast(tr('toast.imported', { n: total }), parts.join(' · '), info.skipped > 0 ? 'warn' : 'ok');
            },
          }) : null,

          projectOpen ? h(NewProjectDrawer, {
            onWarn: warn,
            onCreated: onProjectCreated,
            onClose: () => setProjectOpen(false),
          }) : null,

          dupOpen ? h(DuplicatesDrawer, {
            pairs: dupPairs,
            taskById: taskById,
            projectsById: projectsById,
            onOpenTask: (id) => { setDupOpen(false); openTask(id); },
            onClose: () => setDupOpen(false),
            onResolved: onDuplicatesResolved,
          }) : null,

          templatesOpen ? h(TemplatesDrawer, {
            onClose: () => setTemplatesOpen(false),
            onToast: toast,
          }) : null,

          openTaskObject === null ? null : h(Drawer, {
            key: openTaskObject.id,
            task: openTaskObject,
            projectsById: projectsById,
            projects: projects,
            taskById: taskById,
            subtasks: subtaskEntries(openTaskObject.id, boardProps),
            busy: busy,
            onClose: () => setOpenId(null),
            onOpenTask: openTask,
            onStart: (id) => { void changeStatus(id, 'doing', { waiting_on: '' }); },
            onToTodo: (id) => { void changeStatus(id, 'todo', { waiting_on: '' }); },
            onUnwait: (id) => { void changeStatus(id, 'doing', { waiting_on: '' }); },
            onRework: (id) => { void changeStatus(id, 'doing'); },
            onWait: onWait,
            onPatch: patchTask,
            onAttachmentChange: refreshAfterAttachments,
            onToast: toast,
            onNote: onNote,
            onAssignee: onAssignee,
            onWatch: onWatch,
            onComplete: (id, evidence) => { void complete(id, evidence); },
            onWarn: warn,
          }));
      }

      function Host(props) {
        return h(Boundary, { tr: tr, hub: hub }, h(Page, props));
      }
      return Host;
    }

    // ---------------- 侧栏图标（右上角徽标） ----------------
    function createPanelIcon(ctx, tr, hub) {
      const useHubState = () => useExternalStore(hub.subscribe, hub.getSnapshot);

      function Glyph(props) {
        const size = typeof props.size === 'number' && props.size > 0 ? props.size : 16;
        return h('svg', {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.2,
          'aria-hidden': 'true',
          style: { display: 'block' },
        },
          h('rect', { x: 1.75, y: 2.25, width: 3.4, height: 11.5, rx: 1 }),
          h('rect', { x: 6.3, y: 2.25, width: 3.4, height: 7.5, rx: 1 }),
          h('rect', { x: 10.85, y: 2.25, width: 3.4, height: 9.5, rx: 1 }));
      }

      function PanelIcon(props) {
        const snapshot = useHubState();
        const count = badgeCount(snapshot.data);
        const size = typeof props.size === 'number' && props.size > 0 ? props.size : 16;
        return h('span', {
          className: 'th-glyph',
          title: count > 0 ? tr('badge.title', { n: count }) : tr('panel.label'),
          onClick: () => {
            // 侧栏点击由 shell 的按钮完成；这里再选一次面板是幂等的兜底（照 plugin-manager 的 selectPanel）。
            try {
              if (ctx !== null && ctx !== undefined && ctx.layout && typeof ctx.layout.selectPanel === 'function') {
                ctx.layout.selectPanel(PANEL_ID);
              }
            } catch (error) {
              console.warn('[task-hub] selectPanel failed', error);
            }
          },
        },
          h(Glyph, { size: size }),
          count > 0
            ? h('span', { className: 'th-glyph-badge' }, count > 99 ? tr('badge.more') : String(count))
            : null);
      }

      function IconHost(props) {
        return h(Boundary, {
          tr: tr,
          hub: hub,
          fallback: (error) => {
            console.warn('[task-hub] icon fallback', error);
            return h(Glyph, { size: typeof props.size === 'number' ? props.size : 16 });
          },
        }, h(PanelIcon, props));
      }
      return IconHost;
    }

    // ---------------- 装配 ----------------
    function createTranslator(ctx) {
      let bound = null;
      try {
        bound = ctx.locale.bind(NS);
      } catch (error) {
        console.warn('[task-hub] locale unavailable, falling back to zh', error);
      }
      const interpolate = (value, params) => {
        if (params === undefined || params === null) return value;
        return String(value).replace(/\{(\w+)\}/g, (match, name) => (params[name] === undefined ? match : String(params[name])));
      };
      return (key, params) => {
        let text;
        if (typeof bound === 'function') {
          try {
            text = bound(key, params);
          } catch (error) {
            text = undefined;
          }
        }
        if (text === undefined || text === null || text === '' || text === key) {
          const fallback = ZH[key];
          text = typeof fallback === 'function' ? fallback(params) : fallback;
        }
        if (text === undefined || text === null) return key;
        if (typeof text === 'function') text = text(params);
        return interpolate(text, params);
      };
    }

    function ensureStyles() {
      if (typeof document === 'undefined' || document.head === null) return;
      const ATTRIBUTE = 'data-task-hub-styles';
      if (document.head.querySelector('style[' + ATTRIBUTE + ']') !== null) return;
      try {
        const tag = document.createElement('style');
        tag.setAttribute(ATTRIBUTE, '1');
        tag.textContent = CSS;
        document.head.appendChild(tag);
      } catch (error) {
        console.warn('[task-hub] stylesheet injection failed', error);
      }
    }

    function createUiStore() {
      // 只满足 slots.register 的 store 形状；页面本身用组件内 state，避免依赖未公开的 store 绑定细节。
      let snapshot = { view: 'status' };
      const listeners = new Set();
      const instance = {
        getSnapshot: () => snapshot,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        actions: {},
      };
      return {
        getSnapshot: instance.getSnapshot,
        subscribe: instance.subscribe,
        create: () => instance,
        instance: instance,
      };
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'task-hub: dictionaries');
      const tr = createTranslator(ctx);
      ensureStyles();
      const hub = createHub(tr);
      const PageHost = createPage(tr, hub);
      const PanelIcon = createPanelIcon(ctx, tr, hub);
      const store = createUiStore();

      ctx.effect(() => {
        void hub.refresh();
        const timer = setInterval(() => {
          void hub.refresh();
          if (hub.pageCount() > 0) void hub.poll();
        }, POLL_MS);
        return () => { clearInterval(timer); };
      }, 'task-hub: patrol poll');

      // ③ 全局快捷添加信号（外部 QuickAddHotkey 助手按 Ctrl+Alt+N 触发），两条腿：
      //    a) F13 键盘事件（助手注入；实测 Electron webview 收不到时由 b 兜底）
      //    b) REST 意图轮询：助手前台化窗口后 POST /quickadd，这里每 1.2s 轮询，
      //       发现新意图 → selectPanel + 派发事件 → Page 打开新建任务抽屉。
      //    首次轮询只记基线不触发，避免页面刷新后把旧意图当成新按键。
      ctx.effect(() => {
        const QUICKADD_POLL_MS = 1200;
        const dispatchQuickAdd = () => {
          try { window.dispatchEvent(new CustomEvent('task-hub:quick-add')); }
          catch (error) { console.warn('[task-hub] quick-add dispatch failed', error); }
        };
        const fire = () => {
          try {
            if (ctx.layout && typeof ctx.layout.selectPanel === 'function') ctx.layout.selectPanel(PANEL_ID);
          } catch (error) { console.warn('[task-hub] selectPanel failed', error); }
          dispatchQuickAdd();
          setTimeout(dispatchQuickAdd, 200);
          setTimeout(dispatchQuickAdd, 500);
        };
        const onKey = (event) => {
          if (event.key !== 'F13' && event.keyCode !== 124) return;
          event.preventDefault();
          fire();
        };
        document.addEventListener('keydown', onKey, true);

        let lastSeen = null;
        let polling = false;
        const pollTimer = setInterval(async () => {
          if (polling) return;
          polling = true;
          try {
            const result = await requestSoft('/quickadd');
            const at = result.ok && result.payload !== null && typeof result.payload.at === 'number'
              ? result.payload.at
              : null;
            if (at === null) return;
            if (lastSeen === null) { lastSeen = at; return; }
            if (at > lastSeen) { lastSeen = at; fire(); }
          } catch (error) { /* transient: next tick retries */ }
          finally { polling = false; }
        }, QUICKADD_POLL_MS);

        return () => {
          document.removeEventListener('keydown', onKey, true);
          clearInterval(pollTimer);
        };
      }, 'task-hub: quick-add signal');

      // ① 主面板整页（键控槽）：store/inject/children 与 plugin-manager 的注册形状一致。
      ctx.slots.inject('main', () => {
        const options = {
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          store: store,
          inject: () => ({ hub: hub }),
          children: {},
        };
        try {
          return ctx.slots.register(options, PageHost);
        } catch (error) {
          // store 的运行时契约若与本机版本不同，退回不带 store 的注册，保住面板本体。
          console.warn('[task-hub] main registration with store failed, retrying without it', error);
          const fallback = { name: 'main', key: PANEL_ID, locale: NS, inject: () => ({ hub: hub }) };
          return ctx.slots.register(fallback, PageHost);
        }
      });

      // ② 侧栏图标（list 槽）：id 与主面板 key 同名，shell 用 selectPanel(id) 打开它。
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 20,
        label: () => tr('panel.label'),
        locale: NS,
      }, PanelIcon));
    }

    return {
      inject: ['slots', 'locale', 'layout'],
      apply: apply,
    };
  },
});
