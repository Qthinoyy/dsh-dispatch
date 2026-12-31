# 更新记录

## 0.7.11

- **说明同步（无功能变更）**：同步所有用户可见的「说明」文本到 0.7.10 的实现——插件页 `locale/en.json`、`locale/zh.json` 的 `meta.description` 补上可复用能力库（自愈自成长）、分发者轻量协调守卫、主动压缩；市场条目 `data/plugins/Qthinoyy__dsh-dispatch.yml` 的中英文 `description` 同步更新（PR #28450 内更新）；`README.md`/`docs/INTERNAL-TEST.md` 的安装版本指向 0.7.11。
- **测试**：无代码/测试变更，518 项仍全过；解包复跑通过。

## 0.7.10

- **主动压缩（分发者）**：新增 `lib/compact.js` 纯策略与宿主接线。分发模式开启的会话在 `turn/end` 后，若 `ctx.tokenMeter.contextPressure()` 的 `pressureTokens/contextWindow` ≥ `compactRatio`（默认 0.6，0.2–0.95），在 agent 空闲时调用 `ctx.compaction.compactNow(agent, signal)` 折掉较早历史；忙碌自动重试（400ms/1500ms/3000ms，最多 3 次），同会话按 `compactCooldownSeconds`（默认 60）冷却，120 秒超时，失败/缺服务静默；不改变 state、队列与 collect。
- **空闲分支续派前压缩**：`dispatch_send` 重开已结算分支时，在入队续派 prompt 前按同一阈值压缩其旧历史（`runMaintenance` 维护期内 prompt 排队并在压缩完成后自动唤醒）；压缩失败/超时照常续派。
- **任务包上下文纪律**：任务包新增「## 上下文纪律」（中间产物/结论写盘、不要把整份日志贴进对话、遇到压缩摘要以 `task.md`/`result.json`/磁盘为准、完成即写结果并回执）；POLICY 增加分发者主动收口与运行中分支收敛提醒。
- **配置/可见**：新增 `proactiveCompact`（默认 `auto`；`off` 只关两处自动压缩）、`compactRatio`（0.6）、`compactCooldownSeconds`（60）；`/dispatch status` 显示主动压缩开关与阈值。压缩只减小模型上下文、不删事件日志；运行中分支由 DSH 自带压力压缩处理。
- **测试**：新增 `scripts/verify-compact.mjs` 23 项（纯策略 5 + 宿主接线 18）；`verify-model` 120→121；全量 smoke 10 / model 121 / skills 38 / lead-guard 12 / compact 23 / host 101 / queue 51 / bridge 47 / resilience 115 = **518** 全过；解包复跑通过。
- **文档/发布**：README/DETAIL/DESIGN/INTERNAL-TEST/CHANGELOG 同步 0.7.10 与 518 项；package description 更新（含 proactive compaction，≤200 字符）；dist 内部测试说明同步。

## 0.7.9

> 分发者轻量协调守卫（lead guard）：把“分发者只做拆解/派发/改派/收集/汇报，重读/跑命令/审计交给分支或子代理”做成默认 POLICY 强建议 + 可配置的硬拦截。

- **POLICY 强建议**：分发开启时明确要求——不要把主会话当执行工人；重读文件、反复跑 shell/构建/测试/项目审计交给分支或 subagent/subagent_fork；dispatch_wait 用长 timeout、少次调用，避免高频轮询 dispatch_status/dispatch_collect；历史已很长的分发者应新开主会话继续（能力库 skills.json 随 workspace 保留）。
- **默认硬守卫 `leadGuard: 'block'`**：新增 `lib/lead-guard.js`，通过 DSH `ctx.tools.guard` 在派发前同步检查。仅当分发模式开启（`state.modes[agent.id] === true`）且本会话名下存在 running/queued 派发分支，拦截主会话重活工具 `ops_bash`、`ops_inspect_local_file`、`ops_grep`、`ops_glob`、`bash`、`pwsh`、`terminal_send`、`read`、`read_file`、`grep`、`glob`；拒绝原因列出活跃分支（最多 4 个），提示用 dispatch_spawn/dispatch_send 或 subagent/subagent_fork 委派，或先 `/dispatch off` 直接做（完成后 `/dispatch on`）。
- **放行范围**：`dispatch_*`、`subagent`/`subagent_fork`/`send_message`、`apply_patch`/`edit`/`write`/`present`、其它会话/分支/子代理、分发者名下无活跃分支时、以及 `/dispatch off`；异常状态不误拦；旧版 DSH 无 `ctx.tools.guard` 时退回 POLICY 建议。守卫只读状态、不改 state、不占分支名额。
- **配置**：新增 `leadGuard: 'block'`（默认）/ `'off'`（只关闭硬拦截，POLICY 建议仍生效）；README 默认配置示例已同步。
- **测试**：新增 `scripts/verify-lead-guard.mjs` 12 项（配置开关、活跃分支判定、全部重活工具拦截、dispatch/subagent/编辑放行、非分发者/无活跃分支/异常输入不误拦）；`verify-host` 99→101（默认注册守卫、ops_bash 被拦、dispatch/subagent/apply_patch/分支放行）；smoke 10 / model 120 / skills 38 / lead-guard 12 / host 101 / queue 51 / bridge 47 / resilience 115 = **494** 全过。
- **文档/发布**：README/DETAIL/DESIGN/INTERNAL-TEST/CHANGELOG 同步 0.7.9 与 494 项；package description 更新（含 lead guard，≤200 字符）；dist 内部测试说明同步。

## 0.7.8

> 自愈自成长：分支完成后主动上报可复用能力 → 插件收进本地能力库 → 后续同工作区任务按相关性自动复用，减少重复读文件/重复验证/重复审计，降低重复 token 消耗。

- **结果契约新增 `skills`**：任务包要求/鼓励每个分支在 `result.json` 中上报 0–3 条可复用能力（`name/kind/summary/when/path?/tags?/evidence?`，`kind` ∈ method|skill|script|template|pitfall|check；也接受字符串按 method）；`path` 必须是任务目录内确实存在的可复用脚本/模板相对路径；无效条目被忽略，不影响结果有效性。`skillsEnabled:false` 时连字段/说明/注入一起关闭。
- **collect 自动收获（自愈）**：新增 `lib/skills.js`；`dispatch_collect` 写报告时只收获 done 且目标未改向分支的 `skills`；校验名称/文本/标签/路径（越界/不存在/绝对路径/超 2MiB 丢弃 path 保留方法）；同名大小写不敏感原地更新并刷新来源/时间（自愈覆盖），重复 collect 幂等；坏条目只计 `skipped` 绝不使 collect 失败；默认每 scope 200 条、TTL 90 天；写入 `$DSH_HOME/storages/dsh-dispatch/skills.json`，scope 优先 workspaceId/groupWorkspaceId，否则真实 cwd；损坏/超大 ledger 自动改名 `.corrupt-<时间戳>` 后重建（自愈），临时文件+rename 落盘。
- **按需注入（提效）**：`startBranchTask` 给新分支构建任务包时，按该支 `title+goal+acceptance` 与能力库（同 scope）做英文 token + 中文 bigram 相关性匹配，仅命中项参与排序（同 cwd 略加权），最多注入 `skillsMaxInject` 条（默认 5、上限 12）到「## 可复用能力」小节，含 kind/name/summary/when 与校验过的 artifact 绝对路径；不相关/库为空时不注入零额外文本；提示明确“先核对适用性、不适用忽略、不复述清单”。被注入条目 `uses++`，供查看与保留排序。
- **可观测/配置**：`dispatch_collect` 返回 `skills`（enabled/harvested/added/updated/unchanged/skipped/scope_total/saved/learned/error?），摘要仅在有收获时追加“可复用技能 +A/更新 U（库 N 条）”；`REPORT.md` 新增「## 可复用能力」；`/dispatch skills [关键词]` 查看当前工作区能力库；新配置 `skillsEnabled`（默认 true）、`skillsMaxInject`（5）、`skillsMaxPerScope`（200）、`skillsTtlDays`（90）；不联网、不自动执行/安装能力、不替代验证；已有批次不回溯变动（下次 collect 时按其 result.skills 自然收获）。
- **测试**：新增 `scripts/verify-skills.mjs` 38 项（scope/规范化/路径越界/收获条件/同名更新/TTL/上限/相关性/cwd 加权/uses/损坏自愈/持久化）；`verify-model` 114→120（任务包 skills 契约与能力注入、REPORT 能力节）；`verify-host` 89→99（collect 收获与幂等、下一分支任务包注入及路径、uses、/dispatch skills 命令）；smoke 10 / model 119 / skills 38 / host 99 / queue 51 / bridge 47 / resilience 115 = **480** 全过。
- **文档**：README/DETAIL/DESIGN/INTERNAL-TEST/CHANGELOG 同步 0.7.8 与 480 项；package description 加入 self-growth skills（185 字符 ≤200）；dist 内部测试说明同步。

## 0.7.7

> 修复：DSH 0.4 下 `dispatch_spawn` 以 workspace 子目录作为 `cwd` 时，分支会话落入侧栏「未分组」。

- **原因**：DSH 0.4 侧栏按 Workspace 记账分组；`session.create` 的 `workspaceId` 与 `cwd` 不能同时传，`workspaceId` 会把 cwd 固定为 workspace 默认环境主目录。`workspaceRegistry.resolveByPath(cwd)` 只做精确目录匹配；当批次 `cwd` 是 workspace 根目录的子目录（如 workspace `D:\agentWork`、`cwd = D:\agentWork\zpred3_red_re`）时解析不到 workspace，旧代码退回 `session.create({ cwd })`，会话不带 workspace 归属 → 「未分组」。
- **修复**：新增 `findAncestorWorkspace(registry, cwd, callerId)`：精确匹配失败后遍历 `workspaceRegistry.list()`，用 `environments.mainDirectory(ws.defaultEnvironmentId)` 判断包含关系，优先 `resolveBySession(callerId)` 的调用者 workspace，否则取最深祖先；命中时批次记录 `groupWorkspaceId`。分支仍以 `cwd` 创建（保留子目录工作目录），创建后经 `attachBranchToWorkspace` 调 `workspace.attachSession(sessionId)` 挂入对应 workspace；精确等于 workspace 根目录仍走 `workspaceId`，不重复挂载。
- **稳健性**：无该接口的旧版 DSH（0.3 等）、无祖先 workspace、workspace 已删或 `attachSession` 抛错均静默退回原 cwd-only 行为（best-effort，绝不阻断分支）；旧批次中尚未启动的排队分支在同一规则下补挂；已创建的会话不回溯移动（当前正在跑的分支保持原样）。
- **测试**：`verify-host` 85→89（新增：子目录 cwd 以 cwd-only 创建并 attach 到包含它的 workspace；批次保存 `groupWorkspaceId`；精确根目录仍走 workspaceId 且不重复 attach；attach 失败不阻断分支）；smoke 10 / model 114 / host 89 / queue 51 / bridge 47 / resilience 115 = **426** 全过。
- **兼容验证**：按 DSH 0.4.0-rc.1 源码核对（`dsh-workspace` 的 `attachSession` 只把 sessionId 加入 workspace 记账；`session.create` 的 `workspaceId`/`cwd` 互斥且 `workspaceId` 会把 cwd 固定为 workspace 主目录），并由 fake-host 回归覆盖；本机 desktop profile 的安装/热加载在当前运行批次结束后进行，不打断已有任务。

## 0.7.6

> 版本范围校正：按用户要求把 DSH 兼容上界统一放宽到 `<5.0.0-0`，覆盖 0.4.x 起的 5.0 之前版本；运行时代码不变。

- **兼容范围**：`engines.dsh` 从 `^0.3.0-rc.1 || >=0.4.0-rc.1 <0.5.0-0` 统一为 `>=0.3.0-rc.1 <5.0.0-0`。保留对 `0.3.0-rc.1` / `0.3.0` 的历史支持，同时允许 `0.4.0-rc.1` 及 5.0.0 之前各版本加载；`5.0.0-0` 仍被拒绝。DSH 用 `semver.satisfies(version, range, { includePrerelease: true })` 校验，`0.4.0-rc.1` 已由真实 Host 验证。
- **低/高版本兼容**：运行时代码没有硬编码 0.4 专属入口；`sessionController.resolveAgent` 同时兼容旧的抛错/直返路径与 0.4 的 `{ agent } | { error }` 返回，`workspaceRegistry.resolveByPath/archiveSession`、`permissionPresets.set`、`agentTeams.setEnabled` 等通过可选服务调用，旧 Host 缺服务时保持 fail-closed 降级。0.4.0-rc.1 真实 Host 全链路（看板 API、`dispatch_mode/spawn/wait/collect`、分支会话）已实测通过；0.3.x 由原有测试与既有发布支持。
- **测试**：自动化 `10 / 114 / 85 / 51 / 47 / 115 = 422` 项全过；semver 范围校验 `0.3.0-rc.1`、`0.3.0`、`0.4.0-rc.1`、`4.9.9` 为 true，`5.0.0-0`、`5.0.0` 为 false。

## 0.7.5

> DSH 0.4.0-rc.1 兼容性更新：版本声明扩展 + 真实 0.4 宿主全链路验收，运行时代码无需改动。

- **兼容范围**：`engines.dsh` 从 `^0.3.0-rc.1` 扩为 `^0.3.0-rc.1 || >=0.4.0-rc.1 <0.5.0-0`，保留既有 0.3 支持，并允许 DSH 0.4.0-rc.1 加载本插件。
- **真实宿主验收（DSH 0.4.0-rc.1）**：在隔离 profile 中加载本插件，确认侧栏「贪心包工头任务看板」与 `GET /api/dispatch-board.data` 正常；用真实模型跑通 `dispatch_mode → dispatch_spawn → dispatch_wait → dispatch_collect` 全链路，成功创建独立分支会话、传递权限、等待 b1 结算、读取 `result.json` 并生成 `REPORT.md`。0.4 的 `sessionController.resolveAgent` 返回 `{ agent } | { error }`、`SessionState`、`workspaceRegistry.resolveByPath/archiveSession`、`permissionPresets.set`、`agentTeams.setEnabled` 等现有调用均兼容。
- **测试**：既有自动化测试 `smoke 10 / verify-model 114 / verify-host 85 / verify-queue 51 / verify-bridge 47 / verify-resilience 115 = 422` 全过；另在真实 DSH 0.4.0-rc.1 Web profile 完成上述端到端冒烟。

## 0.7.4

> 0.7.3 审计的 5 个低优先项 + 新观察中的低风险部分；不改队列/审批主语义（L4/L6 为窄窗口修正）。

- **计数同源**：抽取 `countRows(rows)`，`buildReport`、`dispatch_collect.counts`、`REPORT.md`「结果统计」、`notifySettled` 回流摘要共用；回流改为逐支 `readRow` 后计数，不再与 collect 口径漂移（aborted/blocked+done、非法 JSON 等）。
- **runtime-downgrade 文案**：改为“运行时未正常结束（hung/unknown/stalled/aborted/blocked）、仍在运行或结果已过时，已按部分完成计”（failed 已排除，不再写“运行时报错”）；`needs-approval+done` 保持按结果文件计 done，写入已知低优先语义。
- **超时配置**：`approvalTimeoutSeconds` 有限化并夹取 **0.05–604800 秒**（7 天）；非法/0/NaN/Infinity 回退 900；`approvalTimeoutMs()` 取整；提示文案按实际值（<1 秒显示毫秒），不再出现 -1/0 秒或 Node TimeoutOverflowWarning。
- **approvals 畸形数据**：sweep 对顶层非 plain-object 的 `approvals`（数组/null/字符串）写回 `{}`；看板 pending 只取 plain object，不显示幽灵审批；单条 null/数组记录仍 refused。
- **看板 open**：`boardData.result.open` 改用 `openItemsOf()`（字符串计 1、空白忽略）。
- **L4 续派顺序**：每 session 一条 `sendChains`；重开 drain 先把全部 `pendingSends` 入链再并行等待；`dispatch_send` 直投走同一链，drain 期间新消息排在已入链消息之后。
- **L6 失败回滚**：`dispatch_send` running 路径快照 `status/summarySent/summaryAttempts/startedAt`，prompt 失败还原；`dispatch_cancel` 失败还原批次摘要字段。
- **`cards.record` 异步拒绝**：`Promise.resolve(cards.record(...)).catch(() => {})`，同步 throw 仍 catch。
- **文档全量校订**：README/DETAIL/DESIGN/INTERNAL-TEST/CHANGELOG 按实现逐项核对并更新 0.7.4；修正历史版本误写（INTERNAL-TEST 子代理 ≤2 建议取消是 0.7.1，不是 0.7.2）、DETAIL collect 返回字段、ownership 动作列表补 `wait`、client 注释路径补前导 `/`、README 正常超时/重载 sweep 语义、补单实例 L3/裁剪 L2/子代理计数 L9 已知限制；package description 更新为当前能力（194 字符 ≤200）；locale 描述核对无过时。
- **测试**：`verify-resilience` 103→115（K4 approvals 数组归一与看板、K5 字符串 open、L4 FIFO gate、L6 失败回滚、lossless-JSON 输出卫生）；smoke 10 / model 114 / host 85 / queue 51 / bridge 47 / resilience 115 = **422** 全过。

## 0.7.3

- **真实宿主验证修正（durable done 优先）**：0.7.2 发布后在本机真实批次 `d-0b2fc7b01eb2` 上验证时发现：批次已收集（分支 `settled/done`）后，若该分支会话又因晚到活动处于运行态（晚到消息/子代理通知/有人点进去续写），`readRow` 只在窗口不可读/未知时才把 done 归 `idle`，于是 `dispatch_status` 显示 `running`、`dispatch_collect` 报 `still-running` 并把已交付的 done 降级为 partial——与看板（按 state settled 计数）和 durable outcome 矛盾。修复：`entry.state==='settled' && entry.outcome==='done` 时 `effectiveStatus` 一律 `idle`；晚到会话活动不再翻转已完成批次。
- **测试**：`verify-resilience` 101→103：新增 K5（settled done + fake 会话重新活跃 + 新 tool/call → status idle/done；collect 无 still-running、counts.done=1/partial=0）；合计 smoke 10 / model 114 / host 85 / queue 51 / bridge 47 / resilience 103 = **410** 全过。
- **文档/发布**：README/DETAIL/DESIGN/INTERNAL-TEST/CHANGELOG 同步 0.7.3；npm `@ouyangqiusheng/dsh-dispatch@0.7.3`、GitHub Release `v0.7.3`、市场 PR #24236 条目 tarball 指向 v0.7.3。

## 0.7.2

> 独立多对话派发批次 `d-0b2fc7b01eb2`（5 支，全部 `team: "on"`，b1/b2/b3 并行、b4 依赖 b1+b2 补测试、b5 依赖前四支做独立红军 QA + 4 个子代理）修复 0.7.1 审计的 M1/M2/L1/L5/L7/L8/L10，并合入 QA 发现的 4 个重要边界修正。

- **M1 审批生命周期与重载清理**：`approvalPending` 只认本进程活等待者且未超时；`doPump` 开头 `sweepStaleApprovals()`：活 waiter 超时 → `finishApproval('timeout','cancelled')`；无等待者（重载/重启遗留）或分支已非 running → 标 `expired`/`timeout`、**先结算分支 `cancelled`（释放 `maxWorkers`、依赖者 `dependency_cancelled`）再 fire-and-forget best-effort cancel**（避免宿主 cancel 触发 `turn/end(aborted)` 改写结果；cancel 挂起/失败不阻塞 pump/spawn）。`act`：正常超时之外，已结算/已删除分支上的旧卡也走 abandon（`expired`/`timeout`），不再放行 `allowed-once`；`approvals[id]=null`/数组等坏记录 refused；board pending 过滤畸形记录。
- **M2 actionCards 延迟注册**：改为 `ctx.inject(['actionCards'], scoped => scoped.effect(() => cards.register(...)))`（无 inject 时保留 `service()` 回退）；`cards.register`/`record` 抛错均 try/catch 兜底；真实宿主源码核对 Cordis inject/effect 与 actionCards 语义一致。
- **L1**：`POLICY` 与 DETAIL 去掉“子代理看不见”旧说法，统一为“数量可见（活跃/累计）、对话内容不可见、不进汇总”，并写清 team off/inherit/on 语义与 0.7.1 取消 ≤2 建议。
- **L5**：`dispatch_spawn` 先 `mkdirSync(root)` 再写 state；`mkdir` 失败直接抛错且不落任何批次（新增自动化回归：`.dsh-dispatch` 为普通文件 → 无孤儿 batch）。
- **L7**：`classifyError` 覆盖 `max_tokens`/`max tokens` 变体（→ 输出超限（max-tokens）），并将 `context deadline exceeded`/`deadline exceeded` 归为 连接/请求超时（排在 context 前）；仍是启发式。
- **L8 报告口径**：`counts` 新增 `failed` 桶，`status==='failed'` 只计 failed、逐支标题「失败（运行时；…）」、不再写“按部分完成计”；`runtime-downgrade` 只统计非 failed 的 hung/unknown/stalled/aborted/blocked(+done/partial) 与 still-running/stale；逐支「遗留」用 `openItemsOf` 支持字符串/数组 `open`；`REPORT.md` 新增「## 结果统计」节；`dispatch_collect` 摘要加「失败 N」并返回 `counts`；移除恒真 `if (gaps.length===0)` 包裹。
- **L10**：移除未使用 `md` 导入；README/DETAIL/DESIGN 补充看板只读路由经宿主 owner 鉴权（非 owner 401/403）但对 owner 全局可见（非跨会话机密），并明确正常超时/失败计数/并发口径等边界。
- **真实宿主输出修复（派发时发现）**：`dispatch_status`/`dispatch_wait` 的 `session_id` 在 queued 分支为 undefined，触发宿主 lossless-JSON 校验拒绝；输出全面有限化（`finiteNumber`/`outputTokens`/`|| ''`/条件展开），并清理可能 undefined/NaN/Infinity 的字段；工具输出清洗有自动化断言：`verify-resilience` 的 lossless-JSON 卫生检查确认返回对象无 undefined/NaN/Infinity（含 `session_id`/`branch`/`tokens` 等兜底）。
- **测试**：`verify-model` 112→114（failed 标签/统计节/字符串 open/桶不变量）；`verify-bridge` 47（M2 真实 `ctx.inject` 延迟注册、disposer、无重复注册、旧点击路径）；`verify-resilience` 89→101（活审批保护、重载遗留 sweep 释放槽位、cancel→turn/end 竞态、挂起 cancel 不阻塞 spawn、已结算分支旧卡 expired、null 记录 refused、L7 max_tokens/context deadline E2E、L8 失败计数、L5 mkdir 失败无孤儿）；`verify-host` 85、`smoke` 10 不变；合计 **408** 全过（QA 另做变异/稳定性/独立对抗：30 变异 12 killed、30 逃逸测试缺口已记录为后续加固，不阻塞本版；稳定性 resilience×5/bridge×3/model×3 全过）。
- **文档**：README/DETAIL/DESIGN/INTERNAL-TEST/CHANGELOG 同步 0.7.2 行为、测试计数 408、版本号与 npm/Release/tgz 链接；`dist/贪心的包工头-内部测试说明.md` 同步。
- **发布**：npm `@ouyangqiusheng/dsh-dispatch@0.7.2`、GitHub Release `v0.7.2`、市场 PR #24236 的条目 tarball 指向 v0.7.2；QA 报告见 `_reviews/qa-0.7.2.md`（工作区，不随包）。

## 0.7.1

- **取消子代理数量建议**：`team: on` / `team: inherit`（调用者已开）的任务包不再写“请少量使用（建议每支 ≤2 个）”——目标用户不应为了省 token 牺牲并行效率。新提示：“本批已启用 Team / 子代理：可以按任务需要自由拆分并行子代理来提速（不占派发并发名额，maxWorkers 只数派发分支）；子代理不进本批汇总，收尾仍以你的 result.json 为准。”
- `team: off` 的“未启用 Team：不要自开子代理（确需写进 open 由发起方决定是否 team:on）”指令保留；分支内子代理仍需可见计数（`agents`/看板/`REPORT.md`），只是不设数量上限/建议，也不做 token 消耗劝阻。
- 文档与测试断言同步（README/DETAIL/DESIGN/INTERNAL-TEST；`verify-model` 断言改为“鼓励自由拆分提速且不含 ≤2/少量使用/建议每支”）；合计 356 项测试不变。

## 0.7.0

> 针对「共享工作目录/手工合并、并发与子代理账算不清、判定启发式、开关边界」四点反馈的透明化与可观测加固（不改变既有队列/审批语义）。

- **子代理真实记账（可见性）**：`maxWorkers` 仍只数派发分支。新增对宿主 `agent/created` / `agent/disposed` 的订阅，按 `session.header.parentSession` 把 `origin=subagent`（含嵌套）归属到分支，内存统计活跃/累计（插件重载清零）。`dispatch_status` / `dispatch_wait` / `dispatch_collect` 输出顶层 `agents: {active, seen, by_branch}` 与每支 `subagents_active` / `subagents_seen`；`REPORT.md`、文本看板、`boardData`（看板顶部「子代理(活跃/累计)（不占名额）」、分支行）同步展示。**只让账可见，不是硬限流**；硬并发需在模型/宿主机层压。
- **team 任务包引导**：`team: "off"` 的分支任务包明确写“未启用 Team：不要调用 `subagent`/`subagent_fork` 等自开子代理，确有需要写进 `open` 由发起方决定是否 `team:on`”；`team: on|inherit` 允许并提示子代理不占名额、建议每支 ≤2（指令约束，不是硬拦截；`subagent` 工具仍在）。
- **事件窗口可配置 + 截断披露**：新增 `eventWindowMessages`（默认 60，夹取 20–300），统一用于 `readRow` 与看板 Token 读取；`page.hasMore` 记为每支 `window_truncated`；status/wait/collect 返回顶层 `window: {messages, truncated}`；`collect.summary` 在截断时追加“事件窗口（最近 N 条消息）已截断：bX…，更早的 Token/人工介入可能漏计”；`REPORT.md` Token 节标题与逐支/窗口说明跟随配置值。
- **`REPORT.md` 新增「## 口径与边界」**（固定四段，报告自带声明）：失败分类为关键词启发式；Token/人工介入只覆盖最近 N 条窗口（截断点名）；`maxWorkers` 只数派发分支、子代理另计（给观测计数）；共享工作目录/无 worktree/不自动合并、`write_scopes` 只做预检与事后冲突；开关不是安全边界（真正边界是权限/沙箱/审批/保留路径）。
- **文档与配置**：README「已知限制/口径与边界」、DETAIL、DESIGN（含 0.7.0 设计小节）更新；`cordis.patch.yml`/README 示例加 `eventWindowMessages: 60`；明确 worktree 隔离不在 0.x、合并仍手工、开关仅行为约定。
- **测试**：model 94→101（team payload 引导、报告窗口/截断/子代理/边界章节、看板子代理行）；resilience 55→65（模拟单层/嵌套子代理创建与销毁、归属与计数、status/board/collect 的 agents；`eventsHasMore` 截断、`eventWindowMessages: 120` 贯穿 REPORT；边界章节）；合计 smoke 10 / model 101 / host 85 / queue 51 / bridge 44 / resilience 65 = **356**。

## 0.6.0

- **审批系统 Toast（同「黑心包工头」的提醒通道）**：审批请求进入 pending 时，插件通过宿主 `notify` 工具（`@local/dsh-desktop-kit` 提供的 Windows Toast；黑心包工头卡住提醒的同一路）发系统通知：标题「贪心包工头 · 待审批（分支 b1）」，正文含分支、工具、原因、审批 `ap-…`、批次 id，并提示回到发起对话在卡片点「允许一次 / 拒绝」。
- 行为与边界：fire-and-forget、best-effort——`notify` 未安装/被禁用/抛错/超时或 `approvalNotify:false` 时静默跳过，绝不影响审批桥的消息投递、等待与 outcome；每个 approval 只在 pending 建立时发一次（看板/状态轮询不重复）；仍走同一条 `approval.request` → 桥 → `action-card` 人点按钮链路，Toast 只作提醒，不能用来批准；专注助手/系统通知设置可能丢弃横幅（与黑心包工头同一限制）。
- 配置：`approvalNotify: true`（默认开）加入 `DEFAULTS`/`cordis.patch.yml`/README；测试 `verify-bridge` 40→44（系统 Toast 三要素、Toast 抛错不破坏 reject 流程、无 notify 工具时静默跳过、超时前仍只发一次）；合计 smoke 10 / model 94 / host 85 / queue 51 / bridge 44 / resilience 55 = **339**。
- 文档：README/DETAIL/DESIGN/INTERNAL-TEST 补 0.6.0 系统 Toast、审批桥配置、人工介入来源判定（`source.kind==="user"` 且非本插件 rpcId）说明；版本 0.6.0。

## 0.5.1

- **看板更名**：侧边栏看板显示名改为「**贪心包工头任务看板**」（`client.js` 标题 zh、侧栏 label、英文标题 `Greedy foreman · task board`）；内部 `main` key、`sidebar.panellist` id、路由 `/api/dispatch-board.data`、locale NS、卡片 action 均不变。
- **4 个独立复核代理（文档/代码/QA/发布）后的修正**：
  - 人工介入误报（高）：`foldBranch` 只把 `source.kind === 'user'` 且非本插件前缀的 `user/message` 当介入；DSH 的 runtime-context / time-context / skill-catalog / action-cards 等系统注入不再触发 `human-intervention` / `result-stale`。
  - reconcile 重写（高）：pending 审批不结算；按 `startedAt` 校验轮次（旧样本不结算重开的新回合、不删 pendingSends）；仅宿主明确 `session/not-found` 连续两次（≥grace）判 `会话不存在/已删除`，瞬态 `state()` 失败不算删除（≥6 次且 ≥20 秒才记 `状态读取失败`）；冷/闲置会话只按**本轮之后的 `turn/end`** 收敛（completed→done，error/aborted/blocked 各归其位），无本轮结束记录的冷会话 → failed `会话中断/已卸载`，绝不推断 done。
  - `outcomeFor`：`max-tokens`/`forked`/未知不再当 done（→ failed；`max-tokens` 分类 `输出超限（max-tokens）`）；readRow 的 durable outcome 覆盖缺失事件窗口，settled done 窗口不可读时归 idle；`foldBranch` 中 live 运行优先于窗口内旧 turn/end error；`buildReport` 的 runtimeBad 扩为 failed/hung/unknown/stalled/aborted/blocked（自评 done 计 partial + runtime-downgrade）。
  - `dispatch_cancel` 对非 running/queued 分支返回 `accepted:false`，不再把已收集批次重置回 running；`dispatch_wait` 固定首次解析的批次 id（未传参时不跳批）；等到结算时抑制重复汇总。
  - Token：`cacheWrite` 纳入 status/collect/report 聚合与 REPORT 逐支/合计行（非零显示），分项之和=合计；`steps` 明示为窗口内 assistant/message 条数。
  - 看板：`probeSessionAlive` 仅 `session/not-found` 判丢失且 15s 缓存，瞬态读错不闪 `lost`；`legacy` 一律徽标“历史/已结束”；默认隐藏 `orphaned ∪ legacy`（底部计数与切换一致）；分支显示结果摘要；缓存写非零显示；后台标签暂停轮询。
  - `POLICY` 批量口径修正（一次最多 16 支、同时最多 4 支在跑）；分支任务包写明“任务/用户明确说不要提权或不要绕过则不做”。
- 文档与元数据：README/DETAIL/DESIGN/INTERNAL-TEST/CHANGELOG 全面对齐（工具 8 个、默认值 reconcileAfterMs、失败分类、dependency_failed/dependency_cancelled、null/no-result 与 invalid、legacy/隐藏口径、审批等）；`reconcileAfterMs: 3000` 补进 `cordis.patch.yml`/README；locale zh 描述重写（165 字，含新看板名）/en 精简；测试 fixture 去本机用户名与 D:\\agentWork；LICENSE 补换行。
- 测试：`verify-model` 92→94（live 长回合不被旧 error 误判、aborted+done 计 partial）；`verify-resilience` 38→55（冷会话已完成→done、冷未完成→failed+取消依赖、pending 审批+冷态不结算、瞬态 ETIMEDOUT 不误杀并恢复、max-tokens→failed+依赖取消、active 排序/计数、cancel settled 不重开、cacheWrite 合计与报告、真实包装事件形状、Token 分支缓存）；合计 smoke 10 / model 94 / host 85 / queue 51 / bridge 40 / resilience 55 = **335**。
- 复核记录：`_reviews/{docs-reviewer,code-reviewer,release-reviewer}.md`、`_reviews/qa/QA-REPORT.md`（工作区，不随包）。

## 0.5.0

- **补短板**：
  - 新增工具 `dispatch_wait({dispatch_id?, timeout_seconds?})`（默认 30s、最长 300s）：阻塞到该批全部分支结算或超时，返回 settled/timed_out、summary、board、逐支状态；不取消/唤醒分支，之后照常 `dispatch_collect`。工具数 7→8。
  - **失败诊断**：`turn/end` error 的 `code: message` 写入分支 `error`，`errorKind` 归类 连接/请求超时、限流（429）、上下文超限、鉴权失败、上游服务错误、模型/运行错误、会话不存在/已删除；`dispatch_status` 分支新增 `error`/`error_kind`；`dispatch_collect` 的 failed 缺口带 `[分类] 原因`；REPORT.md 带原因。readRow 对已 settle 的 failed/cancelled/blocked/aborted/interrupted 以 durable outcome 为准，避免事件窗口缺失时误报 idle/unknown。
  - **Token 用量**：`assistant/message.usage` 汇总（输入未缓存/缓存读/输出/合计/调用次数；不累加累计 totalTokens）；`dispatch_status` 返回逐支与合计 `tokens`；`dispatch_collect` 输出 `tokens`、summary 追加 Token 文案；REPORT.md 新增「## Token 用量」节；看板逐支显示。只统计最近 60 条消息窗口，不是账单。
  - `maxBranches` 默认 8→16（`maxWorkers` 仍 4）。
- **修复“删掉的对话还在运行中”**：
  - 旧版本遗留分支（无 `state`）在看板一律显示 `legacy` 历史记录，不再落到“运行中”；分支状态徽标改为先看 state（lost/queued/running）再看 outcome，未知/legacy 显示历史/已结束。
  - pump reconcile 不再吞错：running 分支连续两次读不到会话且距首错 ≥max(50ms,reconcileAfterMs) → 标 `settled/failed`（`错误分类=会话不存在/已删除`），取消依赖者并触发结算汇总；成功后清空计数；`dispatch_status` 读取时异步触发 pump 以推动收敛。
  - 看板 `boardData` 改 async：逐支探测会话是否存在；已消失的 running/queued → `lost`（不计运行）；旧记录 → `legacy`；全部分支会话消失的批次 → `orphaned`/`legacy-orphaned`，**默认隐藏**；返回 `counts`/`totals`（仅存活分支计入运行/排队）/`maxBranches`。
  - **面板优化**：进行中批次排最前、其余倒序，最多默认 8 个可展开；底部「显示已删除/历史批次 (N)」切换；分支行展示失败原因与分类、Token、待审批、会话已删除/旧版本标记；顶部只统计存活运行/排队、进行中批次、待审批数；后台标签暂停轮询。
- `dispatch_wait` 等到结算时把结果内联返回并抑制重复的汇总消息（`summarySent` 置位、`waitWatchers` 让 `notifySettled` 跳过）；超时不抑制，之后照常回流。
- 测试新增 `scripts/verify-resilience.mjs` 38 项（失败原因/分类、Token 状态/汇总/报告、失效会话两次 reconcile 收敛并取消依赖、看板 legacy/lost/orphaned 归一化与排序、wait 立即返回/阻塞到结算/超时、默认 maxBranches=16、工具数 8）；合计 smoke 10 / model 92 / host 85 / queue 51 / bridge 40 / resilience 38 = **316**。

## 0.4.2

- **文档与验收清单校正（无运行时代码变更）**：
  - 重建被历次更新脚本重复拼接的 `CHANGELOG.md`（1732 行 → 132 行，一版一节，内容去重）。
  - `README.md`：修正审批桥触发条件重复字（`ask ask`）、安装命令 tgz 版本、配置示例补 `approvalBridge` / `approvalTimeoutSeconds`；更新「已知限制」（移除过时的“没有看板/自动推醒”，写明并发只数派发分支、看板轮询、批次汇总只有一条、`team/off` 与子代理不占名额等）；工作台补「待审批」字段；链接内部验收清单。
  - `docs/DETAIL.md` 重写对齐 v0.4：七个工具、队列与续派重开、侧边栏工作台（含待审批）、审批桥完整流程与超时/失效、结果契约、限制与安全边界。
  - `docs/DESIGN.md` 补齐此前缺失的「续派重开批次」「审批桥」「沙箱拒绝提示」设计节；状态机表补 `queued`/`cancelled`；汇总条目补排队/取消缺口与临时报告；移除/改写多处 v0 过时表述（看板/推醒/审批尚未实现等）；已知风险补并发边界、审批桥生效面与文本启发式提示。
  - 新增 `docs/INTERNAL-TEST.md` 并同步到 `dist/贪心的包工头-内部测试说明.md`（v0.4.2）：版本/安装/冒烟/重点验证项（含续派重开批次、审批桥按钮卡片、审批超时失效、工作台待审批）与已知限制、测试计数。
  - `locale/zh.json`、`locale/en.json` 描述精简去重（zh 234→166 字符），与当前功能一致。
- 代码测试未改：smoke 10 / model 92 / host 85 / queue 51 / bridge 40 = 278 项全部通过；`plugin_audit` 46/47（仅剩 npm 未发布建议）。

## 0.4.1

- **权限不足时自动引导审批，不再需要用户口述参数**：
  - 新增 `POLICY_APPROVAL`（dispatch 开启且审批桥启用时注入发起会话）：收到 `[贪心的包工头 · 审批请求]` 就按模板写 `action-card`；不得替用户点卡；不要在用户未要求时禁止分支申请提权。
  - 分支任务包规则加强：被沙箱拒绝且确属完成目标所必需时，**无需等用户额外指示**，直接用同一工具带 `sandbox_permissions` + `justification` 重试一次；收到 `APPROVAL_REJECTED/CANCELLED/UNAVAILABLE` 或超时则不得绕过，按 `blocked` 收尾。
  - 新增 `tools/post-execute` 沙箱拒绝提示（`global + prepend`）：对运行中分支的 `ops_bash` / `bash` / `pwsh` / `write` / `edit` / `apply_patch` 失败结果做拒绝文本匹配（`is denied` / `access is denied` / `permission denied` / `EACCES` / `EPERM` / `read-only file system` / `operation not permitted` / `[sandbox:`）；命中且参数里尚无 `sandbox_permissions` 时返回 `block` 反馈：原拒绝文本 +【权限不足时的下一步】（带哪两个参数重试 / 不需要就 blocked）。已带提权参数的尝试、非分支、只读工具、普通失败、已有 block 决定均原样放行。
- 测试：`verify-bridge` 30→40 项（提示监听注册、分支 shell/fs 拒绝被改写为带参数提示的反馈、原拒绝文本保留、已提权不重复提示、普通结果/非分支/只读工具放行、内层 block 保留、policy 文案）；`verify-model` 91→92 项（无需等用户额外指示 + APPROVAL_REJECTED 文案）。合计 smoke 10 / model 92 / host 85 / queue 51 / bridge 40。

## 0.4.0

- **续派重开批次**：`dispatch_send` 到已结算分支不再“绕过队列与汇总”。分支重新进入并发队列并占用 `maxWorkers` 名额（满则 `queued` 等位；返回值新增 `queued` 布尔）；等位期间的多次发送按序存入 `pendingSends`，复用原会话（不新建）按序投递。
- 批次状态回到 `running`、`summarySent` 复位；新一轮全体结算后再发**一条**新汇总，计数按最新 `result.json` 重算。
- `dispatch_cancel` 可取消还在等位的续派（清空 `pendingSends`，`cancelled_by_user`，并传递取消依赖者）；`dispatch_collect` 新一轮未结算时不再把批次误标 `collected`（写临时 REPORT 但保持 `running`，确保汇总还能发出）。
- `depends_on` 在续派启动时重新校验（依赖须为 `settled done`）；`readRow`/看板对续派等位显示 `queued`。
- 测试 `verify-queue` 扩到 51 项（+23：空位立即重开、重开不新建会话、重置 summary、第二轮新汇总、满员排队 `queued:true`、等位多次发送按序、中途 collect 保持 running、续派占用名额使新批等待、取消等位续派不投递）；`verify-host` 同步“未结算批次 collect 后保持 running”。合计 smoke 10 / model 91 / host 85 / queue 51 / bridge 30。

## 0.3.2

- 修复审批桥优先级/作用域：`approval/request` 监听改为 `{ global: true, prepend: true }`——原注册可能被原生 Web 审批转发先认领（弹窗只会出现在分支对话里），或收不到来自审批服务上下文的请求；现在分支的提权请求先交给桥，非分支请求仍 `next()` 走原生面板。
- 分支任务包（`buildTaskPayload`）新增协作规则：真实被沙箱拒绝且确属必需时，可由带 `sandbox_permissions`/`justification` 的工具申请一次提权（审批以按钮卡片回到发起对话），明确禁止用别的 shell/路径绕过；被拒/超时/无通道按 `blocked` 收尾。
- 说明：DSH 不会因普通命令被沙箱拒绝而自动询问；`ops_bash` / 写文件类工具只有在调用参数里显式申请提权时才调用 `approval.request`。
- 测试：`verify-bridge` 30 项（新增监听器 `prepend+global` 断言）、`verify-model` 91 项（新增提权提示断言）；合计 smoke 10 / model 91 / host 85 / queue 28 / bridge 30。

## 0.3.1

- 审批桥改为**按钮卡片**：去掉 `dispatch_approve` 工具（模型不能再代答）。`approval/request` 被桥接后，发起会话的模型按桥消息在回复末尾写 `action-card` 围栏（`action: "dispatch-approval"`，`details.approvalId`）；宿主 `actionCards` 投影渲染卡片，`client.js` 通过 `actionCards.register` 注册 body 显示「允许一次 / 拒绝」按钮；**只有用户点击**走 `actionCards.act` 才进入插件注册的 `dispatch-approval` kind，记录卡片决策（`allowed-once`/`rejected`）并放行/拒绝分支等待中的那一次调用。
- 边界：非发起会话点击被拒（`not-owner`）；已决策后再点不会翻转；超时/取消后再点显示 `timeout`/`cancelled`；模型不写卡片则超时按 `cancelled`（fail closed）。
- 测试 `verify-bridge.mjs` 重写为 29 项（卡片类型、details 校验、stranger/重复/过期/未知 id、abort/timeout、无审批工具）。

## 0.3.0

- **审批桥**：监听宿主审批瀑布 `approval/request`。当**已派发分支**（会话 id 命中批次记录）的继承权限不够、其继承的 `ask` 策略触发审批时，插件把请求转给**发起该批次的会话**（一条含 `approval_id` 的消息），并新增工具 `dispatch_approve({ approval_id, decision: "allow" | "reject" })`：
  - `allow` → 分支等待中的工具调用得到 `allowed-once`（仅这一次）；`reject` → `rejected`；
  - 超时（`approvalTimeoutSeconds`，默认 900 秒）、分支请求被 abort、或 owner 取消 → `cancelled`（fail closed）；
  - 只有发起会话能应答；非本插件分支的审批请求 `next()` 交还原生应答者；
  - 未启用 `approvalBridge: true` 或继承到 `never` 策略时不会触发（`never` 由宿主在应答者之前直接拒绝）。
- 权限继承规则保持不变（默认 `inherit`、只收窄不放大、`custom/auto` 拒派、回写失败归档分支）。
- 看板数据新增待审批 `approval` 字段，面板在分支行显示「审批：工具（id）」。
- 测试新增 `scripts/verify-bridge.mjs` 20 项。

## 0.2.0

- **并发队列**：新增 `maxWorkers`（默认 4，全机同时 running 上限）；`maxBranches` 默认提到 8；超出并发的分支 `queued` 排队，回合结束后自动补位；排队期间不建会话，开工时才建会话并投递。
- **批量依赖 `depends_on`**：任务可填同批更早任务下标；前置 done 才开工，前置失败/中止/取消时传递取消依赖者（`cancelReason: dependency_failed`）。
- **批次一条汇总回流**：整批全部终态后向发起会话投递一条消息（requestId `<批次>:summary`），汇报计数并提示 `dispatch_collect`；`summarySent` 防重复。
- 排队中的分支拒绝 `dispatch_send`；`dispatch_cancel` 可直接取消排队分支（`cancelled_by_user`）；看板新增 `◻ 排队` / `⊘ 取消` 状态与 `queued`/`cancelled` 缺口。
- **侧边栏工作台（Client 半）**：`client.js` 在 `sidebar.panellist` 加「包工头」图标 + `main` 槽 key `dispatch-board` 面板；Host 注册只读路由 `GET /api/dispatch-board.data`；面板 4 秒轮询展示批次/分支状态/依赖/结果/权限/Team。
- 测试新增 `scripts/verify-queue.mjs` 28 项（队列顺序、依赖解锁、失败取消依赖、排队取消、汇总只发一条、路由数据）；`npm test` 合计 smoke 10 / model 90 / host 85 / queue 28。

## 0.1.8

- 说明与文档对齐到 0.1.7 的实现：
  - README / DETAIL / DESIGN 写清「人工介入（`human-intervention`）、结果过时（`result-stale`）、运行中旧结果（`still-running`）」三种检测与看板 ✋ / ⚠ 标记；
  - 写清检测窗口：最近 60 条 `user/message` + `assistant/message` 对话消息（工具/步骤/回合事件不计数，但随窗口返回并参与判定）；`turnWindow` 与 `maxMessages` 同为 60 时等价于取最近 60 条对话消息；
  - DESIGN 修正权限章节（`custom`/`auto` 拒绝派发、回写失败 fail-closed、`permission:off` 不得比调用者宽、继承是派发时快照）、开关三入口（`/dispatch` 需带参数、裸发用 `/dispatch-status`、`dispatch_mode` 工具兜底）、`waiting` 判据、已知风险里「最近 40 条」改为 60 条对话消息窗口；
  - README 配置示例补 `reservedPaths` 与 `locale`；locale 描述补「人工介入/过时结果会被点名」；内部测试说明更新到 0.1.8。
- 分支任务包补一条协作规则：有人在本分支对话里插话或改目标时，收尾前必须按契约重写 `result.json`（目标变了写 `target:"changed"`），别沿用旧文件；dispatcher 约定（policy）同步提示 `result-stale` 处理方式。

## 0.1.7

- 新增人工介入与结果过时检测（之前汇总看不出来）：
  - `human-intervention`：分支收到非本插件派发的 `user/message`（按 `source.rpcId` 前缀 `<dispatchId>:<branch>:` 判断），看板标 ✋；
  - `result-stale`：`result.json` 的 mtime 早于最近一次人工消息或 `turn/start`，该支按"部分完成"计，看板标 ⚠；
  - `still-running`：状态仍是 `running`/`waiting` 却已有 `result.json`，现有结果不算完成。
- `dispatch_status` 的分支行新增 `intervened` / `stale` 字段，看板与报告同步标注。
- 报告里对有人工介入/过时的支多两行说明；`dispatch_collect` 与 `dispatch_status` 的工具描述更新。
- 测试新增 10 + 7 项（model 90 / host 85 / smoke 10）。

## 0.1.6

- 打包给内部测试：`files` 补进 `test/` 与 `scripts/`，安装后可直接 `npm test` 复跑 168 项断言。
- README 补 tgz 安装步骤与版本说明。

## 0.1.5

四路复审（API / 逻辑 / 安全 / 文档）后的整批修复：

- `waiting` 改为真正的状态机：按 `callId` 跟踪 `wait_agent`，收到对应 `tool/result`、新回合或用户插话即退出；超过 hung 阈值仍判 `hung`（此前只进不出，会长期掩盖真挂住）。
- 实测 diff 跨轮累加（同一文件多轮的 `+added/-deleted` 相加，此前后者覆盖前者）；事件窗口改为 `maxMessages: 60` + `turnWindow{minTurns:2}`，减少早期轮次被截断。
- 冲突判定用「实测 ∪ 自报」，并按文件收集全部相关分支（此前只与第一个拥有者比，三支同改会漏一对，且一支有实测就丢掉自报）。
- 权限 fail-closed：`inherit` 但发起者为 `custom`/`auto` 时拒绝派发；显式预设同时比较沙箱档与审批（`never < ask`）；`permission:'off'` 在部署默认更宽时拒绝；分支回写权限失败（`failed`/`mismatch`/`unavailable`）直接归档该分支并抛错，不再让它带着部署默认权限跑。
- 路径信任收紧：批次 id 必须匹配 `d-[0-9a-z]{6,32}`；`cwd` 用 realpath 判包含；`write_scopes` 先归一化再查绝对路径/`..`，`.//package.json` 这类绕过被堵；写 `task.md`/`REPORT.md` 前校验真实路径仍在批次目录内。
- `inside()` 不再把 `..cache` 这类合法子目录误判为越界。
- `dispatch_archive` 只剪除 `failed` 的空批次，`pending` 一律拒绝（避免删掉正在创建的批次）；删除目录前校验仍在 `cwd` 内。
- 提交失败时归档**所有已创建**的会话（含刚 create 还未入账的），不再留空壳。
- 结果文件解析失败与文件缺失分开：解析失败记 `invalid-result`（“存在但无法解析”），不再提示用户去补一个其实已存在的文件。
- 权限继承失败不再被标成 `off`；`collect` 未写报告时保留原状态（不再谎称 `collected`），并返回 `reason`（`write_report:false` / `batch-missing` / `spawn-failed`）。
- 「遗留」输出改为 `N 条（M 支）`；`open` 做类型归一（非数组/空串丢弃）；报告对 `cwd` 做 Markdown 转义；实测字数会跳过 `result.json` 找第一个可读产出文件。
- 文档与实现对齐：状态白名单大小写不敏感、`target` 缺省 `unchanged`、关闭时仅 5 个工具被拒、`/dispatch` 裸发不提交、`custom` 拒绝派发、锁文件只含 pnpm/npm、空批次会被剪除。

## 0.1.4

- 修 **实测 diff 从未生效**：`workspace/changes` 事件只带 `{turn}`，文件增删在宿主侧，必须用 `workspaceChanges.summary(sessionId, seq)` 取。之前读 `event.data.files`（永远 undefined），所以冲突判定一直退回自报。
- 宿主拿不到实测时（会话已释放 / 宿主重启过 / 该轮无变更），「改动文件」一行会明确标注“以下为分支自报”，不再冒充实测。

## 0.1.3

- 新增 `waiting` 状态：分支正在 `wait_agent`（等自己的子代理）时不再被误判成 `stalled`，不再触发"空转催收尾"的假阳性。
- 报告新增「遗留事项」：把各支 `result.json` 里 `open` 的条目单列出来，并在汇总里给出 `遗留 N`——以前这些条目只在分支章节里，汇总层看不出来。
- 文档补两条边界：权限继承是**派发时快照**（之后改自己的权限不会回溯影响已派出的分支）；`node --test test/` 在 Node 24 下要用 `node --test test/*.test.mjs`。

## 0.1.2

- 改显示名：「贪心的包工头」（Greedy foreman）；技术包名仍为 `@ouyangqiusheng/dsh-dispatch`。
- 汇总接真实 diff：`dispatch_collect` 读宿主的 `workspace/changes` 事件，按文件给出实测增删行；冲突判定优先用实测文件，没有实测才退回 `result.json.files` 的自报。
- 保留路径：`package.json`、`cordis.patch.yml`、锁文件、`CHANGELOG.md`、`.gitignore` 归主对话独占，分支写作用域命中即拒绝派发；`.` 这种整棵树的作用域也拒绝。
- 文档与实现对齐：工具数（7 个）、开关的两种入口（`/dispatch on` 与 `dispatch_mode`）、`/dispatch-status`、权限继承、手工合并的边界。

## 0.1.1

- 权限默认继承发起会话（`permission: inherit`）：修复“本会话是完全权限、分支却掉回部署默认”的问题。写入后读回校验，结果以 `permission: applied|mismatch|unavailable|failed|off` 出现在返回值与批次记录里。
- 只允许收窄、不允许放大：显式指定比发起者更宽的预设会被拒绝。
- 分支可选用 Agent Teams（`team: off|inherit|on`，默认 off），用于分支内部拆子代理，与“分支不能再派发主对话”互不冲突。
- `dispatch_collect` 额外读取结果文件给出字数实测值（非自评）；`dispatch_archive` 对“从未建成分支的空批次”直接剪除；批次状态在 collect 后标为 `collected`。

## 0.1.0

首个可安装版本（v0）。只做“能闭环”的那一条：分发 → 看进度 → 干预 → 汇总。

- 会话级开关 `/dispatch on|off|status`，默认关；关着时工具仍在列表但调用被拒，且不注入约定。
- 六个工具：`dispatch_spawn` / `dispatch_status` / `dispatch_send` / `dispatch_cancel` / `dispatch_collect` / `dispatch_archive`。
- 每支收到自包含任务包（目标、完成判据、可写范围、结果契约），上游文本用定界符框为任务数据。
- 结果契约 `result.json` 严格校验：白名单枚举 + 非空 summary，不合格记 `invalid-result` 缺口。
- 进度折叠：轮次、步骤、最近工具、改动文件（累计去重）、空转时长；读不到状态时记 `unknown` 而不是假装 idle。
- 汇总产出 `REPORT.md`：缺口（缺失、改向、中止、阻塞、部分、空转、报错、等审批、结果错支、读失败）与写冲突显式列出。
- 归属校验（只有发起会话能操作自己的批次）、目录 containment、派发深度 1、可写范围重叠预检。
- 状态文件损坏隔离（`.corrupt-*`）、1 MiB 上限、mtime 校验避免跨进程覆盖。

已知未做：审批门、权限 cap、审批桥、队列手术、自动推醒、常驻看板、客户端开关。
