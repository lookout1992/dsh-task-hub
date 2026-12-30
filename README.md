# dsh-task-hub · 任务中枢

[DSH（DeepSeek Harness）](https://github.com/deepseek-ai/deepseek-harness) 的任务看板插件：把任务数据放在本地或 NAS 的一个 `tasks.json` 上，提供对话工具、本地斜杠命令、零 token 提醒巡检和一个多视图面板。

## 功能

- **任务看板**：六态生命周期（todo/doing/waiting/blocked/waiting/unverified/done）、多项目归属、优先级、截止、依赖、子任务；面板支持按状态/按项目/聚合/日程/时间轴/周报六种视图，拖拽改状态，图片附件。
- **验收红线**：没有证据（文件+行号、命令+输出）的完成只能停在 `unverified`；补证据才转 `done`。
- **零 token 提醒巡逻**：每分钟的本地巡检做四件事——到期提醒、逾期升级（P2→P1→P0，重复提醒间隔 60→30→15 分钟）、周期任务补生、每日快照。全程不调用任何模型。
- **周期任务**：`every` 规则（每天、工作日18点、每周一三五、每月5号），完成时自动生成下一实例，崩溃后巡检兜底补生。
- **中文时间解析**：`周五18点`、`明天`、`30分钟后`、`下周二前`、`工作日18点` 直接作为 due/every 输入。
- **markdown 任务入口**：配置任务笔记目录（一文件一任务，frontmatter 字段）与每日清单文件（滚动 `- [ ]` 列表，TAB 缩进子项）两个源；采集只产候选清单，勾选才入库；完成的任务可回写源文件（`status: done` / `- [x]`）。
- **搜索与重复检测**：面板即时关键词搜索（多词 AND 匹配）；跨文件同名/相似任务的疑似重复清单，保留一条、另一条自动关闭。
- **周报**：近 N 周完成/新增/逾期/未完成统计与项目分布，可导出 markdown。
- **经验模板**：新建项目时按分类聚合模板与历史任务，生成建议清单一键入库。

## 安装

前提：已安装 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`engines.dsh >=0.2.2-rc.1`）。

```powershell
git clone https://github.com/lookout1992/dsh-task-hub.git <你的插件目录>\dsh-task-hub
```

然后在 DSH 的 **Plugins > Add plugin** 中选择该目录安装（写入 profile 的 bundles）。完全重启 DSH 后侧栏出现「任务中枢」图标。

本插件**不依赖任何技能**，也无需复制 skills；`node --test test/`（Node 22）可跑通全部测试，无任何 npm 依赖。

## 配置

配置在 `cordis.patch.yml`（安装后按需修改，每一项都有注释）：

| 键 | 用途 | 默认 |
|---|---|---|
| `dataDir` | 数据目录（tasks.json / 模板 / 快照所在） | `~/.dsh-task-hub`；指向 NAS/网盘目录即可多机共享 |
| `me` | 「我」的标记：assignee 含它算自己的任务 | `me`（建议改成自己的名字） |
| `taskNotesDir` / `dailyFile` | markdown 采集两个源的路径 | 空（未配置则不扫） |
| `skillsDir` / `methodologyDirs` 等 | 经验模板扫描根（只读） | 空（禁用） |
| `quickAddHelper` | Windows 全局热键助手（Ctrl+Alt+N 唤起新任务） | `false` |
| `remindLeadMin` / `backupKeepDays` / `patrolIntervalSec` / `reportWeeks` / `duplicateLimit` | 巡检与报表参数 | 60 / 30 / 60 / 4 / 50 |

## 使用

- **对话**：`task_add`（中文时间原文直接给 due/every）、`task_update`、`task_list`、`task_done`（带证据落 done，不带落 unverified）、`task_projects`。
- **本地命令（零 token）**：`/t [today|overdue|all|<项目>]`、`/done <id> [证据]`、`/due <id> <时间原文>`、`/proj add|suggest`。
- **面板**：侧栏图标打开；徽标 = 今日到期/逾期数。

## 架构

```
index.js   Host 装配：store / REST API / 工具 / 命令 / 巡检
lib\       store.js（tasks.json 唯一写入点：原子写+每日快照+mtime 合并）
           api.js（/api/local/task-hub/* REST，回环+同源信任检查）
           patrol.js（零 token 巡检） recurrence.js（周期规则）
           timeparse.js（中文时间解析） collect.js / writeback.js（markdown 采集与回写）
           search.js（本地搜索） duplicates.js（跨文件重复检测）
           report.js（周报） projects.js + templates-scan.js（项目建议与经验模板）
           hotkey.js（Windows 热键助手启动器）
client.js  面板（React，无外部依赖）
helper\    QuickAddHotkey.cs（可选热键助手源码）
test\      node:test（169 项）
docs\      DESIGN.md（设计文档）IMPL-CONTRACT.md（实现契约）
```

设计要点见 [docs/DESIGN.md](docs/DESIGN.md)。

### Windows 快捷键助手（可选）

`helper/QuickAddHotkey.cs` 是一个小工具：全局 Ctrl+Alt+N → 聚焦 DSH 窗口 → 打开新任务抽屉。默认不启用；想用的话用 .NET 的 csc 编译一次：

```powershell
csc /target:winexe /out:helper\QuickAddHotkey.exe helper\QuickAddHotkey.cs
```

然后在配置里设 `quickAddHelper: true`。exe 不随仓库分发（.gitignore 已排除）。

## 已知限制

- **Windows 实测**：原子写（tmp→copyFile→unlink）、每日快照、mtime 合并均在 Windows + Node 22 上验证；其他平台未系统测试（逻辑跨平台，路径分隔符已处理）。
- 多机共享依赖文件系统的 mtime 粒度（FAT/某些 NAS 时钟较粗，测试中用强制 mtime 验证过合并路径）。
- 采集源只读扫描，回写仅限笔记的三个字段与清单的复选框，不改排版；外部手改通过候选清单仲裁，不静默覆盖。
- REST 面板只绑回环地址（本机浏览器信任头 + same-origin），不对外网开放。

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
