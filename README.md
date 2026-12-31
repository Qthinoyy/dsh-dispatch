# 贪心的包工头（dsh-dispatch）

把一个任务分发给多个**独立的主对话**并行执行——不是子智能体，侧栏里就是普通对话，你能随时点进去打字、批准、接管。收尾时按结果文件与运行时状态汇总，缺口显式列出。

技术包名 `@ouyangqiusheng/dsh-dispatch`；「贪心的包工头」是它在插件页与文档里的显示名。

兼容 DSH `>=0.3.0-rc.1 <5.0.0-0`；`0.3.0-rc.1` 起的旧版本保留支持，`0.4.0-rc.1` 已在真实宿主上完成派发、等待、汇总全链路验收，5.0.0 之前版本按同一 DSH API 面声明确认可加载。

默认关闭，按对话开启。

> **每个新对话都要先开一次。** 开关记在会话 id 上（`~/.dsh/storages/dsh-dispatch/state.json` 的 `modes`），新对话默认是关的：工具和 `/dispatch` 命令都在，但派发/投递/汇总会被拒绝，直到在那个对话里发一次 `/dispatch on`（或让模型调 `dispatch_mode`）。

## 用法

```
/dispatch on        ← 新对话里第一步先做这个（开启本会话的分发：工具 + 约定）
/dispatch status    看开关与批次
/dispatch-status    同上，但裸发即可（不带参数、不进入等待参数状态）
/dispatch off       关闭（已派出的对话继续运行）
```

工具始终在工具列表里，开启后可用（共八个）：

| 工具 | 作用 |
|---|---|
| `dispatch_spawn` | 一次建齐 N 支（默认上限 16，可按 `depends_on` 串依赖）：各自的目标、完成判据、可写范围、结果文件路径；超过 `maxWorkers` 的排队等空位 |
| `dispatch_mode` | 开/关本会话的分发模式（开关关着也能调，斜杠命令不可用时的兜底） |
| `dispatch_status` | 进度看板：状态、轮次、最近工具、改动文件数、空转时长、失败原因与分类、Token 用量；人工介入标 ✋、结果过时标 ⚠。读取时也会顺带触发一次失效会话的收敛 |
| `dispatch_wait` | 阻塞等待某批全部分支结算（默认 30 秒、最长 300 秒）；结算后返回当前看板与逐支状态，随后 `dispatch_collect`。超时返回 `timed_out: true`，不取消分支 |
| `dispatch_send` | 往某一支投话：`queue` 等当前轮结束，`steer` 立刻纠偏；对**已结算**分支再发会**重开批次**（重新占并发、重置汇总，新一轮结算后再回流一条新汇总） |
| `dispatch_cancel` | 取消某一支当前轮（不清空排队） |
| `dispatch_collect` | 汇总：读结果文件 + 运行时状态 + 人工介入/过时判定 + 失败原因/分类 + Token 合计，产出 `REPORT.md` 与缺口清单 |
| `dispatch_archive` | 把整批分支归档（分支日志仍可读；从未建成分支的空批次会被直接剪除） |

关闭状态下这些工具仍在列表里（v0 不做按会话隐藏），`dispatch_mode` 与 `dispatch_status` 仍可调用，其余每次调用都会被拒绝并提示先用 `/dispatch on` 开启；分发约定也不会注入。

## 一次典型流程

1. `/dispatch on`
2. “把这三件事并行做了” → 模型调 `dispatch_spawn`，侧栏出现三条 `[d-xxx/b1] …` 对话
3. 它继续做别的事，需要时 `dispatch_status` 看一眼
4. 某支跑偏：`dispatch_send`（`steer`）纠偏；或直接点进那条对话自己说
5. `dispatch_collect` → `<cwd>/.dsh-dispatch/<批次>/REPORT.md`

## 并发队列、依赖与批次回流（0.2.0）

- **并发上限 `maxWorkers`（默认 4）**：同一时刻全机器最多这么多分支在跑（`running`），其余分支处于 `queued`，按批次先后 FIFO 排队；某个分支的回合结束（`turn/end`）后自动补位。排队中的分支**还没有创建会话**——开工时才建会话、写 `task.md`、继承权限并投递任务。
- **建批顺序（0.7.2，L5）**：`dispatch_spawn` 先创建批次目录再写状态；目录创建（`mkdir`）失败会直接报错，不会留下 `status: running` 且分支全 `queued` 的孤儿批次。
- **`depends_on`**：每个任务的 `depends_on` 填**同批中更早任务的下标数组**（0 开始，例如第二个任务 `depends_on: [0]` 表示等 b1）。被依赖的任务回合正常结束（`outcome: done`）后，依赖它的分支才会开工；被依赖分支失败 / 中止 / 阻塞 / 会话丢失时，依赖它的分支被取消并标 `cancelReason: dependency_failed`；上游在等位阶段被 `dispatch_cancel` 取消时，依赖者标 `dependency_cancelled`（传递取消）。
- **批次一条汇总回流**：一个批次所有分支都进入终态（settled / cancelled）后，插件向发起会话投递**一条**消息（`requestId` 含 `<批次id>:summary`）汇报完成/部分/取消/失败计数，并提示调用 `dispatch_collect` 取完整报告；`summarySent` 记录在状态里，不重复回传。
- **排队中的分支**：`dispatch_send` 会报错（还没开工）；`dispatch_cancel` 可直接取消它（`cancelled_by_user`，其依赖者一并取消）。`dispatch_status` 看板对排队/取消分别标 `◻` / `⊘`。
- **续派 = 重开批次（0.4.0）**：`dispatch_send` 发给已结算分支时——分支清空旧结局并重新进入并发队列（名额满就 `queued`，返回值带 `queued: true`；等位期间的多次发送按顺序暂存 `pendingSends`），复用原会话（不新建）；批次 `status` 回到 `running`、`summarySent` 复位；新一轮全部结算后再发**一条**新汇总（按最新 `result.json`）。等位期间 `dispatch_cancel` 可取消它（`cancelled_by_user`）。`depends_on` 仍要求在续派启动时处于 `done`。中途 `dispatch_collect` 会写临时 `REPORT.md`，但批次保持 `running` 直到新一轮全部结算。

## 贪心包工头任务看板（侧边栏工作台，0.2.0；0.5.1 更名）

安装后左侧栏多一个「**贪心包工头任务看板**」图标，点开就是 **贪心包工头任务看板**（`main` 槽 key = `dispatch-board`）：

- 展示全部批次（倒序）：批次 id、状态、是否已回传摘要、创建时间；
- 每支：`b1/b2…`、标题、状态徽标（运行中/排队/完成/取消/失败/阻塞/中止/历史记录/会话已删除）、结果判定与摘要、依赖、所属会话尾号、权限/Team 状态、待审批（工具与 `ap-…` id）、失败原因与分类、Token；
- 顶部显示并发上限、单批上限、运行/排队（只数存活会话）、进行中批次、待审批数，「刷新」按钮手动拉取；面板每 4 秒自动轮询 `GET /api/dispatch-board.data`（只读，数据来自状态文件 + 各支 `result.json` + 会话探测）；
- 看板只是只读视图，不替代 `dispatch_collect`（缺口/冲突/过时检测仍在报告里）。
- **数据范围与鉴权（0.7.2 明确，L10）**：`GET /api/dispatch-board.data` 走宿主路由层的 **owner 鉴权**——非 owner 的请求会被拒绝（401/403）；但该路由对 owner 是**全局只读**的：本机 owner 的任意会话页面都能读到所有批次的标题、目标、摘要、审批原因等派发元数据，不是跨会话机密，属于全局看板的设计例外。跨会话的写操作（send / cancel / collect / archive 等）仍按批次归属校验。
- **状态修正（0.5.0；0.5.1 扩展隐藏口径）**：已删除会话、旧版本遗留记录不会再显示“运行中”。旧版本分支（无 `state`）一律显示“历史/已结束”并带旧版本标记；其余按 运行中/排队/完成/失败/阻塞/中止/已取消/会话已删除 区分；批次级区分进行中/已收集/已结束/失败/会话已删除/历史记录。默认**隐藏** `orphaned` 或 `legacy` 批次（全部分支会话已消失，或旧版本遗留），底部可切换显示（`显示已删除/历史批次 (N)`）；进行中的批次排最前，其余按时间倒序，默认最多 8 个可展开。`运行/排队/进行中批次` 只统计仍存活的会话。
- 分支行展示：失败原因（带分类）、待审批（工具 + `ap-…`）、Token 用量（入/缓存/出）、结果判定、权限/Team；页面在后台标签时不轮询。

## 失败诊断、Token 与等待（0.5.0）

- **失败原因**：分支回合以 `turn/end` 的 error 结束时，把 `code: message` 写进分支 `error`，分类成 `连接/请求超时`、`限流（429）`、`上下文超限`、`鉴权失败`、`上游服务错误`、`模型/运行错误` 或 `会话不存在/已删除`（会话被删或连续两次读不到时，由 pump 收敛为 failed 而不是永远 running）。0.7.2 起，`max_tokens` / `max tokens` 与 `max-tokens` 同样归 `输出超限（max-tokens）`，`context deadline exceeded` 归 `连接/请求超时`（仍为关键词启发式）。`dispatch_status`、`dispatch_collect` 的缺口、`REPORT.md`、看板分支行都会带上原因。
- **会话被删/丢失**：运行中分支的会话被删除（宿主明确报 `session/not-found`）后，连续两次 reconcile 读不到（间隔 ≥ 约 3 秒）就标 `settled/failed`（原因 `会话不存在/已删除`），依赖它的分支随之取消，批次照常结算并回流汇总；在此之前看板会把它标成 `会话已删除`，不计入运行。宿主重启/卸载导致的**冷会话**按记录里的最后 `turn/end` 收敛：本轮已完成 → done；没有本轮 `turn/end` → failed（`会话中断/已卸载`），绝不谎报完成。`state()` 的瞬态失败不算删除（连续 ≥6 次、≥20 秒才记 `状态读取失败`）；等按钮卡片审批的分支即使状态读起来不活跃，也不会被 reconcile 结算——但仅限本进程仍有活等待者且未超时的 pending 审批；超时正常按 `cancelled` 收尾，插件重载/宿主重启后遗留的无等待者 pending 审批会被 sweep 标 `expired`/`timeout`，对应 `running` 分支被 cancel 并结算为 `cancelled`（释放 `maxWorkers` 名额，见审批桥）。已结束/历史的旧记录不再按“运行中”显示，默认从看板隐藏。
- **Token 用量**：从最近事件窗口里的 `assistant/message.usage` 汇总每支的输入（未缓存 `input`）、缓存读（`cacheRead`）、缓存写（`cacheWrite`，非零时展示）、输出（`output`）与合计 `total = input+cacheRead+cacheWrite+output`；`dispatch_status` 返回逐支与合计、`dispatch_collect` 写进 `REPORT.md` 的「Token 用量」节；看板逐支显示。只反映窗口内（最近 `eventWindowMessages` 条消息，默认 60，可配 20–300）的调用，不等于账单；窗口被截断时 `window.truncated` / `window_truncated` 为 true，`dispatch_collect` 摘要与 `REPORT.md` 会注明可能漏计。
- **`dispatch_wait`**：等一批全部结算（`settled` 或超时 `timed_out`）；期间不取消/不唤醒分支，返回当前看板和逐支状态，之后再 `dispatch_collect`。已结算/旧记录批次立即返回；`timeout_seconds` 默认 30、范围 0.05–300。等到了就随返回值内联交付，**不再另发一条汇总消息**（避免多出一轮）；超时则不抑制之后的汇总。
- **子代理账目（0.7.0）**：`maxWorkers` 仍只数派发分支；分支内自开的子代理不占名额。插件通过宿主 `agent/created` / `agent/disposed` 事件（按 `session.header.parentSession` 向上归属到分支）统计**活跃 / 累计**子代理，显示在 `dispatch_status` / `dispatch_collect` 的 `agents`、看板顶部「子代理(活跃/累计)（不占名额）」与分支行、`REPORT.md` 及其「口径与边界」节。计数是**本插件启动以来**的内存值，插件重载后清零；它只让**数量**可见，不能硬限流，也**看不到子代理的对话内容**（不进汇总，汇总只读该分支的 `result.json`）。`team` 语义：`off`（默认）的任务包明确要求分支**不要自开子代理**（属指令，非硬拦截，宿主 `subagent` 工具仍在）；`on`，或 `inherit` 且调用者当前已开启 Team 时，任务包鼓励分支**按任务需要自由拆分并行子代理提速**（不占名额、不进汇总；不设数量建议或上限，0.7.1 已取消“≤2”建议）。
- **口径与边界（0.7.0）**：`REPORT.md` 末尾固定写「口径与边界」——失败分类是关键词启发式；Token/人工介入只覆盖最近 `eventWindowMessages` 条消息窗口（截断会点名分支）；`maxWorkers` 只数派发分支、子代理另计；分支共享工作目录、无 worktree、不自动合并，`write_scopes` 只做预检与事后冲突清单；开关不是安全边界。

## 结果契约

每支结束前必须写 `<批次>/<分支>/result.json`：

```json
{
  "branch": "b2",
  "status": "done | partial | blocked",
  "target": "unchanged | changed | aborted",
  "summary": "一到三句话",
  "files": ["改过的文件"],
  "open": ["没解决的问题"],
  "skills": [{"name": "可复用方法/脚本短名", "kind": "method|script|skill|template|pitfall|check", "summary": "一句话说明能做什么", "when": "何时适用", "path": "可选：本任务目录内可复用文件的相对路径", "tags": ["关键词"]}]
}
```

`skills` 可选但鼓励上报（0.7.8 起）：只报本次真正验证过、后续同类任务可直接复用的方法/脚本/模板/踩坑，最多 3 条；`path` 必须是本任务工作目录内确实存在的文件相对路径；无效条目被忽略，不会让结果失效。

`target` 是汇总的降级开关：用户在分支里改了目标，它自己最清楚，如实写 `changed`，汇总就会把这一支降级为缺口而不是静默算完成。

写坏或没写都一样是缺口：`status` 必须在白名单里（大小写不敏感，会被归一），`done/partial` 还必须有非空 `summary`；文件缺失或 JSON `null` 记 `no-result`，空对象、非对象（数组/数字/字符串等）、未知状态或缺 `summary` 一律记为 `invalid-result`，不会算完成。`target` 缺省按 `unchanged` 处理。

报告末尾还有一节「遗留事项」：分支在 `open` 里自报的未解决问题会单列出来，汇总行给出 `遗留 N`——这些不算缺口（该支确实交付了），但也不该被当成“全清了”。

**0.7.2 起（L8）**：`dispatch_collect` 摘要新增「失败 N」、JSON 返回 `counts`（含 `failed`）；`REPORT.md` 新增「## 结果统计」节并在逐支把运行时 `failed` 标为「失败（运行时；…）」——`failed` 行只计入 `failed`（不再写成按部分完成计）；`hung/unknown/stalled/aborted/blocked` 与 `done/partial` 冲突才计部分完成并记 `runtime-downgrade`；逐支判定与缺口照常输出；`open` 同时接受字符串数组与单个字符串，逐支「遗留」与「遗留事项」两种都会渲染（空串 / 空白内容忽略）。

每支的「改动文件」优先用宿主记录的实测改动（`workspaceChanges.summary`，含 `+added/-deleted`）；宿主拿不到时（会话已释放、宿主重启过、该轮无变更）会退回分支自报，并明确标注“以下为分支自报”。

**人工介入与过时结果也会被点名**：分支里出现**人工打字的 `user` 消息**（`source.kind === 'user'` 且 `source.rpcId` 不以本插件的 `<批次>:<分支>:` 前缀开头）→ `human-intervention` 缺口；DSH 自动注入的系统提醒（`runtime-context` / `time-context` / `skill-catalog` / `action-cards` 等非 `user` 来源）**不算**介入；`result.json` 早于最近一次人工消息或新回合 → `result-stale` 缺口并按“部分完成”计；状态仍是 `running`/`waiting` 却已有 `result.json` → `still-running` 缺口，不算完成。`dispatch_status` 看板对应当前介入/过时分别标 ✋ / ⚠。

**检测的可见范围**：上面这些判定只看分支**最近 `eventWindowMessages` 条 `user/message` + `assistant/message` 对话消息**（默认 60，可在 20–300 调大；越大越慢、越占上下文）及其间的事件——工具调用、工具结果、步骤、回合边界、改动摘要不计数，但会随窗口一起返回、一并参与判定。窗口被截断（`hasMore`）时，`dispatch_status`/`dispatch_collect`/看板分支会标 `window_truncated`，`REPORT.md` 会点名哪支可能漏计；调大窗口可降低长会话/反复续派时漏报 `human-intervention` 或 Token 的可能，但无法保证全量。`result-stale` 看的是最近回合/消息，最新回合的插话仍会触发。

## 审批桥（0.3.0）

- **不用记参数（0.4.1）**：开启 dispatch 后注入的 `policy` 会告诉发起会话的模型「不要禁止分支申请提权、收到桥消息就照模板摆卡片」；分支任务包写明「除非任务说明/用户明确说不要提权或不要绕过，否则被沙箱拒绝且确属完成目标所必需时，**无需等用户额外指示**，直接用同一工具带提权参数重试一次」；宿主 `tools/post-execute` 还会在分支的 `ops_bash` / `bash` / `pwsh` / `write` / `edit` / `apply_patch` 被沙箱拒绝时，把结果改成带【权限不足时的下一步】的错误反馈（保留原拒绝文本），明确告诉分支该带哪两个参数重试、或按 `blocked` 收尾。你只需普通说法（例如“在 Downloads 建个空文件”）；只有你明确说“不要提权/不要绕过”，或继承到的预设审批策略是 `never` 时不走审批。
- 触发前提（很重要）：DSH **不会**因为一条普通命令被沙箱拒绝就自动弹审批；只有工具调用显式申请提权时（`ops_bash` 或写文件/编辑类工具带 `sandbox_permissions: "danger-full-access"` / `"workspace-write"` + `justification`，且当前模式更窄）才会调用 `approval.request`。分支任务包已写明：真实被拒且确实必需时可按该工具参数申请一次提权，由桥回传按钮卡片；**如果任务说明或用户明确写了“不要提权/不要绕过”，分支应照做而不申请**（这靠模型遵从说明；代码不做关键词硬拦截。要硬性禁掉审批，把该轮预设置于 `never`——宿主直接拒绝，桥不触发）。
- 触发条件：分支继承到的审批策略是 `ask`（如 `workspace-write + ask`），且分支调用的工具需要审批（例如越出工作区写入）。继承到 `never` 的分支不会触发——宿主在应答者之前直接判拒。
- 流程：宿主的审批请求（`approval/request`）被插件接住 → 记录 pending 审批（`state.json` 的 `approvals`）→ 向发起会话投一条含 `approval_id` 的桥消息 → 发起会话的模型按指示在回复末尾附一个 `action-card` 按钮卡片（`action: "dispatch-approval"`）→ 你的对话里渲染出「允许一次 / 拒绝」按钮（桥的监听器用 `prepend: true, global: true` 排在原生 Web 审批应答者之前，仅接管分支会话的请求；其它会话的审批仍在各自对话里弹原生面板） → **你点了按钮**（客户端 `actionCards.act` → 宿主 `dispatch-approval` kind）才生效：分支拿到 `allowed-once`（仅这一次）或 `rejected`。模型没有可调用的审批工具，不能代答。
- 超时（`approvalTimeoutSeconds` 默认 900 秒）、分支请求 abort → 等待中的审批请求返回 `cancelled`（正常超时记 `decision=timeout`，fail closed；**正常超时不会强行 cancel 分支**，分支随宿主后续 `turn/end` 收敛）。只有发起会话里的卡片能点；过期后再点得到失效状态；非本插件分支的审批请求交还宿主原生应答者。**生命周期与重载（0.7.2，M1）**：只有本插件进程内仍有活等待者且未超时的 pending 审批才阻塞 reconcile；插件重载/宿主重启后遗留的 pending 审批已无等待者，会被 sweep 标为 `expired` / `timeout`——**先把分支结算为 `cancelled`（释放 `maxWorkers`、依赖者 `dependency_cancelled`），再 best-effort 异步 cancel 会话**（先结算后 cancel，避免宿主 cancel 触发的 `turn/end(aborted)` 抢先改写结果；cancel 挂起/失败也不会阻塞 pump/spawn）。已结算/已删除分支上的旧卡点击按 `expired`/`timeout` 处理，不再放行 `allowed-once`；坏数据记录（null/数组等）直接拒绝。**0.7.3 补充**：已 `settled/done` 的分支之后即使会话仍有晚到活动（晚到消息、子代理通知或有人点进去续写），`dispatch_status`/`dispatch_collect` 仍按 `done`/`idle` 报告，不再翻回 `running`/`still-running`。
- 卡片按钮由 `client.js` 注册的 `dispatch-approval` 卡片 body 渲染（0.3.1 起）；页面没刷新时可能只看到代码块，刷新页面即可。**0.7.2 起（M2）**：插件端的 `dispatch-approval` kind 改为通过 `ctx.inject` 延迟注册——即使 `actionCards` 服务晚于插件就绪，也会在服务可用时注册，不再因一次性抓取导致按钮点击无处理器、只能等超时；`cards.register`/`record` 抛错均被兜住，不影响审批桥启动。
- **系统 Toast 提醒（0.6.0）**：审批一进入 pending，就通过宿主 **`notify`** 工具发一条 Windows 系统通知——和「黑心包工头」卡住时走的同一路（`@local/dsh-desktop-kit` 的 Toast）。标题 `贪心包工头 · 待审批（分支 b1）`，正文含工具、原因、审批 id、批次，并提示回到发起对话点「允许一次 / 拒绝」。best-effort：`notify` 未安装/被关闭/执行失败/抛错都不影响审批桥；默认开，`approvalNotify: false` 可关。注意专注助手/系统通知关闭时 Windows 可能不显示横幅，进程侧无法确认用户是否看到；只有 `approval/request` 被桥接时才发，不会每次轮询重复响。
- 配置：`approvalBridge: true`（默认开）、`approvalTimeoutSeconds: 900`、`approvalNotify: true`（默认开）；自愈自成长：`skillsEnabled: true`（默认开，false 同时关闭上报提示、能力库收获与注入）、`skillsMaxInject: 5`（每条任务包最多注入几条）、`skillsMaxPerScope: 200`、`skillsTtlDays: 90`；分发者轻量协调：`leadGuard: block`（默认，`off` 关闭硬守卫，仅保留 POLICY 建议）；主动压缩：`proactiveCompact: 'auto'`（默认开，`'off'` 关闭两处自动触发）、`compactRatio: 0.6`（上下文压力阈值，0.2–0.95）、`compactCooldownSeconds: 60`（同一会话两次尝试的最小间隔）。

## 安装

### 从 npm 安装（推荐）

```
dsh plugin --profile <你的 profile> add @ouyangqiusheng/dsh-dispatch
```

npm 已发布 **0.7.11**；若刚发布 24 小时内装不到最新版，显式带版本号（DSH 内置 pnpm 默认跳过发布未满 24h 的版本）：

```
dsh plugin --profile <你的 profile> add @ouyangqiusheng/dsh-dispatch@0.7.11
```

GitHub 仓库：<https://github.com/Qthinoyy/dsh-dispatch> · Release 列表：<https://github.com/Qthinoyy/dsh-dispatch/releases>

### 从 tgz / Release 资产安装

```
dsh plugin --profile <你的 profile> add <路径>/ouyangqiusheng-dsh-dispatch-0.7.11.tgz
```

装完在插件页确认它已启用（或把包名加入该 profile 的 `dsh.profile.bundles`），然后重启 profile 或让插件管理器热加载。

验证安装：任意对话里发 `/dispatch-status`（裸发，不带参数），应回显“多对话分发：关 / 本会话批次：0”；发 `/dispatch on` 开启。

### 从本地目录安装（开发者）

```
dsh plugin --profile desktop add D:/path/to/dsh-dispatch
```

第二步：确认它进了该 profile 的 `dsh.profile.bundles`（插件页里启用即可）。只做第一步只会装依赖，不会启用插件——这也是“装了没反应”的常见原因。

安装后重启 profile（或经插件管理器热加载）。插件的默认值在 `cordis.patch.yml`：

```yaml
config:
  maxBranches: 16
  maxWorkers: 4
  eventWindowMessages: 60
  reconcileAfterMs: 3000
  approvalBridge: true
  approvalTimeoutSeconds: 900
  approvalNotify: true
  skillsEnabled: true
  skillsMaxInject: 5
  skillsMaxPerScope: 200
  skillsTtlDays: 90
  leadGuard: block
  proactiveCompact: auto
  compactRatio: 0.6
  compactCooldownSeconds: 60
  stalledSeconds: 90
  hungSeconds: 300
  reservedPaths:
    - package.json
    - cordis.patch.yml
    - pnpm-lock.yaml
    - package-lock.json
    - CHANGELOG.md
    - .gitignore
  locale: zh
```

测试：包内自带 `test/` 与 `scripts/`，装好后在包目录跑 `npm test`。内部验收清单见包内 [docs/INTERNAL-TEST.md](docs/INTERNAL-TEST.md)（开发工作区 `dist/贪心的包工头-内部测试说明.md` 为同一份同步副本，不随 npm 包发布）。

## 0.7.10 主动压缩（分发者回合结束后 + 空闲分支续派前）

> DSH 本身会在上下文接近压力上限时自动压缩（约窗口 90% 或留 32k 余量）；插件把压缩提前到更低的压力阈值，让长跑的分发者与续派分支少背旧历史，并把「精简输出、以文件为准」写进任务包。

- **分发者主动压缩**：分发模式开启的会话每次 `turn/end` 后，若宿主 `ctx.tokenMeter.contextPressure()` 显示上下文压力 ≥ `compactRatio`（默认 60%，可调 0.2–0.95），插件在 agent 空闲时调用宿主 `ctx.compaction.compactNow(agent, signal)` 把较早历史折成摘要检查点；忙碌/尚未空闲时自动重试（约 0.4s/1.9s/4.9s 三次），同一会话两次尝试之间有 `compactCooldownSeconds`（默认 60 秒）冷却；失败静默，不影响分发。只压缩模型上下文，不删事件日志。
- **空闲分支续派前压缩**：`dispatch_send` 重开已结算分支时，在把续派消息交给分支前（分支空闲）按同一阈值先压缩其旧历史；压缩在分支维护期进行，续派消息排队并在压缩结束后自动唤醒；120 秒超时中止，压缩失败/缺少服务则直接续派。
- **任务包上下文纪律**：每个分支任务包新增「## 上下文纪律」——中间产物/结论写盘、不要把整份日志或整文件贴进对话、遇到压缩摘要或续派前压缩时以 `task.md`/`result.json`/磁盘文件为准重新核对目标、完成即写结果并一句话回执。
- **POLICY**：提醒分发者主动收口（归档旧批次、细节留在 REPORT.md/result.json、过长就新开会话）；对轮次/步数明显偏多的运行中分支用 `dispatch_send` 提醒收敛、先落盘，而不是无限续派。
- **开关/可见**：`proactiveCompact: 'auto' | 'off'`（默认 auto；`off` 只关两处自动压缩，任务包的上下文纪律照旧）；`/dispatch status` 显示主动压缩开关与当前阈值。
- **兼容/边界**：依赖宿主 `compaction` 与 `tokenMeter` 服务（0.4.0-rc.1 提供；旧版或极简宿主缺少时静默跳过）；`compactNow` 需要 agent 空闲，运行中的分支不能强压，由 DSH 自带的压力压缩处理；压缩只减小模型上下文，不缩小事件日志文件本身（主会话过大仍应新开会话）。
- **测试**：新增 `scripts/verify-compact.mjs` 23 项（纯压力策略 + 宿主接线：分发者超/低于阈值、冷却、忙碌重试、模式关闭、分支续派前压缩顺序、任务包纪律、POLICY、off 开关、缺少 compaction 服务）；`verify-model` 120→121；全量 smoke 10 / model 121 / skills 38 / lead-guard 12 / compact 23 / host 101 / queue 51 / bridge 47 / resilience 115 = **518** 全过。

## 0.7.9 分发者轻量协调守卫（lead guard）

> 分发者只做轻量协调：拆解、派发、改派、等待/收集、合并与汇报；重读文件、跑 shell/构建/测试、反复项目审计交给分支或 subagent。避免分发者主会话像执行工人一样越做越大。

- **默认 POLICY 约束**：分发开启时的系统提示明确要求——重读文件、反复跑命令/项目审计交给分支或 `subagent`/`subagent_fork`；`dispatch_wait` 用较长 timeout、少次调用，别高频轮询 status/collect；主会话历史已经很长时新开分发者会话继续，能力库 `skills.json` 随 workspace 保留，不用背着旧上下文。
- **默认硬守卫（`leadGuard: 'block'`）**：当本会话分发模式开启、且名下存在 **running/queued 的派发分支**时，插件通过宿主 `ctx.tools.guard` 在派发前拦截主会话的重活工具：`ops_bash`、`ops_inspect_local_file`、`ops_grep`、`ops_glob`、`bash`、`pwsh`、`terminal_send`、`read`、`read_file`、`grep`、`glob`；返回原因并提示把工作交给分支或子代理，或先 `/dispatch off` 自己做完再开。
- **不受限**：`dispatch_*` 工具、`subagent`/`subagent_fork`、`apply_patch`/`edit`/`write` 等整合编辑、非本会话（其它会话/分支/子代理）、名下没有活跃分支时、以及 `/dispatch off` 期间；分支自己的工具调用也不会被拦。旧版 DSH 没有 `ctx.tools.guard` 时自动退回 POLICY 建议。
- **关闭守卫**：`leadGuard: 'off'` 只关闭硬拦截，POLICY 轻量协调建议仍在。
- **测试**：新增 `scripts/verify-lead-guard.mjs` 12 项（开关、活跃分支判定、重活拦截、dispatch/subagent/编辑放行、非分发者/无活跃分支/异常数据不误拦）；`verify-host` 99→101（默认注册守卫、拦截 ops_bash、放行 dispatch_status/subagent/apply_patch/分支）；合计 **494** 全过。

## 0.7.8 自愈自成长：分支完成后主动上报可复用能力

> 目标：让子对话完成工作时顺手把本次沉淀的方法/脚本/踩坑报上来，插件收进本地能力库，后续同工作区的分支按任务相关性自动复用——少读文件、少重复验证、少走弯路，从而降低重复 token 消耗。

- **主动上报（结果契约）**：任务包现在要求/鼓励分支在 `result.json` 的 `skills` 里上报 0–3 条可复用能力：`{name, kind: method|script|skill|template|pitfall|check, summary, when, path?, tags?, evidence?}`；也接受纯字符串（按 method 处理）。`path` 必须是本任务目录内确实存在的可复用脚本/模板文件；无效条目被忽略，不影响 `result.json` 的有效性。
- **自动收获（collect 时）**：`dispatch_collect` 写报告时自动把 done 且目标未改向分支的 `skills` 收进能力库：只接收 `result.status === "done"` 且 `target !== "changed|aborted"` 的分支；校验名称/文本/标签/路径（越界、不存在或超 2 MiB 的路径会被丢弃，方法仍保留）；同名能力原地更新（自愈覆盖）；重复 collect 幂等；不合格条目只计入 `skipped`，**绝不让 collect 失败**。
- **能力库位置与边界**：`$DSH_HOME/storages/dsh-dispatch/skills.json`（与 `state.json` 同目录；不联网）；scope 优先按 workspace id，无法取得时按规范化 cwd；默认每个 scope 最多 200 条、90 天未更新自动过期淘汰；文件损坏/超大时自动改名 `.corrupt-<时间戳>` 后重建（自愈）；写入用临时文件+rename。分支的历史 result 若原来没有 `skills` 字段，重新 collect 也不会凭空生成能力。
- **按需注入（新分支开工时）**：`dispatch_spawn`/`dispatch_resume` 的每个分支任务包会根据该支的 `title + goal + acceptance` 做轻量相关性匹配（英文 token + 中文 bigram；同 workspace 才可见，cwd 相同/相近略加权），最多注入 `skillsMaxInject`（默认 **5**）条到任务包「可复用能力（历史沉淀，仅供适用时参考）」小节，含 kind/name/summary/when 与经过校验的 artifact 绝对路径；不相关的**不注入**，能力库为空时零额外注入；提示明确“先核对适用性，不要复述清单”。每次被注入会把该条 `uses` 加一，供查看。
- **透明与查看**：`REPORT.md` 新增「## 可复用能力」节（本次收获/更新/未变/忽略/当前库大小 + 条目）；`dispatch_collect` 返回 `skills` 对象（`enabled/harvested/added/updated/unchanged/skipped/scope_total/saved/learned`）；`/dispatch skills [关键词]` 列出当前工作区的能力库（不带关键词按使用次数/最近更新列前 15 条）。`skillsEnabled: false` 关闭全部上报提示、收获与注入。
- **安全边界**：能力只是给模型参考的提示文本，不自动执行、不自动安装、不替代验证；可能过时或被同名更新覆盖，分支必须先核对适用性。能力库只按 workspace/cwd 范围读取，不跨工作区注入。此特性不会修改正在运行的分支；对已存在批次只有在后续 `dispatch_collect` 时才会读取它们的 `result.json`。
- **测试**：新增 `scripts/verify-skills.mjs` 38 项（规范化/路径越界/收获条件/去重自愈/TTL/上限/相关性选择/使用计数/损坏文件自愈/持久化）；`verify-model` 114→120（任务包注入与 skills 契约、REPORT 能力节）；`verify-host` 89→99（collect 收获、重复幂等、下一批任务包注入、/dispatch skills 命令）；合计 **480** 全过。

## 0.7.7 子目录 cwd 的 workspace 归属修复

- **问题**：`dispatch_spawn` 传入的 `cwd` 若是某个 workspace 根目录的子目录（例如 workspace 是 `D:\agentWork`、批次 `cwd` 是 `D:\agentWork\proj`），`workspaceRegistry.resolveByPath(cwd)` 只做精确目录匹配，未命中时会话按 `cwd` 单独创建、不带 `workspaceId`。DSH 0.4 侧栏按 Workspace 记账分组，这些分支便落到「未分组」。
- **修复**：`dispatch_spawn` 在精确匹配失败后，用 `workspaceRegistry.list()` + `environments.mainDirectory()` 找包含 `cwd` 的最近祖先 workspace（优先调用者自己的 workspace），把 `groupWorkspaceId` 记进批次；分支创建仍以 `cwd` 保留子目录工作目录，创建后调用 `workspace.attachSession(sessionId)` 挂到该 workspace，侧栏归入对应分组。`cwd` 恰等于 workspace 根目录时继续按原 `workspaceId` 路径创建，不会重复 attach。挂载失败为 best-effort（只影响分组，不阻断分支）；**修复前已经创建的未分组会话不会被回溯移动**。
- **兼容**：缺少 `workspaceRegistry.list` / `environments.mainDirectory` / `resolveBySession` 的旧版 DSH（0.3 等）自动退回原行为；`session.create` 仍不同时传 `workspaceId` 与 `cwd`。
- **测试**：`verify-host` 85→89（新增：子目录 cwd 以 cwd-only 创建并 attach 到包含它的 workspace；精确根目录仍走 workspaceId 且不重复 attach；attach 失败不阻断分支）；合计 **426** 全过。

## 0.7.6 版本范围放宽（<5.0.0）

- `engines.dsh` 统一为 `>=0.3.0-rc.1 <5.0.0-0`：保留 0.3.0-rc.1/0.3.0 旧支持，覆盖 0.4.0-rc.1 起的 5.0 之前版本，拒绝 5.0.0。
- `0.4.0-rc.1` 已实测；低版本依赖的 `sessionController.resolveAgent` 抛错/直返与 `{ agent } | { error }` 两种形态、可选 `workspaceRegistry`/`permissionPresets`/`agentTeams` 服务均由运行时代码兼容。本次只改兼容范围与文档，未改运行时代码。
- 自动化 **422** 项仍全过；semver 边界校验通过。

## 0.7.5 DSH 0.4.0-rc.1 兼容

- `engines.dsh` 扩为 `^0.3.0-rc.1 || >=0.4.0-rc.1 <0.5.0-0`，保留 0.3 支持并解除 0.4.0-rc.1 的版本兼容拦截；本次没有需要修改的运行时代码。
- 在隔离的 DSH 0.4.0-rc.1 Web profile 中完成真实宿主验收：侧栏看板与 `GET /api/dispatch-board.data` 正常；真实模型依次调用 `dispatch_mode`、`dispatch_spawn`、`dispatch_wait`、`dispatch_collect`，成功创建分支会话并继承权限、等待 b1 结算、读取 `result.json` 并生成 `REPORT.md`。
- 自动化测试仍为 422 项全过（10 + 114 + 85 + 51 + 47 + 115）。

## 0.7.4 低优先卫生版（0.7.3 审计后）

- **报告/摘要同源**：实际计数抽取为 `countRows(rows)`，`dispatch_collect` 的 `counts`、`REPORT.md`「结果统计」与结算回流摘要使用同一套规则；`runtime-downgrade` 文案改为“运行时未正常结束（hung/unknown/stalled/aborted/blocked）、仍在运行或结果已过时”，不再提已排除的 failed。
- **超时配置**：`approvalTimeoutSeconds` 有限化并夹取到 **0.05–604800 秒（7 天）**，非法/0/NaN/Infinity 回退 900；提示文案按实际值显示（不足 1 秒显示毫秒），不再出现 -1/0 秒或 setTimeout 溢出告警。
- **approvals 畸形数据**：顶层 `approvals` 为数组/null/字符串时 sweep 归一为 `{}`，看板不显示幽灵 pending；单条 null/数组仍 refused。
- **看板 open 计数**：`boardData` 的 `result.open` 改用 `openItemsOf()`，字符串型 `open` 计 1、空白忽略。
- **续派顺序（L4）**：同一分支 session 的 prompt 走串行链；重开 drain 先把所有 `pendingSends` 入链再等待，drain 期间新的 `dispatch_send` 排在其后，不再插队。
- **失败回滚（L6）**：`dispatch_send` 直投失败时还原 `status/summarySent/summaryAttempts/startedAt`；`dispatch_cancel` 抛错时还原批次摘要字段。
- **`cards.record` 异步拒绝兜底**：同步 throw 与 Promise rejection 都被吞掉，不影响点击结果、不产生 unhandledRejection。
- **文档与测试**：本文件、DETAIL、DESIGN、INTERNAL-TEST、CHANGELOG 逐条对照实现校订；`verify-resilience` 增补 approvals 数组、看板 open、L4 顺序、L6 回滚、输出 lossless JSON 断言（合计 **422** 项）。
- **已知限制（不改代码）**：L2 审批列表只裁剪已决记录（保留到约 100；未决由超时/sweep 清理）；L3 state 读改写无跨进程锁，按单 host 实例设计，多进程共享 `$DSH_HOME` 不保证强一致/maxWorkers 强约束；L9 子代理记账是内存计数（上限约 600 活跃才触发清理，插件重载清零），仅可见性不是硬限流；`needs-approval` 分支若已有 done 结果仍按结果文件计 done（缺口另列）。

## 已知限制

- 权限默认继承本会话的预设（`permission: inherit`）：可显式收窄、不可放大（沙箱档与审批策略都比），你自己处于 `custom`/`auto`（没有具名预设）时**拒绝派发**，`permission: 'off'` 在部署默认比你宽时也被拒；回写权限失败/读回不一致会归档该分支、把该支标 `failed` 并记录原因（fail-closed，不会带部署默认权限去跑；不再向整批抛错）。**继承是派发那一刻的快照**：你之后再改自己的权限，不会回溯影响已经派出的分支。分支继承到 `ask` 时，越出继承权限的操作会按上文走审批桥：分支提权重试 → 按钮卡片回到发起对话 → 你点「允许一次 / 拒绝」，授权只对当次工具调用有效，不改分支预设。
- 没有逐支进度推醒：看板靠 `dispatch_status` 按需拉或侧边栏面板每 4 秒轮询；只有整批全部结算（或续派后的新一轮全部结算）才回流**一条**汇总消息；待审批、阻塞、空转不会单独推醒主对话。要等结果用 `dispatch_wait`（阻塞到全结算或超时），或继续做别的。
- **诊断与 Token 的边界**：失败原因取自 `turn/end` 的 error（`code: message`）并做关键词分类（输出超限：`max-tokens` / `max_tokens` / `max tokens` / output token limit；连接/请求超时含 `context deadline exceeded`；限流 429、上下文超限、鉴权失败、上游服务错误、模型/运行错误、会话不存在/已删除、会话中断/已卸载、状态读取失败）；`max-tokens` 及其 `max_tokens` 变体、`forked` 或未知结束原因一律算 failed 而非 done。分类是启发式，原始消息保留在 `error`。Token 只统计事件窗口内 `assistant/message` 的 usage（输入 `input` + 缓存读 `cacheRead` + 缓存写 `cacheWrite` + 输出 `output` = `total`；最近 `eventWindowMessages` 条消息窗口、默认 60、可配 20–300，不是计费账单；更早的调用滚出窗口就不在内；`steps` 是窗口内 assistant/message 条数）。窗口被截断会显式标注并点名分支，调大窗口可降低漏计但不能保证全量。已删除会话的 failed 一般删后约 5–10 秒收敛；瞬态读错不会触发它。
- 历史批次（旧版本记录、已删除会话）始终保留在状态文件里，工作台默认隐藏可切换显示；`dispatch_archive` 仍可归档活分支，状态文件目前不会自动清理旧批次。
- 没有队列手术与审批门（v1）；审批桥已实现（见上）。`maxWorkers` 只数派发分支：分支里用 `team: on`/`subagent` 再开的子代理、以及你直接点进分支打字唤醒的回合不占名额；对正在 `running` 的分支用 `queue` 续话跨回合也不单独计一轮。**0.7.0 起**实时展示活跃/累计子代理（`dispatch_status`/看板/`REPORT.md`，内存计数、插件重载清零），并把“只统计派发分支、子代理另计”写进看板与报告；但这是**数量可见性，不是对话内容可见、也不是硬上限**——子代理对话不进汇总（汇总只看该分支 `result.json`），硬并发要压在模型/宿主机层（并限制分支自开子代理）。审批 pending 只在本进程有活等待者且未超时时阻塞 reconcile；**正常超时只让等待中的审批请求返回 cancelled（不强行 cancel 分支，分支随宿主后续 turn/end 收敛）；重载/重启遗留的无等待者 pending 才由 sweep 先结算 cancelled 再异步 cancel**（见审批桥，0.7.2/0.7.4）。
- 分支与主对话共享工作目录，靠任务包里的可写范围 + 保留路径自律；`cwd` 是整次调用的单个参数且必须在本会话目录内，要给不同目录只能分多次 `dispatch_spawn`。`write_scopes` 是**派发前预检 + 事后冲突清单**，不阻止分支运行时写 scope 外文件（靠沙箱/审批兜底）。
- 合并是**手工**的：`dispatch_collect` 给每支的实测 diff（文件、增删行）与冲突清单，主对话据此落地代码；**不做自动 merge，也没有 worktree/隔离**（worktree 隔离是后续大版本候选，当前 0.x 明确不支持）。并行越多，合并与冲突收尾的人工负担越高——建议把并行度压在互不重叠的模块级任务上，并在 `REPORT.md` 的「口径与边界」里先看清共享写风险。
- `team: off` 只是不给分支开 Agent Teams，**并不移除宿主自带的 `subagent` 工具**：分支技术上仍能开子代理，且这些子代理不占 `maxWorkers` 名额、扇出没有总量上限。0.7.0 起 `team: off` 的任务包会明确要求分支**不要自开子代理**（指令约束，不是硬拦截），并对其做可见计数；要压并发，靠 `maxWorkers` + 别给 `team: on` + 在分支任务里限制它开子代理，而不是这个开关。`team: on` / `inherit` 时不设任何子代理数量建议——我们的目标用户不该为了省 token 牺牲并行效率；需要限流请在模型/宿主机层设。
- **开关不是安全边界**：`/dispatch on|off` 存在 `~/.dsh` 的状态文件里，模型有权限自己改；它只是行为约定（防止没同意就派活），不能当权限控制，也不能阻止一个拿到宽权限的模型自行写入/改状态。真正的边界是会话权限预设、宿主沙箱、审批桥、写范围/保留路径预检与目录 containment（见下）。

## 安全边界（v0）

- **批次有归属**：只有发起它的会话能 status / wait / send / cancel / collect / archive，别的会话拿到 id 也拒绝。
- **目录必须在本会话目录内**：`cwd` 不落在会话目录之内一律拒绝。沙箱边界跟着 cwd 走，这条比权限收窄更关键。
- **分支不能再派发**：深度固定为 1，防止会话洪水。
- **可写范围重叠在派发前就拒绝**，不留给事后检测。
- **共享单点归主对话**：`package.json`、`cordis.patch.yml`、锁文件、`CHANGELOG.md`、`.gitignore` 默认是保留路径，任何分支的 `write_scopes` 命中它就直接拒绝派发；也不允许把整个工作区（`.`）当作作用域。
- **路径不由状态文件决定**：批次根目录每次按 `cwd + 批次 id` 重算，分支名只接受 `b数字`；改 `state.json` 不能把 `REPORT.md` 写到别处。
- **开关不是权限控制**：模型可写 `~/.dsh`，它自己能改 `state.json` 打开开关。开关管的是“别在我没同意时派活”，真正的边界是上面这几条。
- **看板只读路由的数据范围（0.7.2 明确，L10）**：`GET /api/dispatch-board.data` 走宿主路由层的 owner 鉴权（非 owner 请求会被拒 401/403），但对 owner 是全局的——本机 owner 的任意会话页面都能读到所有批次的标题、目标、摘要、审批原因等派发元数据，不是跨会话机密，属于全局看板的设计例外；写操作仍按批次归属校验（只有发起会话能 send / cancel / collect / archive）。
- 产物写在 `<cwd>/.dsh-dispatch/`，建议把它加进项目的 `.gitignore`。

设计取舍见 `docs/DESIGN.md`。
