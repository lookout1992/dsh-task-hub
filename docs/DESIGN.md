# dsh-task-hub 设计文档

> 状态：开源整理版（自原始阶段 0 定稿泛化）
> 架构事实来源：dsh-doc 官方参考（plugin-development / host-plugin / ui-plugin / practices / user-actions）、
> cordis_inspect 实测（插槽树、Host 服务目录）、本地范本源码（vault-browser、dsh-synapse、dsh-client-ui-plugin-manager、dsh-schedule）

---

## 1. 插件身份

| 项 | 值 |
|---|---|
| 中文名 | 任务中枢 |
| 包名 | `dsh-task-hub` |
| 插件行 id | `dsh-task-hub` |
| 安装方式 | `git clone` 后经 Plugins > Add plugin 安装到 profile |
| engines.dsh | `>=0.2.2-rc.1 <0.3.0`（必须声明） |
| 主面板 | `main` 键控槽 `key: 'task-hub'` + `sidebar.panellist` 图标（同 plugin-manager 页面模式） |
| 零外部网络 | 是；数据只落本机或本机可达的共享目录 |

## 2. 用户决策记录

1. 数据位置：用户目录下的 `~/.dsh-task-hub/`（`dataDir` 可覆盖，可指向 NAS/网盘同步目录）
2. UI 形态：**完整 client 插件**（main 面板整页，非轻量侧栏）
3. 任务 ID：短自增 `t1/t2/...`（`meta.seq` 单调递增）
4. 原生关系：**未来打通**（数据模型预留 `session_id` 等字段，本期不实现打通）
5. 提醒通道：DSH 内通知（面板徽标 + 页内浮层提醒，零 token）
6. 周期语义：**项目级周期**——项目有确认结束点，任务受项目窗口约束；**经验自动填充**——新建项目时从历史经验生成建议任务清单，勾选后入库。经验来源三路：①本插件历史任务 ②已有技能的 METHODOLOGY 总结 ③DSH 对话记录

### 2.1 任务采集入口

| 入口 | 位置 | 触发 | token |
|---|---|---|---|
| ① DSH 对话 / 面板「＋ 新任务」 | — | 说一句话或填表 → `task_add` | 对话要模型；手填 0 |
| ② 任务笔记目录 | `collect.taskNotesDir` 指向的目录（一文件一任务；frontmatter 带 status/priority/due/scheduled） | 巡检按 (路径, mtime) 增量扫描 → 候选清单 → 勾选才入库 | 0（本地解析） |
| ③ 每日清单文件 | `collect.dailyFile` 指向的 markdown（滚动 `- [ ]` 列表，TAB 缩进子项） | 同上；缩进子项作为子任务建卡 | 0 |
| ④ 按项目经验自动生成 | `templates.json` + 历史同 kind 任务 | 新建项目时按 `kind` 匹配 | 0 |

**红线：采集 ≠ 自动建任务。** ②③ 只产出候选清单，用户勾选确认后才走 `task_add`——否则一次误抓（会议纪要里每句话都当任务）就把看板写脏。
`source.type` 枚举为 `chat | note | web`；`source.ref` 记会话号 / 笔记文件路径 / 清单文件 `#L<行>` / `<外部URL>#<itemId>`。
项目归属：任务笔记 frontmatter 的 `projects` 或项目名尾段匹配；没有 → 默认项目。

## 3. 数据模型

### 3.1 存储布局（数据目录，默认 `~/.dsh-task-hub/`）

```
tasks.json        主数据：{ meta, projects[], tasks[] }（唯一写入点，原子写）
templates.json    经验模板库（独立文件，降低主文件 churn）
inbox\            投递目录：把 .md/.txt 丢进来，巡检发现新文件 → 解析出候选任务（阶段 4，本期只建目录与约定）
backups\          每日快照：backups\2026-11-26@A\tasks.json（保留 N=30 天，自动清理）
```

- **原子写**：写 `tasks.json.tmp` → `copyFile` 覆盖目标 → `unlink` tmp（Windows 上 `rename` 覆盖的原子性有限，故不用它；见 §8 风险 1），失败时以每日快照兜底；实现以 node:test 验证 kill 安全性
- **每日快照**：当天首次写入时复制一份到 `backups\YYYY-MM-DD\`；多机各自快照，目录名含机器标识避免覆盖（`backups\2026-11-26@A\tasks.json`）
- **并发**：A/B 低频编辑，整体覆盖 + 快照兜底，不做锁；每次写前比对 mtime，若外部变更（另一台机器写过）则重读合并提示
- 明文存储；项目名保留、协作人名直接存（字段化，便于将来批量替换）

### 3.2 tasks.json 结构

```jsonc
{
  "meta": { "schema": 1, "seq": 123, "updated_at": "...", "updated_by": "A" },
  "projects": [ /* 见 3.3 */ ],
  "tasks": [ /* 见 3.4 */ ]
}
```

### 3.3 project 实体（项目空间 = 实体，不再只是字符串标签）

```jsonc
{
  "id": "p1",                          // 短自增
  "name": "工作/alpha",                // 分级用斜杠；显示时取末级
  "kind": "company-project | company-misc | personal",  // 三大内置分类
  "status": "active | archived",
  "deadline": "2027-01-15T18:00+08:00", // 项目确认的结束点；null = 无窗口
  "created_at": "...",
  "notes": "",
  "iteration": null,                    // 预留：版本/迭代号（如 "BA"），本期不启用
  "template_source": null               // 创建时套用的模板 id（溯源）
}
```

- 数据目录初始为空（不预建项目）；用户用 `task_projects` / `/proj add` 自建
- 项目临期/逾期 → 项目看板头部横幅 + 项目内所有未完成任务聚合提醒

### 3.4 task 实体

```jsonc
{
  "id": "t12",
  "title": "给 alpha 项目出 timing 总结报告",
  "detail": "",
  "projects": ["p1"],                   // 多对多；同一实体出现在多个项目看板
  "status": "todo",                     // todo|doing|waiting|blocked|unverified|done
  "priority": "P0|P1|P2",
  "due": "2026-11-28T18:00+08:00",
  "remind_at": "...",                   // 提醒时刻（默认 due 前 60min，可改）
  "remind_state": "none|fired|escalated", // 巡检内部状态，不进 UI
  "every": "工作日18点 | 每周一三五 | 每天 | null",  // 周期规则原文 + 解析结果缓存
  "every_parsed": { "kind": "weekdays|weekly|daily", "time": "18:00", "weekdays": [1,3,5] },
  "depends": ["t10"],                   // 依赖任务 id
  "waiting_on": "李四",                  // waiting 状态必填：等谁/等什么
  "source": { "type": "chat|web|note", "ref": "会话ID | URL | 文件路径" },
  "acceptance": { "criteria": "报告已交付且李四确认", "evidence": "文件+行号 或 命令+输出" },
  "tags": [],
  "time_spent_min": 0,                  // P1 预留
  "created_at": "...", "updated_at": "...", "done_at": null,
  "session_id": null,                   // 预留：未来打通原生会话（Q4 决策）
  "parent": null,                       // 子任务挂父任务 id（当日任务.md 的缩进层级也建任务）
  "external_key": null,                 // 幂等键：note:<文件>#<行哈希> / web:<itemId>（采集去重）
  "notes": ["..."],                     // 过程笔记
  "lesson": ""                          // 经验教训（完成时填写 → 喂给经验库）
}
```

### 3.5 状态机（P0 #1/#8）

```
todo ──start──▶ doing ──finish(evidence)──▶ done
 │                │ │
 │                │ └─finish(无evidence)──▶ unverified ──补evidence──▶ done
 │                │                          └─打回──▶ doing
 ├─等输入──▶ waiting（必填 waiting_on；解除→doing/todo）
 └─依赖未清──▶ blocked（depends 未全 done；依赖完成→todo）

done 且 every≠null ──▶ 自动生成下一周期实例（新 id，due=下次出现，status=todo）
```

- 完成 = `task_done(id, evidence?)`：无 evidence → `unverified`（面板灰色+虚线边框+「未验收」角标，与 done 视觉强区分）
- depends 未全部 done 时，依赖任务在看板上显示阻塞链提示

### 3.6 templates.json（经验模板库）

```jsonc
{
  "meta": { "schema": 1 },
  "templates": [
    {
      "id": "tpl1",
      "name": "软件项目版本流",
      "kind": "company-project",            // 匹配新建项目的分类
      "source": "plugin | methodology | chat", // 三路来源（用户 Q6 决策）
      "source_ref": "内部任务归纳 | 技能名 | 会话ID",
      "items": [
        { "title": "开题包+基线指纹", "default_priority": "P1", "typical_days": 3 },
        { "title": "综合前检查", "default_priority": "P0" }
      ],
      "usage_count": 3, "last_used_at": "...", "updated_at": "..."
    }
  ]
}
```

- 阶段 3 实现：新建项目（kind=company-project）时聚合「模板 items + 历史同 kind 已完成项目任务清单（按 title 相似度）」→ 建议清单 → 用户勾选 → 批量入库
- methodology/chat 两路来源本期只在 `source` 枚举预留，不实现采集

## 4. 三层架构（技术约束 §5）

```
┌─────────────────────────── DSH Host ───────────────────────────┐
│ index.js  apply(ctx, config)   inject: [webServer, tools,      │
│                                commands, timer]                │
│ ├─ lib/store.js      TaskStore：加载/原子写/快照/mtime合并/CRUD  │
│ ├─ lib/timeparse.js  中文时间解析（纯函数）：周五18点/30分钟后/    │
│ │                    下周二前/工作日/每天/每周一三五             │
│ ├─ lib/recurrence.js every 规则 → 下一次出现时刻                │
│ ├─ lib/patrol.js     每分钟巡检（ctx.timer.interval）：到期触发  │
│ │                    提醒、逾期升级（P0升格+重复提醒）、周期任务  │
│ │                    下一实例生成、每日快照触发 —— 全本地零模型   │
│ ├─ REST API  /api/local/task-hub/*（vault-browser 信任模型：     │
│ │            自定义头 + 回环地址 + same-origin）                 │
│ ├─ Agent 工具 ctx.tools.register：task_add / task_update /     │
│ │            task_list / task_done / task_projects(action)     │
│ └─ 本地命令 ctx.commands.register：/t /done /due（零 token）    │
├────────────────────────── DSH Web Client ──────────────────────┤
│ client.js  window.__ModuleLoader__.load                        │
│ ├─ main 面板（key:'task-hub'）：看板页 React 组件                │
│ │   视图①按状态分列（经典看板，项目过滤）                        │
│ │   视图②按项目分列（每项目一列，状态过滤）                      │
│ │   视图③聚合：今天/本周所有项目 doing（跨项目）                 │
│ │   视图④日程：按天时间轴（逾期 + 今天起 7 天 + 无截止）          │
│ │   右上「＋ 新任务」= 手动入口（task_add 的表单版）             │
│ │   卡片：标题+项目色点+优先级+截止倒计时+waiting_on/blocked 链   │
│ │   unverified 卡片灰色虚线框；拖拽改状态                        │
│ ├─ sidebar.panellist 图标（id:'task-hub'，徽标=今日到期数）      │
│ ├─ shell.overlay 提醒浮层（巡检到点 → 页内 toast，自动消失）     │
│ └─ 数据：fetch REST API（同源）；打开面板/60s 拉增量             │
└────────────────────────────────────────────────────────────────┘
```

架构依据（已核实）：
- 页面注册 = `ctx.slots.inject('main', …)` + `slots.register({name:'main', key, locale, …}, Page)` +
  `ctx.slots.inject('sidebar.panellist', …)`（源码：dsh-client-ui-plugin-manager/src/client/index.ts L129-169）
- React 取自浏览器模块表 `require('react')`，不重复安装（ui-plugin.md）
- 主题令牌 `--dsw-alias-*`；中文走 `ctx.locale.register`（practices.md / vault-browser 范本）
- 巡检挂 `ctx.timer.interval`（Host 服务目录 timer 服务；practices.md：timer 属本地效果不调模型）
- 提醒不投 schedule 服务（投递会唤起会话烧 token，违反验收 #8）；DSH 内通知 = 徽标 + 页内浮层

## 5. 目录结构

```
dsh-task-hub\
├── package.json          # dsh-task-hub；dsh.bundle.patch + dsh.client(platform:web)
├── cordis.patch.yml      # - insert: id: dsh-task-hub, config: { dataDir: ... }
├── index.js              # Host apply：装配 store/api/tools/commands/patrol
├── lib\
│   ├── store.js          # TaskStore（原子写/快照/mtime 合并）+ 数据校验
│   ├── timeparse.js      # 中文时间解析纯函数
│   ├── recurrence.js     # 周期规则解析与 next()
│   ├── patrol.js         # 巡检规则（提醒/升级/周期生成/快照）
│   └── api.js            # REST 路由（信任检查 + JSON 收发）
├── client.js             # client 模块：main 页 + 侧栏图标 + overlay 提醒
├── locale\zh.json        # meta.title/description + UI 文案
├── locale\en.json
├── icon.svg
├── docs\DETAIL.md        # 插件详情页
├── docs\DESIGN.md        # 本文档
└── test\
    ├── store.test.js         # 原子写/崩溃恢复/快照/mtime 合并
    ├── statemachine.test.js  # 状态流转/unverified/依赖解锁
    ├── timeparse.test.js     # 中文时间解析
    ├── recurrence.test.js    # 周期任务 next/勾掉重生
    └── views.test.js         # 多项目去重视图/聚合视图
```

- 依赖：无运行时依赖（纯 Node 内置模块；不 import `@deepseek-ai/schemastery`，见 index.js CONFIG_DEFAULTS 注释）
- Config（cordis.patch.yml 可覆盖）：`dataDir`（默认 `~/.dsh-task-hub`）、`remindLeadMin`（默认 60）、`backupKeepDays`（默认 30）、`patrolIntervalSec`（默认 60）

## 6. 需求覆盖对照（P0）

| P0 需求 | 落点 |
|---|---|
| 1 状态机 | store.js + statemachine.test.js（六态含 waiting/blocked/unverified） |
| 2 多项目归属 | task.projects[] 同一实体；视图按 project 过滤投影（一处完成处处同步=同一对象） |
| 3 项目空间 | project 实体 + 三内置分类 + task_projects 工具增删 |
| 4 看板视图 | client.js 四视图（按状态 / 按项目 / 聚合 / 日程按天） |
| 5 对话式添加 | task_add 工具内调 timeparse；缺信息默认值（只给时间→今天/已过→明天）；面板「＋ 新任务」为同工具的表单版 |
| 6 提醒+逾期升级 | patrol.js：到期 toast+徽标；逾期 → priority 升一格 + 提醒重复间隔缩短 |
| 7 周期任务 | recurrence.js + done 时生成下一实例 |
| 8 验收判据 | acceptance 字段 + unverified 态 + 面板视觉区分 |
| 9 优先级/截止/依赖 | 字段 + 看板排序 + blocked 链 |
| 10 来源追溯 | source 字段（chat 自动填会话 ID；采集填 inbox 文件名 / 网页名） |
| 11 跨机共享 | 共享目录 tasks.json + mtime 合并 + 每日快照@机器标识 |
| 12 采集入口 | ①DSH 对话/手动 + ④经验模板实现；②任务笔记目录 + ③每日清单（均为本地 markdown，配置路径后启用），采集一律先出候选清单、确认后入库 |

阶段 1：数据层 + 五个 `task_*` 工具 + 四视图面板 + 安装实测（验收 1–6）。
阶段 2：两条文件源采集（任务笔记目录、每日清单文件）+ 候选清单 + `parent` 子任务。
阶段 3：双向回写（`status: done` / `completedDate` / `- [x]`）+ 冲突仲裁 + 提醒升级与周期边界调优。
阶段 4：分析报表 + 经验沉淀联动（`templates.json` 三路来源、新建项目建议清单）+ 工时。

## 7. 验收标准映射（提示词 §10）

| # | 验收 | 验证方式 |
|---|---|---|
| 1 | 安装激活 | install_bundle 后核对 bundles 数组 + 完全重启 + 侧栏出现图标 |
| 2 | 自然语言解析 | 对话实测 + timeparse.test.js 固定用例 |
| 3 | 多项目同步 | views.test.js + UI 实测 |
| 4 | 无证据→unverified | statemachine.test.js + UI 实测 |
| 5 | 周期重生 | recurrence.test.js + UI 勾选实测 |
| 6 | 崩溃无损 | store.test.js：写中间态 kill 模拟（tmp 残留时主文件完好） |
| 7 | 跨机可见 | A 改 → 共享文件 mtime 变 → B 侧 mtime 合并重载（B 机事后人工验证） |
| 8 | 零 token 空闲 | 巡检纯本地；验收=代码路径审查无模型调用 + 会话无新增事件 |

## 8. 已知风险

1. Windows 上 `rename` 覆盖已存在文件的原子性有限 → 实现采用「写 tmp → `copyFile` 到目标 → `unlink` tmp」+ 快照兜底，以测试 #6 实证
2. `main`/`sidebar.panellist` 插槽注册选项以 0.2.2-rc 运行时为准；实现时先 cordis_inspect 复核（已读 plugin-manager 源码，偏差风险低）
3. 拖拽看板在触屏/窄屏的可用性 → MVP 提供按钮改状态兜底
4. 共享目录断连（电脑离线）→ 本地缓存最后快照继续可读可写，恢复连接后 mtime 合并提示
