# 贪心的包工头 · v0 设计

把一个任务分发给多个**独立的主对话**（不是子智能体）并行执行，跟踪进度、随时干预，收尾时按可核实的事实汇总，并如实列出缺口。

## 与 Agent Teams 的边界

| | Agent Teams | 本插件 |
|---|---|---|
| 结构 | 一棵树（root + 子代理） | 一片森林（互不隶属的顶层会话） |
| 任务 | 一等对象，存在 Lead 日志 | 任务包文本 + 结果文件 |
| 所有权 | 有主：父取消级联、可重派 | 无主：每支独立存活，只能显式取消 |
| 用户接管 | 不能（子代理视图） | 能（侧栏普通对话，可打字、可批准） |
| 汇总 | 子代理回交最终答案 | 读结果文件 + 运行时状态，缺口显式列出 |

做这个插件唯一的硬理由是第四行：**人随时能进去**。代价是第 2、3、5 行——没有账本、没有级联、没有自动回收，全靠协议。

## 开关：四层，默认关

| 层 | 位置 | 作用 |
|---|---|---|
| L1 总闸 | Plugins 页启用/禁用 | 整个功能在不在 |
| L2 默认值 | `cordis.patch.yml` 的 config | `maxBranches`（16）/ `maxWorkers`（4）/ `eventWindowMessages`（60，夹取 20–300）/ `reconcileAfterMs`（3000，内部兜底阈值）/ `approvalBridge` / `approvalTimeoutSeconds` / `approvalNotify` / `stalledSeconds` / `hungSeconds` / `reservedPaths` / `locale` |
| L3 会话级 | `/dispatch on` / `/dispatch off` / `dispatch_mode` | 本会话是否放行派发/投递/汇总调用、是否注入分发约定（工具始终在列表里） |
| L4 单次 | 每次调用 | 这一次派不派、派几支 |

L3 是日常用的那个。语义照 Agent Teams 抄：

- **写进持久状态**（`$DSH_HOME/storages/dsh-dispatch/state.json`），重启后仍在；
- **驱动行为**：关闭时不注入分发约定；`dispatch_mode` 与 `dispatch_status` 仍可调用，其余六个工具被拒（错误信息指明用 `/dispatch on` 开启）；
- **不打断在跑的**：关闭只停“新的派发”和“注入约定”，已派出的对话继续运行；
- **子会话不继承**：派出去的是独立 root，自己的开关状态独立，默认仍是关。但它即使被打开也不能再派发：`dispatch_spawn` 会按“调用者是某批次分支”直接拒绝（`maxDepth = 1`）。

v0 的开关入口有三个：`/dispatch on|off|status`（带参数；客户端对带 `input` 的命令在裸发时处于“等待参数”状态，不会裸执行）、裸发即可用的 `/dispatch-status`（只读状态）、以及工具 `dispatch_mode`（开关关着也能调，斜杠命令不可用时的兜底）。斜杠命令不属于工具面，所以关着的时候也能用。侧边栏「贪心包工头任务看板」已在 0.2.0 提供、0.5.1 定为现名（见“队列与依赖”“审批桥”节；内部 `main` key/路由仍为 `dispatch-board` / `api/dispatch-board.data`）；独立的会话面板开关 UI 尚未提供，仍用命令/工具切换。

**已知差别**：v0 关着时工具仍留在工具列表里，只是调用被拒。真正的“按会话隐藏工具”需要 `AgentToolRegistry`，而它来自 `@deepseek-ai/dsh-tools/pipeline`——该包只能从 app.asar 内部解析，链接安装的第三方插件 import 不到（见“加载契约”）。v1 若要隐藏，要么整套 bundle 化安装到 profile 的 node_modules，要么由宿主暴露一个不需要该 import 的门控接口。

## 加载契约（踩过的坑）

- 本插件**不 import 任何 `@deepseek-ai/*`**。链接安装（`link:`）的插件从 `<你的插件目录>\...` 解析裸模块，找不到 app.asar 里的包；一旦 import 就 `ERR_MODULE_NOT_FOUND`，整个插件加载失败。
- 工具定义、参数 schema 因此本地实现了（`lib/tool.js`）：把声明式参数规格转成 JSON Schema，并做一次宽松校验。
- `output.schema` 同样按 JSON Schema 处理：属性上的 `required: true` 不合法，会被 `JsonSchemaError` 拒绝，必须转成父级的 `required: [...]`。

## 权限：只能收窄

宿主 `SessionCreateRequest` 只有 `{workspaceId, cwd, sessionId, agentPreset}`，**没有权限字段**，所以新会话默认用用户当前的默认权限预设，而不是继承发起者。

v0 的处理（已实现）：**默认 `permission: 'inherit'`**——把发起会话当前的具名预设带给每一支（`permissionPresets.current(caller.session)` → `resolve` 校验 → `set(branch.session, name)` → 读回 `current()` 校验），因此分支不会掉回部署默认。

**永不放大**：显式指定预设会同时比较沙箱档（`read-only < workspace-write < danger-full-access`）与审批策略（`never < ask`，两者都必须不更宽），更宽直接拒绝；发起者处于 `custom` / `auto`（没有具名预设）时**拒绝派发**，不会静默用部署默认；`permission: 'off'` 只在部署默认不比发起者更宽时允许。

**fail-closed**：`create` 返回之后才写权限并读回校验；回写失败、读回不一致或拿不到会话，归档该分支、把它标 `settled/failed` 并记录原因（不再向整批抛错），不写 task.md、不投递任务——绝不带部署默认权限去跑。

已知边界：`cwd` 就是 `workspace-write` 的边界（换目录可能换工作区）；`registerWritableRoot` 是 runtime-only，resume/fork 后失效。

已实现与尚未实现：权限继承（只收窄不放大、fail-closed）与审批桥（0.3.0 起；0.3.1 起为按钮卡片，0.4.1 起被沙箱拒绝的分支会被自动引导申请一次提权）已实现，见“审批桥”节。尚未实现：

1. 审批门（在 `tools/pre-execute` 上对派发/投递/归档这些**派发侧动作**要求人工确认——它属于 `never` 预设下的另一套确认机制，不是分支提权）。
2. 子代理总量 / 每会话累计批次上限（`maxWorkers` 只数派发分支，不含分支内的子代理；0.7.0 起只让子代理数量可见，不是硬上限）。

## 派发协议

### 队列与依赖（0.2.0）

- `maxWorkers`（默认 4）：全机同时 running 的分支上限；超出排队。分支的开工 = 建会话 → 写 task.md → 继承权限/Team → prompt → rename，全部在 `startBranchTask` 中完成；失败则归档会话并标 `failed`，依赖者被取消。
- `depends_on`：同批更早任务的下标数组（校验整数、0 ≤ idx < 当前、去重）。前置分支 `turn/end` 结果 `completed` 才视为 `done` 并解锁依赖者；`error`/`aborted`/`blocked`/`interrupted` 等结为失败并传递取消依赖者（`cancelReason: dependency_failed`）。
- 状态机（每支）：`queued → running → settled(done|failed|aborted|blocked|interrupted|cancelled)`；另有进程重启后的兜底：pump 对 startedAt 超过 3s 的 running 分支查 `sessionController.state`，已不活跃且无排队/待输入则标 done。
- 驱动：`spawn` 后调用 `pump()`；`session/event` 的 `turn/end` 触发 settle + pump；5 秒定时器兜底 pump；所有 pump 走串行 promise 链，避免重复开工。
- 批次回流：全部分支 settled 且未 `summarySent` 时，向 `ownerSessionId` 发一条 `prompt`（requestId 以 `<id>:summary:` 开头，后接 8 位随机），含完成/取消/失败等计数，提示调用 `dispatch_collect`；失败重试最多 3 次后放弃。
- 看板：Host 路由 `GET /api/dispatch-board.data`（读状态文件 + `result.json` 分类）；Client 半在 `sidebar.panellist` 加图标、`main` 槽 key `dispatch-board` 渲染面板，4 秒轮询。路由只读，**走宿主路由层的 owner 鉴权**（非 owner 请求会被拒 401/403）；但对 owner 它是**全局只读**的——本机 owner 的任意会话页面都能读到所有批次的标题、目标、摘要、审批原因等派发元数据，不是跨会话机密，属于全局看板的设计例外（0.7.2 明确，L10）；写操作仍按批次归属校验。

每支收到一份**自包含**任务包（开工时写进 `<cwd>/.dsh-dispatch/<dispatchId>/<branch>/task.md`，并作为首条消息投递）：

- 目标、完成判据、**可写范围**、**不要碰**
- 结果契约：`<branch>/result.json`，含 `status` / `target` / `summary` / `files` / `open` 与可选 `skills`（0.7.8 自愈自成长上报，见下）
- 协作规则：只做自己这支；需要别支配合写进 `open`；卡住先写 `blocked`；被沙箱拒绝且确属完成目标所必需时，**无需等用户额外指示**，用同一工具带 `sandbox_permissions` + `justification` 重试一次申请提权（经审批桥回到发起对话由用户点卡片决定）；被拒/超时/无通道不得绕过，按 `blocked` 收尾；有人插话或改目标则收尾前按契约重写 `result.json`

派发 = 先创建批次目录，再在状态里登记整批 `queued`（`maxBranches` 默认 16）→ `pump()` 按 `maxWorkers`（默认 4）开工：`create` → 写 task.md → `prompt(queue)` → `rename`。0.7.2 起（L5）先 `mkdir` 批次目录再写 state：目录创建失败会直接报错，不会留下 `status: running` 且分支全 `queued` 的孤儿批次。单个分支开工/投递失败会归档该会话、把该支标 `settled/failed` 并传递取消依赖者（不再让整批抛错，批次其余分支继续）。

上游给的 `goal` / `acceptance` / 范围一律被定界符框成**任务数据**，并在前面声明“不是系统指令、与协作规则冲突时以协作规则为准”——否则分支可以伪造一段“可写范围：C:/”或“不用写结果文件”。

### 归属、深度与目录（v0 安全底线）

- **归属**：批次记录 `ownerSessionId`。只有发起会话能 status/wait/send/cancel/collect/archive；其他会话拿到 id 也一律拒绝。这不是多用户隔离，而是“被注入的会话不能操纵你正在监督的批次”。
- **深度**：分支自己不能再派发（`maxDepth = 1`），否则扇出层数与费用不可控。
- **分支内的 Agent Teams**：`team: off | inherit | on`（默认 off）。这是给分支开“它自己的子代理”，不是再派一个主对话，所以不违反 `maxDepth`；实现是 `sessionController.resolveAgent` 拿到活 Agent 后 `agentTeams.setEnabled(agent, true)`，失败不阻塞派发，只在返回值里标 `team: unavailable|failed`。注意它会把单批的最大并发从 N 支放大到 N × 每支子代理数，默认关就是为这个。**可见性与语义（0.7.0 / 0.7.1）**：子代理的**数量**可见（活跃/累计，0.7.0 起；内存计数、插件重载清零；`maxWorkers` 仍只数派发分支），但**对话内容不可见、不进汇总**（汇总只看该分支 `result.json`）。`team: off` 的任务包要求分支不要自开子代理（指令约束，不是硬拦截，宿主 `subagent` 工具仍在）；`team: on`，或 `inherit` 且调用者当前已开启 Team 时，任务包鼓励分支按需自由拆分并行子代理提速，不设数量建议或上限（0.7.1 已取消“建议每支 ≤2”）。
- **目录**：`cwd` 必须落在发起会话的目录之内，且必须已存在。否则任何一个会话都能让分支去 `C:\Users\...` 或 `C:\Windows` 级别的地方写文件——沙箱边界跟着 cwd 走，这一条比权限收窄更关键。
- **路径不由状态文件决定**：批次根目录在每次使用时按 `cwd + 批次 id` 重算，分支名只接受 `b[1-9]…`。篡改 `state.json` 不能让插件替模型往任意目录写 `REPORT.md`。
- **可写范围重叠**在派发前就拒绝（互相前缀包含即算重叠），不留给事后冲突检测。
- **保留路径**：`package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`、`package-lock.json`、`CHANGELOG.md`、`.gitignore` 归主对话独占，任何分支的 `write_scopes` 命中即拒绝派发；也不接受 `.` 这种“整棵树”的作用域。

### 续派重开批次（0.4.0）

- `dispatch_send` 对 `state === "running"` 的分支：直接 `prompt`，批次置 `running`、`summarySent=false`、`summaryAttempts=0`，刷新 `startedAt`。
- 对已结算（或已 `queued` 等待等位）的分支：向 `branch.pendingSends` 追加 `{message, mode}`；若是 `settled` 则改为 `queued`、清空 `outcome/cancelReason/error`；批次回到 `running`、汇总复位。`pump()` 立即尝试；返回 `queued: true` 表示还在等位。
- `startBranchTask`：`queued` 且已有 `sessionId` 的分支走“恢复”路径——先置 `running` 并取出 `pendingSends`，随后按序 `prompt` 原会话（不新建会话、不重写 `task.md`、不重做权限继承）；投递失败则 `settled/failed` 并传递取消依赖者。
- `depends_on` 在续派时照常检查（依赖须处于 `settled done`），依赖失败会取消等位/恢复中的续派。`dispatch_cancel` 对 `queued` 且已有 `sessionId` 的续派直接清除 `pendingSends`、标 `settled/cancelled/cancelled_by_user` 并触发 pump。
- `dispatch_collect` 只有全部 `state === "settled"` 时才把 `status` 置 `collected`；未结算时写临时 REPORT 但保持 `running`。`notifySettled` 需 `status === "running"` 且全 settled，因此续派新一轮结束会再发一条 `<id>:summary`（按最新结果重算计数）。
- `readRow` 对 `state === "queued"`（含续派等位、带 sessionId）一律报 `queued`，`buildReport` 记为排队缺口。

## 诊断、Token、等待与状态校正（0.5.0）

- **失败原因**：`session/event` 的 `turn/end` 带 `reason.error{code,message}`；`reasonMessage()` 合成 `code: message`（aborted/max-tokens 也各有文案）；`settleBranch(..., message, errorKind)` 写入分支 `error`/`errorKind`，成功结算时清除。`classifyError` 关键词分类：输出超限（`max-tokens` / `max_tokens` / `max tokens` / output token limit）、连接/请求超时（Connect Timeout/UND_ERR_CONNECT_TIMEOUT/timed out/`context deadline exceeded`）、限流（429/rate limit）、上下文超限（context/token limit）、鉴权（401/403/api key）、上游服务（5xx/overloaded/unavailable）、模型/运行错误；会话丢失显式传 `会话不存在/已删除`。0.7.2 起补 `max_tokens` / `max tokens` 变体与 `context deadline exceeded`→连接/请求超时（L7）；仍是关键词启发式，原始 error 保留。
- **readRow 状态以 durable outcome 为准**：分支 `state=settled` 且 `outcome` 为 failed/cancelled/blocked/aborted/interrupted 时，`status` 直接映射对应值（即使事件窗口里没有 `turn/end` 或被删），保证缺口与看板用记录的失败原因，而不是 idle/unknown。
- **失效会话收敛**：`doPump` 对 `state=running` 且 `startedAt` 超过 `reconcileAfterMs`（默认 3000ms）的分支读 `sessionController.state`：  
  - 成功且 `running/active` 皆 false、无 queue/pending → `settled/done`（原有兜底）；  
  - 抛错 → `reconcileState[key]` 记录失败次数与首错时间；连续 ≥2 次且距首错 ≥ max(50ms, reconcileAfterMs) → `settled/failed`，`error='session unavailable: conversation deleted, archived or unloaded'`，`errorKind='会话不存在/已删除'`，并传递取消依赖者、触发汇总。成功读取会清空计数。  
  - `dispatch_status` 读取时异步触发 `pump()`，让看板查询也能推动收敛；5 秒定时器与 session 事件同样驱动。
- **Token 统计**：`sumTokens(records)` 汇总 `assistant/message` 事件的 `data.usage`：`input`（未缓存 prompt）、`cacheRead`、`cacheWrite`、`output`、`steps`；`total = input+cacheRead+cacheWrite+output`（不累加每步的累积 `totalTokens`）。`foldBranch` 返回 `tokens`；`readRow` 透传；`dispatch_status` 返回逐支与合计 `tokens`；`buildReport` 输出逐支行、合计行与「## Token 用量」节、返回 `tokens`；`dispatch_collect` summary 追加 Token 文案；`boardData` 每支探测事件（running 4s / 其它 15s 缓存）附带 tokens。仅覆盖事件窗口（最近 60 条消息），不是计费。
- **`dispatch_wait`**：默认 30s、范围 0.05–300s；循环读取状态，条件 `branches.length>0 && every(state==='settled' || state===undefined)`；每 ≤400ms 轮询、`sleepAbortable` 可被 `exec.signal` 中止；返回 `{dispatch_id, settled, timed_out, summary, board, branches}`；不取消/唤醒分支。旧记录（无 state）视为已结束立即返回。等待期间 `waitWatchers` 计数让 `notifySettled` 跳过该批汇总；等到结算后把 `summarySent=true`，避免 `dispatch_wait` 返回后又被汇总消息多触发一轮；超时则不置位（后续仍会回流一条）。
- **看板状态校正**：`boardData` 改为 async：逐支探测 `sessionController.state`（判 `sessionAlive`）并读 events 取 tokens；归一化：  
  - `entry.state === undefined` → `state='legacy'`、`outcome=entry.outcome || 'legacy'`、`legacy=true`；  
  - `sessionGone && state ∈ {running, queued}` → `state='lost'`（客户端显示“会话已删除”，不计 active）；  
  - 批次：`legacy` / `legacy-orphaned`（或 `orphaned`）、`active`（存活分支有 running/queued）→ `running`、全会话消失 → `orphaned`、`dispatch.status` → failed/collected/ended；`orphaned = 所有分支 sessionGone`；  
  - 返回 `counts`（每批）、`totals`（running/queued/settled/batches/activeBatches/orphanedBatches，仅存活分支计入 running/queued）、`maxWorkers`、`maxBranches`、`approvals`；进行中优先、其余 createdAt 倒序。  
  - 客户端：`state` 为 `legacy` 的一律显示“历史/已结束”；其余按 `state` 优先（lost/queued/running）再 `outcome`；默认过滤 `orphaned` 或 `legacy` 批次并提供“显示已删除/历史批次 (N)”切换（计数为两者并集）；默认展示前 8 个可展开；失败行显示 error/errorKind、Token、待审批、会话已删除/旧版本标记；`document.hidden` 时跳过轮询。

## 边界透明化与子代理可见性（0.7.0）

- **子代理真实记账（不能硬限流，但让账可见）**：`maxWorkers` 仍只数派发分支；分支内自开的子代理不占名额。插件订阅宿主 `agent/created` / `agent/disposed`（同「黑心包工头」的全局观测），只记录 `session.header.origin === 'subagent' || delegationDepth > 0` 的 agent；按 `session.header.parentSession` 沿 `subagentRecords` 向上走，直到遇到某个派发分支的 `sessionId`（`${dispatchId}:${branch}`）——嵌套子代理因此也归到同一分支。记录 `{parentSession, depth, active, seenAt}` 于内存 Map（上限 ~600，清理已结束项）；`subagentSummary()` 按分支聚合 `{active, seen}`；插件重载后清零。
  - 输出：`branchTokens` 之外新增 `agents`；`dispatch_status`/`dispatch_wait`/`dispatch_collect` 返回顶层 `agents: {active, seen, by_branch}` 与每支 `subagents_active`/`subagents_seen`，`dispatch_collect` 另写进 `REPORT.md` 逐支与「口径与边界」节；`boardData` 返回 `agents` 与每支 `subagentsActive`/`subagentsSeen`；文本看板末尾追加「子代理（分支内自开，不占 maxWorkers 名额）：活跃 X，累计 Y」；看板顶部显示「子代理(活跃/累计)（不占名额）」，分支行显示子代理计数。
  - 行为引导：`buildTaskPayload(team)`——`team === 'on'|'inherit'` 时提示“本批已启用 Team/子代理：可按任务需要自由拆分并行子代理来提速（不占派发并发名额、maxWorkers 只数派发分支）；子代理不进本批汇总，收尾以 result.json 为准”。**不设数量建议/上限**（0.7.1 取消“建议每支 ≤2”）；`team: 'off'` 时任务包明确写“未启用 Team：不要调用 `subagent`/`subagent_fork` 等自开子代理，确有需要写进 open 由发起方决定是否 team:on”。这是指令层，不是硬拦截；`team: off` 仍保留宿主 `subagent` 工具。补充：`team: inherit` 在 spawn 时已按调用者是否开启 Team 解析为 `on`/`off`，运行时传给任务包的是 `on`/`off`/`unavailable`/`failed`（后两者按未启用提示）。
- **事件窗口可配 + 截断披露**：`eventWindowMessages` 默认 60（20–300），统一用于 `readRow` 的 `events({maxMessages, turnWindow})`、看板 `branchTokens`；`readRow` 读取 `page.hasMore` 得 `windowTruncated`。`dispatch_status`/`dispatch_wait`/`dispatch_collect` 顶层 `window: {messages, truncated}`；每支 `window_truncated`；`dispatch_collect` 摘要追加“事件窗口（最近 N 条消息）已截断：bX，更早的 Token/人工介入可能漏计”；`REPORT.md` 的 Token 节标题与逐支/窗口说明用配置值，并新增「## 口径与边界」。
- **REPORT.md「口径与边界」固定四段**：失败分类为关键词启发式；Token/人工介入只覆盖最近 N 条窗口（截断点名）；`maxWorkers` 只数派发分支、子代理另计（本插件启动以来活跃/累计）；共享工作目录、无 worktree、不自动合并、`write_scopes` 只做预检与事后冲突；开关不是安全边界（真正的边界是权限/沙箱/审批/保留路径）。
- **测试**：`verify-model` 94→101（task payload team 引导、报告窗口标题/截断/子代理/边界章节、看板子代理行）；`verify-resilience` 55→65（模拟 `agent/created`/`agent/disposed`：单层与嵌套子代理归属、dispose 后活跃降/累计留、status/board/collect agents；`eventsHasMore` 触发截断；`eventWindowMessages: 120` 配置贯穿 status/collect/REPORT；REPORT 边界章节）；合计 **356**。

## 0.7.2 修复（0.7.1 审计反馈）

- **M1 审批生命周期**：审批只在本进程仍有活等待者且未超过 `approvalTimeoutSeconds` 时阻塞 reconcile；**正常超时只收尾等待中的审批请求（`finishApproval(timeout,cancelled)`），不强行 cancel 分支**，分支随宿主 `turn/end` 收敛。插件重载/宿主重启后遗留的 pending 审批已无等待者，由 sweep 标 `expired`/`timeout`，对应仍在 `running` 的分支**先 `settleBranch(cancelled)`（释放 `maxWorkers`、依赖者 `dependency_cancelled`）再 fire-and-forget cancel**，避免宿主 cancel 触发的 `turn/end(aborted)` 抢先改写为 aborted/failed；cancel 挂起/拒绝不再阻塞 pump/spawn。`act` 对已结算/已删除分支的旧卡或已超时的活 waiter 走 abandon（`expired`/`timeout`），绝不放行 `allowed-once`；null/数组等坏记录 refused；sweep 跳过并收敛畸形记录。
- **M2 `actionCards` 晚注册**：审批按钮的 `dispatch-approval` kind 改为 `ctx.inject(['actionCards'], …)` 延迟注册；`actionCards` 服务晚于插件就绪也能注册，不再一次性抓取导致点击无处理器；`cards.register` 与 `cards.record` 均 try/catch 兜底（scope 注册/无 inject 回退都不影响审批桥启动）。
- **L1 可见性文案**：`POLICY` 与 DETAIL 等不再写“子代理完全不可见”的过期说法；改为**数量可见**（活跃/累计在 `dispatch_status` / 看板 / `REPORT.md`，0.7.0 起；内存计数、重载清零）、**对话内容不可见、不进汇总**（只读分支 `result.json`），并写清 `team: off` 不自开子代理、`on` / `inherit`（调用者已开）鼓励按需自由拆分且不设数量建议（0.7.1 已取消 ≤2）。
- **L5 先目录后 state**：`dispatch_spawn` 先创建批次目录再写 state；`mkdir` 失败直接报错，不留下孤儿 `running` 批次。
- **L7 错误分类**：补 `max_tokens` / `max tokens` 变体（→ `输出超限（max-tokens）`）与 `context deadline exceeded`（→ `连接/请求超时`）；仍是启发式。
- **0.7.4 卫生版（既列低优先项 L2/L3/L4/L6/L9 + 0.7.3 审计新观察）**：
  - `countRows(rows)` 抽出为唯一计数函数，`buildReport` / `dispatch_collect.counts` / `REPORT.md`「结果统计」/ `notifySettled` 回流摘要共用同一 status/verdict/held 规则；`notifySettled` 改为逐支 `readRow` 后 `countRows`，不再自算旧 tally；`runtime-downgrade` 文案改为“运行时未正常结束（hung/unknown/stalled/aborted/blocked）、仍在运行或结果已过时”；`needs-approval+done` 仍按结果文件计 done（明确为已知低优先语义，未改计数）。
  - 超时：`approvalTimeoutSeconds()` 有限化夹取 **0.05–604800 秒**（非法/0/NaN/Infinity→900）；`approvalTimeoutMs()` 取整；提示文案按实际值（<1 秒显示毫秒）。
  - `cards.record` 用 `Promise.resolve(...).catch(() => {})` 吞异步拒绝（同步 throw 仍 try/catch）；sweep 遇顶层 `approvals` 非 plain object（数组/null/字符串）写回 `{}`；`boardData.pendingList` 仅认 plain object；`result.open` 计数用 `openItemsOf`。
  - L4：`sendChains` 按 sessionId 串行化 prompt；`startBranchTask` 重开 drain 先把本批 `pendingSends` 一次性入链再 `Promise.all`；`dispatch_send` 直投也走同一链，故 drain 中新消息排在已入链消息之后。
  - L6：`dispatch_send` running 路径快照 `status/summarySent/summaryAttempts/startedAt`，prompt 失败时还原；`dispatch_cancel` 在 cancel 失败时还原批次摘要字段。
  - 测试：`verify-resilience` 103→115（K4 approvals 数组归一、K5 看板字符串 open、L4 FIFO 顺序、L6 失败回滚、lossless-JSON 输出卫生）；总计 **422**。L2（仅裁已决）、L3（单实例、无跨进程锁）、L9（约 600 活跃才清理、内存计数）保留并写入 README/DETAIL 限制。
- **L8 报告口径**：`status==='failed'` 单独计入 `counts.failed`，逐支标题为「失败（运行时；自评：…）」（不再写“按部分完成计”），`runtime-downgrade` 只统计非 failed 的 hung/unknown/stalled/aborted/blocked + done/partial（及 still-running/stale）并计入 `counts.partial`；`REPORT.md` 新增「## 结果统计」节；`dispatch_collect` 摘要新增「失败 N」且 JSON 返回 `counts`（含 `failed`）；逐支「遗留」同时支持字符串与字符串数组 `open`。
- **L10 看板路由范围**：`GET /api/dispatch-board.data` 走宿主 owner 鉴权（非 owner 401/403），但对 owner 全局只读可见所有批次的标题/目标/摘要/审批原因，不是跨会话机密（全局看板设计例外）；写操作仍按批次归属。

- **0.7.3 真实宿主验证修正**：真实批次 `d-0b2fc7b01eb2` 收集后，b5 会话因晚到活动再次处于运行态——此时 `entry.state==='settled'` 且 `outcome==='done'`；原 `readRow` 仅在事件窗口读不到/未知时才把 done 归 `idle`，导致 `dispatch_status` 报 `running`、`dispatch_collect` 报 `still-running` 并降级 partial，与看板/durable outcome 不一致。现改为：只要 `entry.state==='settled'` 且 `outcome==='done'`，`effectiveStatus` 一律 `idle`（durable outcome 优先；晚到活动不翻转批次）；新增 `verify-resilience` K5 覆盖 status/collect（model 114 / bridge 47 / resilience 103 = **410** 项）。
- **QA 后加固（lead 合入，0.7.2）**：独立红军 QA 发现并修复——① `abandonApproval` 改为先 `settleBranch(cancelled)` 再 fire-and-forget cancel（消除宿主 cancel→`turn/end(aborted)` 竞态与 cancel 挂起阻塞 pump/spawn）；② `act` 增加超时/分支存活校验，已结算/已删除分支旧卡不再 `allowed-once`，null/数组坏记录 refused；③ `cards.register` try/catch；④ L8 failed 桶只计 failed、标题「失败（运行时；…）」、`runtime-downgrade` 排除 failed/queued/cancelled、`REPORT.md` 增「## 结果统计」、collect 返回 `counts`；⑤ 补 M1 竞态/挂起 cancel/旧卡/null 记录与 L8 标签/统计测试。

## 0.7.7 workspace 归属（DSH 0.4 侧栏分组）

- DSH 0.4 侧栏按 Workspace 记账分组：`workspaceRegistry` 中某 workspace 的 `sessionIds` 不含普通会话时，该会话显示在「未分组」。
- DSH API 约束：`session.create({ workspaceId })` 会把 cwd 设为该 workspace 默认环境的主目录；`session.create({ cwd })` 保留自定义目录但不自动挂 workspace；两者不能同时传。因此 `dispatch.cwd` 命中 workspace 根目录时走 `workspaceId`，是子目录时只能走 `cwd` 并在创建后补挂。
- 0.7.7 实现：`findAncestorWorkspace(registry, cwd, callerId)` 在精确 `resolveByPath(cwd)` 未命中后，遍历 `registry.list()` 并以 `environments.mainDirectory(w.defaultEnvironmentId)` 为主目录，按 `path.relative` 判断是否包含 `cwd`；优先选择 `resolveBySession(callerId)` 命中的调用者 workspace，否则取最深祖先。命中时批次记录 `groupWorkspaceId`（不设 `workspaceId`）。
- `attachBranchToWorkspace(dispatch, sessionId)`：分支 `session.create({ cwd })` 成功后，按 `groupWorkspaceId` 取 workspace（取不到或旧批次没有该字段时按 `dispatch.cwd` 重新查找），调用 `workspace.attachSession(sessionId)` 把会话加入 Workspace 记账；不改会话 cwd/历史。`attachSession` 只写 workspace 的 `sessionIds`（`dsh-workspace` 实现），因此不影响运行中的 Agent。
- 失败策略：缺少 0.4 workspace 接口（旧版 DSH）、无祖先 workspace、workspace 已删除、attach 抛错都静默退回 cwd-only 会话；分组是 best-effort，绝不让分支失败。旧批次尚未启动的排队分支在创建时会按同一规则补挂；已经存在的分支会话不回溯移动。
- 测试：`verify-host` 85→89（子目录 cwd 创建并 attach；精确根目录仍走 `workspaceId` 且不重复 attach；attach 失败不阻断分支）；合计 **426** 全过。

## 0.7.10 主动压缩（proactive compaction）

- **问题**：DSH 自带压缩只在压力接近上限时触发（默认约 `min(W×0.9, W−32768)`，v0.4 起按 `agent/pre-step` 压力检查）；分发者与多次续派的分支仍会在阈值前累积大量旧历史，token 成本高、也更容易反复触顶。插件不改宿主压缩配置，只在更低压力点主动调用同一压缩服务。
- **分发者触发**：`session/event` 的 `turn/end` → `readState().modes[sid] === true` → `scheduleDispatcherCompaction(sid)`（首试 400ms；busy 时 1500ms/3000ms 重试，最多 3 次；同会话 timer 去重）→ `tryProactiveCompact` 查 `ctx.get('compaction')`、`ctx.get('tokenMeter')`、`ctx.agents.get(sid)`，`shouldProactivelyCompact(contextPressure(agent.session), compactRatio(cfg))` 为真、agent 空闲（`runMaintenance` 可用）→ `compaction.compactNow(agent, signal)`；`AbortController` 120 秒超时。
- **分支触发**：`dispatch_send` 重开已结算分支进入 `startBranchTask` 时，在入队续派 prompt 前 `void tryProactiveCompact(entry.sessionId)`：`compactNow` 同步进入 `runMaintenance` 维护期，prompt 经 `agent.followup` 排队并在压缩结束后由宿主自动唤醒（DSH 0.4 行为）；压缩失败/超时/无服务时续派照常进行。
- **冷却与边界**：`compactAttempts` 内存表按 session 记录 `lastAt/inFlight`；`compactCooldownSeconds`（默认 60）只约束非 busy 尝试，busy 回滚 `lastAt` 以便重试；`0` 关闭冷却；`proactiveCompact:'off'` 关闭两处自动触发（任务包/POLICY 文案照旧）；只减小模型上下文，不改事件日志；运行中分支不强行中断。
- **可观测**：`/dispatch status` 显示「主动压缩：开（上下文压力 ≥ 60% 时…）」或「关」；失败与缺服务静默，不写 state、不进 REPORT、不影响 collect/队列。
- **测试**：`lib/compact.js` 纯策略 5 项 + `scripts/verify-compact.mjs` 18 项宿主接线（分发者超/低于阈值、冷却、busy 重试、模式关、分支续派前压缩顺序、任务包/POLICY、off 开关、无 compaction 服务）；`verify-model` 120→121；合计 **518** 全过。

## 0.7.9 分发者轻量协调守卫（lead guard）

- **问题**：分发者主会话自己做了大量重活（读文件、跑命令、反复项目审计），加上高频 status/wait 轮询，导致主会话日志/上下文快速膨胀；分支本身不会把历史倒进来，但主会话自己的执行历史会。
- **两层**：① POLICY 增加强建议：分发者只做拆解、派发、改派、等待/收集、合并与汇报；重读/跑命令/构建测试/项目审计交给分支或 subagent；wait 长 timeout、少次调用；历史已长时新开分发者会话（能力库按 workspace 保留）。② 默认 `leadGuard: 'block'` 硬守卫。
- **硬守卫实现（lib/lead-guard.js + ctx.tools.guard）**：DSH `tools.guard(fn)` 在 exec pre-execute 策略/审批之后、真正派发之前同步求值；返回字符串即拒绝并作为原因反馈给模型，返回 undefined 放行（宿主无 `guard` 时不注册，退回 POLICY 建议）。策略：仅当 `state.modes[agent.id] === true`、且 `state.dispatches` 中有 `ownerSessionId === agent.id` 的分支状态为 running 或 queued、且工具名属于重活集合时拒绝；异常状态一律放行（不误伤）。重活集合：`ops_bash`、`ops_inspect_local_file`、`ops_grep`、`ops_glob`、`bash`、`pwsh`、`terminal_send`、`read`、`read_file`、`grep`、`glob`。放行：`dispatch_*`、`subagent`/`subagent_fork`、`send_message`、`apply_patch`/`edit`/`write`/`present`、非分发者会话（其它会话/分支/子代理）、分发者名下无 running/queued 分支时、以及分发模式关闭/临时 `/dispatch off`。
- **拒绝反馈**：列活跃分支（最多 4 个，其余计数）、说明“分发者只做轻量协调”，指示用 dispatch_spawn/dispatch_send 委派或用 subagent/subagent_fork，并明确 escape hatch：先 `/dispatch off` 直接做，完成后 `/dispatch on`；并说明分支/子代理不受限。
- **配置**：`leadGuard: 'block'`（默认）或 `'off'`（关闭硬拦截，POLICY 建议仍生效）。守卫只读状态、不改状态、不占分支名额。
- **测试**：新增 `verify-lead-guard.mjs` 12 项；`verify-host` 99→101；合计 **494** 全过。

## 0.7.8 自愈自成长（能力上报 → 能力库 → 按需注入）

- **目标**：分支完成后主动把可复用方法/脚本/模板/踩坑报到 result.json；插件持久化为 workspace 级能力库，并在之后同 scope 分支的任务包中按相关性注入少量条目，减少后续分支的重复读文件/重复验证/重复审计，降低重复 token 消耗。
- **结果契约**：`buildTaskPayload` 在 `learnSkills !== false` 时把可选 `skills` 数组写入结果契约 JSON 示例，并加一条说明：最多 3 条、只报已验证可复用能力、`path` 必须在任务目录内且存在；`skillsEnabled:false` 时同时去掉字段、说明与历史能力注入。`skills` 不参与 `classifyResult` 的有效性判定（坏 skills 不使 result 变成 invalid）。
- **能力库（lib/skills.js）**：scope key = `ws:<workspaceId|groupWorkspaceId>`，否则 `cwd:<真实路径>`；文件 `<state 目录>/skills.json`（默认 `$DSH_HOME/storages/dsh-dispatch/skills.json`），结构 `{version:1, scopes:{scope:{updatedAt, skills:[...]}}}`；条目 `{name,kind,summary,when,tags,evidence,path?,cwd?,source,createdAt,updatedAt,uses}`。`loadSkillLedger` 遇坏 JSON/非对象/超 2MiB 会把文件 rename 成 `.corrupt-<timestamp>` 再返回空库（自愈），写入用临时文件 + rename。
- **收获（dispatch_collect 且 write=true、skillsEnabled）**：遍历 rows，只处理 `row.result.status==='done'` 且 `target!=='changed'|'aborted'`、且分支状态不是 failed/cancelled/queued 的结果；`normalizeSkill` 支持对象与字符串（字符串按 method），kind 限定 `method/skill/script/template/pitfall/check`（未知回退 method）；name ≤48、summary ≤240、when ≤160、tags ≤5；`path` 必须是任务 cwd 内相对路径且真实存在（越界/不存在/绝对值/超 2MiB 直接丢弃 path，保留能力主体）；同名（大小写不敏感）原地更新内容并刷新 updatedAt/source（自愈覆盖），完全未变计 unchanged；无效项计 skipped；每次收获先 TTL 淘汰（默认 90 天未更新）再按 uses/updatedAt 截断到 `skillsMaxPerScope`（默认 200）；无任何能力且原来无 scope 时不写文件。结果通过 collect 的 `skills` 对象与 REPORT「## 可复用能力」节返回。
- **注入（startBranchTask）**：`capabilitiesForBranch` 读取能力库，按该支 `title+goal+acceptance` 与条目 `name+kind+tags` / `when+summary+evidence` 做 token 重叠计分（小写英文/数字 token + 中文 bigram；stop words 过滤），仅 lexical score>0 才参与，cwd 同路径 +2、同 workspace 内互为祖先 +1；按 score→uses→updatedAt 排序取 `skillsMaxInject`（默认 5，上限 12）；被选条目在写任务包前 `uses++`（同一次 spawn 的每个分支分别计数）；注入内容含 kind/name/summary/when/artifact（artifact 由 `artifactOf` 重新校验存在且在 cwd 内；不存在则不显示路径）。能力库为空/无命中时不注入，任务包为零额外内容；提示明确“先核对适用性，不适用忽略，不复述清单”。每段文本都被 `md()` 压平/截断，不能伪造新章节；能力条目全部来自 result.json 的字符串，按数据处理。
- **可观测**：`dispatch_collect` 输出 `skills:{enabled,harvested,added,updated,unchanged,skipped,scope_total,saved,learned:[{kind,name,summary,when,artifact?}],error?}`；摘要仅在有新增/更新时追加“可复用技能 +A/更新 U（库 N 条）”；REPORT「## 可复用能力」列出最多 12 条；`/dispatch skills [关键词]` 列当前 scope 前 15 条（query 为空按 uses/updatedAt 排序）。
- **配置与关闭**：`skillsEnabled`（默认 true）、`skillsMaxInject`（默认 5）、`skillsMaxPerScope`（默认 200）、`skillsTtlDays`（默认 90）。
- **边界**：不联网、不自动执行/安装能力；能力只是提示，不替代测试/验证；不回溯移动已结束会话；旧批次若无 skills 字段不会被凭空生成；坏能力/坏库 best-effort 自愈不影响派发/收集；多 host 并发写能力库无跨进程锁（与 state 的 L3 限制一致，单 host 为主）。
- **测试**：`verify-skills.mjs` 38 项；`verify-model` 114→120；`verify-host` 89→99；合计 **480** 全过。

## 复核修正（0.5.1：4 个独立复核代理后的加固）

- **人工介入/过时误报（高）**：DSH 把 `runtime-context` / `time-context` / `skill-catalog` / `action-cards` 等系统提醒也记成 `user/message`（无 rpcId）。`foldBranch` 现在只在 `source.kind === 'user'` 且 rpcId 不以 `<dispatchId>:<branch>:` 开头时计 `foreignMessages`/`lastForeignTime`；系统注入不再把每支误标 ✋ 或让长任务误判 `result-stale`。
- **reconcile 重写（高）**：
  - 读状态前先看 `state.approvals` 是否有该会话的 pending 审批（用户还没点按钮卡）→ 直接跳过，不结算。
  - `await state()` 前记录 `startedAt`；await 之后用 `roundStillRunning()` 重读状态，若分支已换轮（settled 后又被 `dispatch_send` 重新打开）则丢弃旧样本，避免误结算新回合/删掉 `pendingSends`；`reconcileState` 按 `startedAt` 分轮。
  - 只有 `isSessionMissing(error)`（`code === 'session/not-found'` 或消息含 session not found）才走“连续两次 + 至少 grace（`reconcileAfterMs`，默认 3000ms）→ failed（`会话不存在/已删除`）”。其它 `state()` 异常是瞬态：不标失败，连续 ≥6 次且历时 ≥20s 才 fail closed 为 `状态读取失败`；恢复后清零。
  - `state.running=true` 或 `pendingInput`/`queue` 非空 → 继续等。否则读最近事件找**时间 ≥ `startedAt` 的最后一个 `turn/end`**：completed→done；error→failed（`reasonMessage`）；max-tokens/forked/未知→failed；aborted/blocked 按 kind。没有该轮 `turn/end` 时：冷会话（`active:false`）→ `failed`（`会话中断/已卸载`）；仍连接的 idle Agent 等下一 tick，绝不推断 done。
  - `outcomeFor`：仅 completed → done；error→failed；aborted/blocked/interrupted 原样；max-tokens/forked/未知一律 failed；`classifyError` 把 `max-tokens` 归为 `输出超限（max-tokens）`。
- **其余**：
  - `dispatch_status`/`dispatch_cancel`/`dispatch_collect`/`dispatch_wait` 等 durable outcome 优先：已 settle 的 failed/cancelled/blocked/aborted/interrupted 覆盖缺失事件窗口；settled done 在窗口读不到/未知时归 `idle`（不降级 partial）。`foldBranch` 里 live（`state.running===true`）优先于窗口内旧的 `turn/end` error/aborted/blocked（长回合把本轮 `turn/start` 滚出窗口不再误报 failed）。
  - `buildReport`：`status==='failed'` 单独计 `failed`（标题「失败（运行时；…）」，不再算 partial/done，也不再重复记 `runtime-downgrade`）；hung/unknown/stalled/aborted/blocked 与 done/partial 冲突时计 `partial` 并记 `runtime-downgrade`；`REPORT.md` 增「## 结果统计」节；`dispatch_collect` 返回 `counts`。
  - `dispatch_cancel`：分支不是 `running`/`queued` 时直接返回 `accepted:false`，不重置批次状态/`summarySent`，不再把已收集批次变回 running。
  - `dispatch_wait` 固定第一次解析出的 `dispatch_id`（未传参时不会在轮询中切到别的批次）。
  - Token：`cacheWrite` 纳入 status/collect/report 聚合与 REPORT 逐支/合计行（非零显示），分项之和=合计；`steps` 明确为窗口内 assistant/message 条数。
  - 看板：`probeSessionAlive` 只有 `isSessionMissing` 才判丢失并用 15s 缓存；瞬态读错保留上次/按存活显示；`legacy` 徽标一律“历史/已结束”；默认隐藏 `orphaned || legacy`（计数并集）；运行中分支 Token 4s、非运行 15s 缓存。
  - 文案：`POLICY` 的批量口径改为“一次最多 16 支、同时最多 4 支在跑”；`buildTaskPayload` 规则写明“除非任务/用户明确说不要提权或绕过”。看板显示名 0.5.1 改为「贪心包工头任务看板」（内部 id/路由/NS 不变）。

## 审批桥（0.3.0 → 0.3.1 按钮卡片 → 0.4.1 自动引导）

- **为什么需要桥**：分支继承到 `ask` 时，审批请求默认由 Web 原生应答者在**分支自己的对话**里弹窗；用户在看主对话时看不到，分支会一直阻塞。桥把命中已派发分支的 `approval/request` 接管，改为在发起会话里出按钮卡片，由用户点击决定。
- **应答者顺序**：`ctx.on('approval/request', …, { global: true, prepend: true })`。`global` 绕过 agent-scope 过滤以收到各分支的请求；`prepend` 插到宿主 `api-remotes` 原生转发器之前，否则原生应答者可能先认领（只在分支会话里弹窗）。仅 `req.agent.id` 属于状态里记录的分支会话才接管，其余 `next()` 交还原生应答者。
- **生效条件**：`approvalBridge !== false`，且分支继承到的审批策略为 `ask`（`never` 由宿主 `approval` 服务在应答者之前直接 `rejected`，桥看不到）；且工具显式申请提权（入口见下节）。
- **流程**：桥生成 `ap-…` 审批 id → 写 `state.approvals`（pending，保留最近 100 条）→ 向 `ownerSessionId` 发 `prompt`（requestId 含 `<批次>:approval:<id>`）并等待，消息内含 `action-card` 模板 → 发起会话模型在回复末尾写 ```` ```action-card ```` JSON（`action: "dispatch-approval"`, `title`, `brief`, `details.approvalId`）→ 宿主投影把该围栏变成 proposal（每回合限一张，cardId = 该 assistant 消息 id）→ `client.js` 用 `ctx.inject(['actionCards'])` 注册 `dispatch-approval` 卡片 body，渲染「允许一次 / 拒绝」→ 用户点击走 Remote `actionCards.act(agent=发起会话, cardId, verb)` → 插件 kind `act` 校验 `record.ownerSessionId === agent.id`、审批仍 pending → 结束等待并把 outcome（`allowed-once` / `rejected`）返回给等待中的 `approval.request`，同时 `actionCards.record` 记录卡片 phase。0.7.2 起（M2）插件端的 `dispatch-approval` kind 也改用 `ctx.inject` 延迟注册：`actionCards` 服务晚于插件就绪也能注册，不再一次性抓取导致点击无处理器。
- **不可代批**：`dispatch_approve` 工具在 0.3.1 已移除；模型没有任何工具能直接结案审批，只能按桥消息写卡片（不写/用户不点 → 900 秒后审批请求超时 `cancelled`（正常超时不强行 cancel 分支；分支随宿主 `turn/end` 收敛），fail closed）。已决策后再点不会翻转；过期/重载后点击得到 `timeout`/`expired`/`refused`。**生命周期与重载（0.7.2，M1）**：只有本进程仍有活等待者且未超时的 pending 审批才阻塞 reconcile；插件重载/宿主重启后遗留的无等待者 pending 审批会被 sweep 标 `expired`/`timeout`，对应仍在 `running` 的分支被 cancel 并结算为 `cancelled`（释放 `maxWorkers` 名额、触发批次结算/回流）；旧卡片不再能放行。
- **超时与取消**：`approvalTimeoutSeconds`（默认 900）；请求 `signal` abort → `cancelled`；正常超时只收尾等待中的审批请求（不强行 cancel 分支）；重载遗留的 pending 由 sweep 先结算分支 `cancelled` 再异步 best-effort cancel；桥消息投递失败 → 清理 pending 并 `next()` 回退原生应答者。
- **kind 细节**：`details` 用本地结构校验 `safeParse`（`approvalId` 匹配 `ap-[0-9a-z]{6,32}`，不引 zod）；`verbs: { allow:{}, reject:{} }`；`openPhases: []`；`act` 在未知 id / 非 owner / 未知 verb 时 `refused`，在已决策或超时时 `settled` 为对应 phase。`bridge` 订阅发生在插件 apply 时，测试 fake ctx 可捕获。

### 审批系统 Toast（0.6.0）

- 与「黑心包工头」卡住提醒同一路：宿主 `@local/dsh-desktop-kit` 注册的 `notify` 工具（PowerShell Windows Toast；黑心包工头通过 `ctx.tools.get('notify').execute({title, body}, stub)` 调用）。
- 本插件在 approval bridge 创建 pending 审批后、发桥消息前调用 `approvalToast(dispatch, entry, approvalId, toolName, reason)`：仅当 `cfg.approvalNotify !== false`、`ctx.tools.get` 返回带 `execute` 的 `notify` 定义时，构造 heixin 同形 stub exec（`callId/name/arguments/signal/deferContext/concludeTurn`）并 `Promise.resolve().then(() => notify.execute({title, body}, stub)).catch(() => {})`——**fire-and-forget、best-effort**，Toast 失败/抛错/缺失/被关闭都不阻塞审批、不改变 outcome；每个 approval 只发一次（不随看板/状态轮询重复）；`notify` 工具本身在非 Windows 或 `notify:false` 时只返回文本，不会弹。
- 标题 `贪心包工头 · 待审批（分支 bN）`；正文 `分支 bN 请求执行「tool」：reason（截 180 字）。回到发起对话，在卡片上点「允许一次」或「拒绝」（审批 ap-…，批次 d-…）。` 不改审批链路/不暴露额外权限；专注助手或通知设置可能丢弃横幅（和黑心包工头同样限制，无法从进程确认用户看到）。

### 沙箱拒绝提示（0.4.1）

- DSH 的审批只在工具显式申请提权时发生；为了让“权限不够”自然走到桥，而不是靠用户口述参数：
  1. `POLICY_APPROVAL`（dispatch 开启且 `approvalBridge !== false` 时追加到发起会话的 system prompt）：收到桥消息就照模板写 `action-card`、不得替用户点卡；不得在用户未要求时禁止分支申请提权；说明用户拒绝/超时后不得绕过。
  2. 分支任务包：被沙箱拒绝且确属完成目标所必需时**无需等用户额外指示**，用同一工具带 `sandbox_permissions`（默认 `danger-full-access`，只读时 `workspace-write`）+ `justification` 重试一次；被拒/取消/无通道不得绕过，按 `blocked` 收尾。
  3. `ctx.on("tools/post-execute", …, { global: true, prepend: true })`：先 `await next()` 取得内层决定并尊重已有 `block`；仅处理 `exec.agent.id` 命中运行中分支、工具属于 `ops_bash/bash/pwsh/write/edit/apply_patch`、参数里**尚无** `sandbox_permissions`、结果文本匹配沙箱拒绝模式（`is denied` / `access is denied` / `permission denied` / `EACCES` / `EPERM` / `read-only file system` / `operation not permitted` / `[sandbox:`）的调用；返回 `{kind:"block", feedback:[原结果 + 【权限不足时的下一步】]}`。已带提权参数的尝试不会再次提示（避免循环）；只读/非分支/普通失败原样放行。

## 进度：不问、不唤醒

**主对话不轮询分支的对话内容**。`dispatch_status` 只读两样东西：

1. `sessionController.state`（被动状态：`running` / `queue` / `pendingInput`）——不唤醒、不消耗 token；
2. `sessionController.events` 的近期事件，折叠成一行：轮次、步骤、最近工具、最近结论首行、改动文件数、空转时长。

状态机与判据（写死，不靠模型感觉）：

| 状态 | 判据 |
|---|---|
| `queued` | 尚未开工（新分支等 `maxWorkers` 名额或依赖未满足）；续派等位（已有会话、消息在 `pendingSends`）同样显示 `queued`（`readRow` 专门处理） |
| `running` | `running=true` 且空转未超阈 |
| `waiting` | 有一个在飞的 `wait_agent` 调用（按 callId 跟踪；对应 `tool/result`、新回合、插话即清除）且未超 hung 阈值——在等自己的子代理，不是空转 |
| `stalled` | `running=true` 且空转 > `stalledSeconds`（默认 90s） |
| `hung` | `running=true` 且空转 > `hungSeconds`（默认 300s） |
| `needs-approval` / `needs-question` | `pendingInput` 非空 |
| `failed` | 最近 `turn/end` 的 reason 是 error |
| `aborted` / `blocked` | 对应 turn/end reason |
| `cancelled` | 排队/等位中被取消（`dependency_failed` 或 `cancelled_by_user`）；开工失败落 `settled/failed` 并记录 `error`，不是 cancelled |
| `unknown` | 读不到状态/事件，或 `running` 但一条事件都没有——不假装健康，记缺口 |
| `idle` | 已结束且没有待处理输入 |

进度主体仍是**按需拉取**（模型在需要时调 `dispatch_status`），不逐支注入上下文——N 支并行时把进度全塞进主对话，上下文会先爆。0.2.0 起增加了侧边栏「贪心包工头任务看板」（每 4 秒轮询只读数据）与**批次结算汇总回流**（整批全部终态或续派新一轮全部终态后只推一条 `summary` 消息）；仍未做逐支的待审批/阻塞/空转推醒。

## 汇总：只认事实与自证

`dispatch_collect`：

1. 读每支的 `result.json`；读不到就是**缺口**，不算完成。
2. **严格校验结果文件**：`status` 必须在 `done/partial/blocked/aborted` 白名单内（大小写不敏感，会被归一），`target` 必须是 `unchanged/changed/aborted`（缺省按 `unchanged`），`done/partial` 还必须有非空 `summary`。文件缺失或 JSON `null` 记 `missing`（缺口 `no-result`）；空对象、未知状态、数组/数字/字符串等非对象或 `done/partial` 缺 `summary` 记为 `invalid-result` 缺口——不允许“空文件也能算完成”。
3. 用 `target` 判定：`changed` 表示被改向，原目标不计入完成；`aborted` 记为中止。**干预不污染汇总**，因为汇总不缓存计划，只读终态与自证。
4. 结果文件里的 `branch` 与所在目录不符 → `wrong-branch` 缺口（防止两支互相对调结果）。
5. 运行时 `failed` 与自评 `done/partial` 冲突时，分支标题为「失败（运行时；自评：…）」、只计入 `counts.failed` 并记 `failed` 缺口（不再写“按部分完成计”）；`hung/unknown/stalled/aborted/blocked` 与自评 `done/partial` 冲突时，降级为“完成（运行时未正常结束，按部分完成计）”，计入 `partial` 并记 `runtime-downgrade` 缺口。
6. 在等审批（`needs-approval`）也是缺口：分支不会自己过审批。分支的审批请求会由审批桥转到发起会话（见“审批桥”）；若 collect 时它仍在等（例如卡片未点），如实记缺口。0.7.2 起，审批只在本进程有活等待者且未超时时阻塞 reconcile：超时按 `cancelled` 收尾；插件重载/宿主重启遗留的无等待者 pending 由 sweep 标 `expired`/`timeout`，对应 `running` 分支被 cancel 并结算 `cancelled`，不再永久挂在缺口里。
7. **人工介入**：分支里收到不是本插件派发的 `user/message`（按 `source.rpcId` 是否以 `<dispatchId>:<branch>:` 开头判断）→ 记 `human-intervention` 缺口；`dispatch_status` 看板给该支标 ✋。
8. **结果过时**：`result.json` 的 mtime 早于最近一次人工消息或 `turn/start` → 记 `result-stale` 缺口，该支的 `done/partial` 一律降级按“部分完成”计，告警标 ⚠。
9. **仍在运行**：状态还是 `running`/`waiting` 但目录里已有 `result.json` → 记 `still-running` 缺口，现有结果不算完成。
10. 冲突检测：路径先规范成小写、正斜杠、去 `./`，再按文件收集**所有**改过它的分支（不是只跟第一个拥有者比）；同一支内重复只算一次，冲突数按“有交集的文件”计。**优先用宿主侧的改动摘要**：`workspace/changes` 事件只带 `turn`，真正的文件与 `+added/-deleted` 由 `workspaceChanges.summary(sessionId, seq)` 按事件 seq 提供，同一文件跨轮累加；实测与 `result.json.files` 自报取**并集**参与冲突判定。拿不到摘要时（会话已释放、宿主重启过、该轮无变更）退回自报，并在报告里标注“分支自报”。
11. 排队中 / 等位中被取消的分支分别记 `queued` / `cancelled` 缺口，不计完成；续派重开的新一轮若未全部结算，`dispatch_collect` 仍可写临时报告，但批次状态保持 `running`（只有全部 `settled` 才置 `collected`），以免吞掉结算后的汇总回流。
12. 输出 `REPORT.md`（写在批次目录），返回 `board` / `gaps` / `conflicts` / `summary`；`write_report:false` 时返回 `written:false` 与空路径，不谎报“报告已写”。

缺口与改向**永远显式列出**，不静默合并。

**检测窗口**：人工介入/过时/still-running 的判定基于 `sessionController.events` 取到的最近 60 条 `user/message` + `assistant/message` 消息窗口（`maxMessages: 60`；工具/步骤/回合/改动等事件不计消息数，但随窗口一起返回并参与判定）。请求里的 `turnWindow{minMessages:60,minTurns:2}` 与 `maxMessages` 同为 60 时不会先于上限触发，实际等价于“取最近 60 条对话消息”。更早的插话可能滚出窗口而漏报 `human-intervention`；`result-stale` 由最近回合/消息时间与 `result.json` 的 mtime 比较得出。

## 状态文件与开关的诚实说明

- `state.json` 每次读前校验大小（1 MiB 上限）与顶层形状；损坏的文件被改名为 `.corrupt-<时间>` 后按空状态继续，不会把插件打成永久 DoS，也不会静默覆盖原文件。
- 变更前重新读盘（按 mtime+size 判断），避免同机两个宿主进程互相覆盖批次登记。
- **开关不是安全边界**。在 danger-full-access 下模型可写 `~/.dsh`，它完全可以自己改这个文件把开关打开。开关的作用是“别在我没同意的时候派活”，真正的边界是归属校验、目录 containment、权限只收窄不放大、保留路径/写范围预检、审批桥（按钮卡片由用户点击）与默认的 fail-closed 超时。别把 `/dispatch on` 当成权限控制来宣传。

## 明确不做 / 尚未做

- 会话面板开关 UI（命令/工具切换已有）；侧边栏「贪心包工头任务看板」已做（0.2.0，0.5.1 更名）。
- 审批门（派发侧动作的执行前人工确认）：尚未（分支提权审批桥已实现，见上）。
- 逐支进度的自动推醒（待审批/阻塞/空转）：尚未；批次结算汇总回流、`dispatch_wait`、侧边栏轮询看板已做。
- worktree 隔离：v2。v0 的 `cwd` 必须是本会话目录内的一个参数，要给不同子目录只能分多次派发。
- 队列手术（改/删未消费排队项）：v1（`sessionController.updateQueue`）——v0 的 policy 已不再承诺它。
- 跨工作区寻址：不支持，靠 `sessionId` 直查。
- 反归档：v0 没有 unarchive，归档前想清楚。

## 已知风险

- 宿主对“普通会话创建”的接口没有权限参数，v0 通过 `permissionPresets` 在创建后回写实现继承（见“权限”一节）。
- `events` 读取对冷会话要走持久化，深层历史会慢；v0 取最近 60 条 user/assistant 消息窗口（工具/步骤事件随窗口返回，不计数），更早的历史不参与进度与介入判定。
- 状态判定依赖事件时间戳；工具执行很久不产生事件时会被判 `stalled`。这是**有意的报警**，所以也会进「缺口」——它表示“需要看一眼”，不等于失败。
- 开关状态存在 `$DSH_HOME/storages/dsh-dispatch/state.json`，删掉该文件等于全部关闭并丢失批次登记（分支对话本身不受影响）。
- **并发名额只覆盖派发分支**：分支内部的 `team: on`/自带 `subagent` 子代理、你直接进分支打字唤醒的回合、以及向 `running` 分支发 `queue` 消息触发的下一轮都不计入 `maxWorkers`；续派到已结算分支在新一轮等位/运行期间会占名额。要更严的全局上限需要配额/子代理总量控制（未做）。
- **审批桥的生效面**：只在分支继承到 `ask` 审批策略时触发（`never` 在宿主应答者之前直接被拒）；卡片由发起会话的模型按桥消息写 `action-card` 产生，模型漏写/用户不点则 900 秒后按 `cancelled`（fail closed，不可被模型代批）。0.7.2 起（M1）：审批只在本进程有活等待者且未超时时阻塞 reconcile；插件重载/宿主重启遗留的无等待者 pending 会被 sweep 标 `expired`/`timeout`，对应 `running` 分支被 cancel 并结算 `cancelled`（释放 `maxWorkers` 名额），旧卡片不再能放行（显示失效）；插件端 `dispatch-approval` kind 用 `ctx.inject` 延迟注册，`actionCards` 晚到也能注册（M2）。`dispatch_approve` 工具已在 0.3.1 移除。
- **沙箱拒绝提示是文本启发式**：`tools/post-execute` 对六种可提权工具的结果文本匹配 `is denied` / `access is denied` / `permission denied` / `EACCES` / `EPERM` / `read-only file system` / `operation not permitted` / `[sandbox:`。它只作用于运行中的派发分支、且参数里尚无 `sandbox_permissions`；普通输出里恰好包含这些词时可能多给一次“下一步”提示（不改变权限、仍需用户点卡片）；已带提权参数的尝试不会再次提示，避免循环。
- **看板/汇总的轮询边界**：看板只在面板打开时每 4 秒拉取；批次汇总只发一次（`summarySent`），失败最多重试 3 次后放弃；发起会话被归档/删除时汇总无法送达，只能靠看板或 `dispatch_status` 查看。
