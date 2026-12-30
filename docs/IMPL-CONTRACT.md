# dsh-task-hub 阶段 1 实现契约（IMPL-CONTRACT）

> 目标：把 `docs/DESIGN.md` 落成可安装的 DSH bundle 插件（`dsh-task-hub`）。
> 规则：**API 形状以本机 DSH 源码为准，不许猜**。必读参考（DSH 安装目录 `node_modules\@deepseek-ai\` 下）：
> - `dsh-agent-preset\skills\dsh-doc\references\{plugin-development,host-plugin,ui-plugin,practices}.md`
> - `dsh-agent-preset\skills\dsh-doc\templates\decoration\{package.json,cordis.patch.yml,client.js}`
> - `dsh-tool-todo\src\index.ts`（工具注册形状）、`dsh-client-ui-plugin-manager\src\client\index.ts`（main 页 + 侧栏图标注册）、`dsh-client-ui-sidebar\src\client\index.ts`（panellist 契约）
> - 现成外部插件范本：vault-browser / dsh-synapse 的 `{package.json,cordis.patch.yml,index.js,client.js}`

## 1. 交付物

```
dsh-task-hub\
├── package.json          # dsh-task-hub；dsh.bundle.patch + dsh.client；engines.dsh: ">=0.2.2-rc.1 <0.3.0"
├── cordis.patch.yml      # insert: id: dsh-task-hub, config: { dataDir, remindLeadMin, backupKeepDays, patrolIntervalSec }
├── index.js              # Host：apply(ctx, config)，inject: ['webServer','tools','commands','timer']
├── lib\store.js          # TaskStore：加载/原子写/每日快照/mtime 合并/CRUD/导入
├── lib\timeparse.js      # 中文时间解析（纯函数）
├── lib\recurrence.js     # every 规则 → 下一次出现
├── lib\patrol.js         # 每分钟巡检：提醒/逾期升级/周期生成/快照
├── lib\collect.js        # 两条文件源采集：任务笔记目录 + 每日清单（含 parent 子任务、external_key）
├── lib\api.js            # REST 路由（信任检查：自定义头 + 回环地址 + same-origin）
├── client.js             # 浏览器模块：main 面板四视图 + sidebar.panellist 图标（徽标）+ 页内 toast
├── locale\zh.json / en.json
├── icon.svg
├── docs\DETAIL.md        # 插件详情页（阶段 1 末补）
└── test\*.test.js        # node:test，见 §7
```

## 2. 数据模型（唯一真相）

`tasks.json`：`{ meta:{schema:1,seq,updated_at,updated_by}, projects[], tasks[] }`，落地目录默认
`~/.dsh-task-hub/`（`dataDir` 可覆盖；目录不存在则创建）。

- `project`：`{id:'p1',name:'工作/alpha',kind:'company-project|company-misc|personal',status:'active|archived',deadline,color,created_at,notes,iteration,template_source}`；初始不预建项目（空列表），用户自建
- `task`：DESIGN §3.4 全字段 + `parent`（子任务挂父 id）+ `external_key`（幂等键）
- 状态机：`todo|doing|waiting|blocked|unverified|done`；`done` 需 `acceptance.evidence` 非空，否则落 `unverified`
- 项目归属：frontmatter `projects` / 项目名尾段匹配 → 对应项目；「所有项目/跨项目/通用」类 → 杂项项目 + `tags:['跨项目']`；拿不到 → 第一个项目

## 3. REST（Client ↔ Host，同源）

统一前缀 `/api/local/task-hub`，全部 **POST/GET + JSON**，必须带请求头 `x-task-hub: 1`；Host 侧校验：`remoteAddress` 回环 + `sec-fetch-site: same-origin`（照抄 vault-browser 的 trust 检查）。

| 方法 | 路径 | 入参 | 出参 |
|---|---|---|---|
| GET | `/state` | — | `{meta,projects,tasks,today:{due,overdue,doing}}`（客户端全量重绘用，首屏一次） |
| POST | `/task` | `{title,projects[],priority,due,status,acceptance,waiting_on,depends,parent,every,tags,source}` | `{ok,task}`（= `task_add`；`id`/`created_at` 由 Host 生成） |
| POST | `/task/update` | `{id,patch}` | `{ok,task}`（= `task_update`） |
| POST | `/task/complete` | `{id,evidence}` | `{ok,task,spawned,unlocked}`（= `task_done`） |
| GET | `/candidates` | `?source=all\|notes\|daily` | `{ok,candidates[]}`（采集候选，不入库） |
| POST | `/candidates/commit` | `{keys[],source}` | `{ok,created[]}`（勾选后批量入库） |
| GET | `/patrol` | — | `{ok,alerts[]}`（客户端 60s 轮询；也用于首屏 toast） |

约定：所有响应 `{ok:true,...}` 或 `{ok:false,error}`（HTTP 200 即可，客户端按 ok 判断）。

## 4. Agent 工具（对话里用）

名字固定：`task_add` / `task_update` / `task_list` / `task_done` / `task_projects`。
- `task_add(title, due?, priority?, projects?, waiting_on?, every?, acceptance?, depends?, parent?)`：内部调 `timeparse` 解析 `due/every` 的中文原文；缺项目 → 按 §2 规则；返回 `{id,title,status,projects,due}`。
- `task_list(filter?)`：`filter` 支持 `status|project|due:today|overdue|limit`，按优先级+due 排序。
- `task_done(id, evidence?)`：无 evidence → `unverified`；周期任务 → 生成下一实例。
- `task_update(id, patch)`：状态流转校验（waiting 必填 `waiting_on`；blocked 由 depends 自动维护）。
- `task_projects(action:'list'|'add'|'update'|'archive', ...)`。
描述里写清"何时用"，参数用 schemastery 或参照 `dsh-tool-todo` 的写法。

## 5. 本地命令（零 token）

`/t [today|overdue|<项目>]`、`/done <id> [证据]`、`/due <id> <时间原文>` —— 直接读写 store，不经模型。

## 6. Client（面板）

- 注册：`main` 键控槽 `key:'task-hub'`（整页 React 组件）+ `sidebar.panellist` `id:'task-hub'` 图标（徽标=今日到期/逾期数）。
- 视图：① 按状态（六列，可拖拽改状态）② 按项目（列=项目，头部 deadline 倒计时）③ 聚合（逾期/今天/进行中/本周）④ 日程（逾期 + 今天起 7 天 + 无截止）；工具栏 `＋ 新任务`；卡片点开右侧详情抽屉（完成带证据/无证据、补证据、设等待、加笔记）。
- 视觉：只用主题令牌 `--dsw-alias-*`（间距/圆角/前景/边框），**unverified 卡片必须与 done 视觉强区分**（灰色虚线框 + 「未验收」角标）。
- 数据：首屏 `GET /state`，之后 60s 轮询 `/patrol`；操作走 REST，成功后本地重绘（不做乐观更新）。
- 文案：中文；`ctx.locale.register(ns, {zh,en})`。

## 7. 测试（node:test，必须真跑）

`store.test.js`（原子写/快照/崩溃残留/mtime 合并）、`statemachine.test.js`（六态流转/unverified/依赖解锁/周期重生）、`timeparse.test.js`（周五18点/30分钟后/下周二前/工作日18点/每周一三五/今天已过→明天）、`recurrence.test.js`、`collect.test.js`（任务笔记与每日清单只读解析，禁止写回）、`views.test.js`（多项目投影/聚合/日程分桶）。
测试用临时目录（`os.tmpdir()/task-hub-test-*`），**不许碰真实数据目录**。

## 8. 验收（阶段 1 交付时给四字段回执）

`node --test` 全绿；`plugin_manager install_bundle` 后 profile 的 bundles 数组含 `dsh-task-hub`；完全重启 DSH 后侧栏出现图标、面板四视图可点、新建任务落盘到 `tasks.json`、`/t` 命令有输出、闲置 5 分钟无新增会话事件（零 token）。
