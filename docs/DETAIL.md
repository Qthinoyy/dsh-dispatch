# 贪心的包工头 · 详细说明

把一个任务分发给多个**独立的主对话**并行执行——不是子智能体。每一支在侧栏里就是一个普通对话，你能随时点进去打字、批准、接管。收尾时按结果文件与运行时状态汇总，缺口显式列出。

## 它解决什么

一个对话一次只能推进一件事；而有些活天然是几块互不依赖的工作。子智能体方案能并行，但它们的中间过程不透明、也接管不了（本插件里的子代理同样只暴露活跃/累计数量，看不到对话内容）。这个插件让你派出去的每一支都是**真的对话**：有标题、在侧栏、能被你打断。

## 怎么用

```
/dispatch on        开启本会话的多对话分发（每个新对话都要先开一次）
/dispatch status    看开关与本会话的批次
/dispatch-status    同上，但裸发即可（不带参数、不进入等待参数状态）
/dispatch off       关闭（已派出的对话继续运行）
```

开关记在会话 id 上，新对话默认是关的：工具与命令都在，但派发/投递/汇总会被拒绝，直到你在那个对话里发一次 `/dispatch on`（或让模型调 `dispatch_mode`）。

工具始终在列表里，开启后可用（共八个）：

| 工具 | 作用 |
|---|---|
| `dispatch_spawn` | 一次建齐 N 支（默认上限 16，`depends_on` 可声明依赖）：各自的目标、完成判据、可写范围、结果文件路径；超出 `maxWorkers` 的排队 |
| `dispatch_mode` | 开/关本会话的分发模式；开关关着也能调，是斜杠命令不可用时的兜底 |
| `dispatch_status` | 进度看板：状态、轮次、最近工具、改动文件数、空转时长、失败原因与分类、Token 用量；介入标 ✋、过时标 ⚠；续派等位显示 `queued`；读取时顺带触发失效会话收敛 |
| `dispatch_wait` | 阻塞等待某批全部分支结算（默认 30 秒、最长 300 秒）；返回 `settled`/`timed_out`、当前看板与逐支状态，已结算批次立即返回；不取消分支；等到结算时结果随 `dispatch_wait` 返回，不再另发一条汇总消息（超时则后续照常回流） |
| `dispatch_send` | 往某一支投话：`queue` 等当前轮结束，`steer` 立刻纠偏；发给**已结算**分支会**重开批次**（重占并发、重置汇总） |
| `dispatch_cancel` | 停某一支当前轮（排队消息保留）；也能取消排队未开工或因续派等位的分支（`cancelled_by_user`） |
| `dispatch_collect` | 汇总：读结果文件 + 运行时状态 + 失败原因/分类 + Token 合计，产出 `REPORT.md` 与缺口/写冲突/遗留清单；输出含 `tokens`/`agents`/`window`/`counts`（10 桶，含 `failed`）/`skills`（0.7.8 收获结果）；摘要「失败 N」、`REPORT.md`「结果统计」与回流摘要同源（`countRows`，0.7.4）；逐支「遗留」兼容字符串/数组 `open`；`REPORT.md` 逐支 failed 标「失败（运行时；…）」 |
| `dispatch_archive` | 把整批分支从侧栏归档（不停止它们，无反归档） |

### 并发队列与批次回流

- `maxWorkers`（默认 4）限制同一时刻全机器处于 running 的分支数，其余 `queued` 按批次 FIFO 排队；分支回合结束自动补位；排队中的新分支还不创建会话（开工时才建会话 + 写 `task.md` + 继承权限 + 投递）。
- `depends_on` 填同批更早任务的下标（0 起）；被依赖分支回合正常结束才开工；它失败/中止/阻塞/会话丢失时，依赖者一并取消（`cancelReason: dependency_failed`）；上游在等位阶段被 `dispatch_cancel` 取消时，依赖者标 `dependency_cancelled`。
- 整个批次全部终态后，插件往发起会话投递**一条**汇总消息（含计数并提示 `dispatch_collect`），`summarySent` 防重复。
- 排队中的新分支不能 `dispatch_send`；`dispatch_cancel` 可取消它。
- **续派 = 重开批次（0.4.0）**：`dispatch_send` 到已结算分支会把它置为 `queued` 并暂存到 `pendingSends`；pump 按并发空位（`maxWorkers`）复用原会话按序投递（等位时返回 `queued: true`）；批次回到 `running`、`summarySent` 复位；新一轮全部结算后再次回流一条汇总。`dispatch_collect` 在新一轮未结算时写临时报告但不把批次标成 `collected`。

### 贪心包工头任务看板（侧边栏）

左侧栏「贪心包工头任务看板」图标打开 **贪心包工头任务看板**（每 4 秒读 `GET /api/dispatch-board.data`，后台标签页暂停轮询）：

- 顶部：并发上限、单批上限、运行/排队（只数仍存活的会话）、进行中批次、待审批数量。
- 进行中批次排最前，其余按创建时间倒序，默认最多 8 个可展开；**默认隐藏** `orphaned`（全部分支会话已消失）与 `legacy`（旧版本遗留）批次，底部切换显示（显示数量）。
- 批次状态：进行中 / 已收集 / 已结束 / 失败 / 会话已删除 / 历史记录（·已删除）。
- 分支徽标：运行中 / 排队 / 完成 / 失败 / 阻塞 / 中止 / 已取消 / 历史/已结束 / 会话已删除；旧版本无状态记录一律显示“历史/已结束”（`legacy`），不再按“运行中”显示。
- 分支行：结果判定与摘要、依赖、权限/Team、待审批（工具 + `ap-…`）、失败原因（带分类）、Token（入/缓存/出，缓存写非零时显示）、会话尾号、`会话已删除/旧版本记录` 标记。
- 只读，不替代 `dispatch_collect`。
- **数据范围/鉴权（0.7.2 明确，L10）**：`GET /api/dispatch-board.data` 走宿主路由层的 owner 鉴权（非 owner 请求会被拒 401/403），但对 owner 是全局的——本机 owner 的任意会话页面都能读到所有批次的标题、目标、摘要、审批原因等派发元数据，不是跨会话机密，属于全局看板的设计例外；写操作仍按批次归属校验。

### 失败诊断、Token 与等待（0.5.0）

- 失败原因：`turn/end` 的 error 记为 `error`（`code: message`），按关键词分类为连接/请求超时、限流（429）、上下文超限、鉴权失败、上游服务错误、模型/运行错误；0.7.2 起 `max_tokens` / `max tokens` 与 `max-tokens` 同样归 `输出超限（max-tokens）`，`context deadline exceeded` 归 `连接/请求超时`（仍是启发式，原始 error 保留）；会话被删或连续两次读不到时由 pump 收敛为 failed 并标 `会话不存在/已删除`。
- 失效会话收敛（0.5.1 加固）：pump 对 running 分支读 `sessionController.state`；**只有** `session/not-found` 连续两次、且距首次超过约 3 秒 → `settled/failed`（`会话不存在/已删除`，取消依赖者、触发批次结算/汇总）。其它瞬时异常不算删除（≥6 次且 ≥20 秒才记 `状态读取失败`）。`running`/待输入/有排队或存在 pending 审批（按钮卡未点）的分支不结算；pending 审批只在本进程有活等待者且未超时时阻塞 reconcile，超时按 `cancelled` 收尾，插件重载/宿主重启后遗留的无等待者 pending 会被 sweep 标 `expired`/`timeout`，对应 `running` 分支被 cancel 并结算 `cancelled`（释放 `maxWorkers` 名额）。非运行状态只有读到**本轮 `startedAt` 之后的 `turn/end`** 才按其原因收敛（completed→done、error/输出超限/forked/未知→failed、aborted/blocked 原样）；冷会话没有本轮 `turn/end` → `failed/会话中断/已卸载`；仍连接的 idle Agent 仅等待下一 tick，绝不推断 done。
- 看板对 `running`/`queued` 且会话已不存在的分支显示 `lost`（会话已删除），不计入运行；`legacy` 与 `orphaned` 批次默认隐藏，普通已结束/已收集批次照常显示。
- Token：从最近事件窗口的 `assistant/message.usage` 汇总 `input`（未缓存）、`cacheRead`、`cacheWrite`、`output`、`steps`、`total = input+cacheRead+cacheWrite+output`；逐支与合计都保留 `cacheWrite`（状态/汇总/报告）；不累加各步的 `totalTokens`（会重复计上下文），也不是计费账单。
- `dispatch_wait`：轮询宿主状态（≤400ms 间隔）直到所有分支 `settled`（旧记录无 `state` 视为已结束）或超时；`timeout_seconds` 0.05–300、默认 30；`exec.signal` 中止会报错。只观察，不取消/唤醒分支。

### 口径与边界（0.7.0）

- **事件窗口可配**：`eventWindowMessages` 默认 60（夹取 20–300），作用于 `readRow` 的事件读取与看板 `branchTokens`；读取结果的 `hasMore` 写入每支 `window_truncated` 与顶层 `window.truncated`。窗口越大越不易漏计 Token/人工介入，但更慢、占用更多上下文。`dispatch_collect` 摘要与 `REPORT.md` 会在截断时点名分支，说明更早内容可能漏计。
- **子代理可见**：`maxWorkers` 只数派发分支。插件订阅 `agent/created`、`agent/disposed`，把 `origin=subagent`（或 `delegationDepth>0`）的 agent 按 `session.header.parentSession` 沿链归属到分支（含嵌套）；内存统计活跃/累计，插件重载清零。`dispatch_status`/`dispatch_wait`/`dispatch_collect` 顶层 `agents` + 每支 `subagents_active`/`subagents_seen`；`dispatch_collect` 的 `REPORT.md` 与看板同样展示；顶部汇总显示「子代理(活跃/累计)（不占名额）」。它只让**数量**可见，**不能硬限流**，也不能看到子代理的**对话内容**（不进汇总，汇总只读该分支 `result.json`）；硬并发请压在模型/宿主机层。`team` 语义：`off`（默认）的任务包明确要求分支不要自开子代理（指令，非硬拦截，宿主 `subagent` 工具仍在）；`on`，或 `inherit` 且调用者当前已开启 Team 时，鼓励分支按任务需要自由拆分并行子代理来提速——不设数量建议或上限（0.7.1 已取消“建议每支 ≤2”；目标用户不应为省 token 牺牲并行效率），仅提示子代理不占名额、不进汇总、收尾以 result.json 为准。
- **判定口径在报告里明说**：`REPORT.md` 新增「口径与边界」——失败分类是关键词启发式；Token/人工介入/过时只看窗口且截断时点名；`maxWorkers` 不计子代理；共享工作目录、无 worktree、不自动合并、`write_scopes` 只做预检与事后冲突；开关不是安全边界。
- **合并与收尾仍是手工**：`dispatch_collect` 提供每支实测 diff（`workspaceChanges.summary`）、自报文件并集与写冲突清单；共享工作目录没有隔离/worktree，分支改动直接落在工作区。并行规模大时合并负担在发起方；建议按互不重叠模块拆任务，并在 `REPORT.md` 的冲突/口径节核对后再收尾。
- **开关不是安全边界**：`/dispatch on|off` 状态在状态文件里，模型可改；真正的边界是会话权限预设、沙箱、审批桥、写范围/保留路径预检与目录 containment。
- **0.7.2 修复口径**：审批只在本进程有活等待者且未超时时阻塞 reconcile；**正常超时只让等待中的审批请求以 `cancelled` 返回并记 `decision=timeout`，不强行 cancel 分支（分支随宿主 `turn/end` 收敛）**；插件重载/宿主重启后遗留的无等待者 pending 由 sweep 标 `expired`/`timeout`，对应 running 分支**先结算 `cancelled`（释放 `maxWorkers`、依赖者 `dependency_cancelled`）再异步 best-effort cancel**（避免 cancel 触发的 `turn/end(aborted)` 竞态；cancel 挂起不阻塞 pump/spawn），旧卡不再能放行；已结算/已删除分支上的旧卡点击按 `expired`/`timeout` 拒绝 `allowed-once`，null/坏记录 refused；审批按钮 kind 改用 `ctx.inject` 延迟注册且 register/record 异常兜底（M2）；`dispatch_spawn` 先创建批次目录再写 state，mkdir 失败不留孤儿 running 批次（L5）；错误分类加 `max_tokens` 变体与 `context deadline exceeded`（L7）；`dispatch_collect` 摘要加 `失败 N` 并返回 `counts`，`REPORT.md` 增「结果统计」+ failed 行标「失败（运行时；…）」不再按部分完成计，hung/unknown/stalled/aborted/blocked + done/partial 才计 partial，逐支「遗留」支持字符串 `open`（L8）；看板路由补充宿主 owner 鉴权与全局只读范围（L10）。 **0.7.3**：已 `settled/done` 的分支即使会话有晚到活动（晚到消息/子代理通知/续写），`dispatch_status`/`dispatch_collect` 仍按 `done`/`idle` 报告，不再报 `running`/`still-running` 或降级 partial（durable outcome 优先）。

## 审批桥（按钮卡片）

- 分支默认继承发起会话的权限预设（只收窄不放大）。当继承到的审批策略是 `ask`、且分支尝试需要更宽权限的操作（如写工作区外文件）时，DSH 只有在工具调用**显式申请提权**（`sandbox_permissions` + `justification`）时才会发起审批请求。
- **无需用户口述参数（0.4.1）**：dispatch 开启后注入的 `policy` 会让发起会话模型配合摆卡片、不禁止分支申请提权；分支任务包写明“被沙箱拒绝且确属完成目标所必需时，无需等用户额外指示，直接用同一工具带提权重试一次”；宿主 `tools/post-execute` 会把分支六种可提权工具（`ops_bash` / `bash` / `pwsh` / `write` / `edit` / `apply_patch`）的沙箱拒绝结果改写成带【权限不足时的下一步】的错误反馈（保留原拒绝文本）。你只需普通说法，例如“在 Downloads 建个空文件”。
- 桥用 `{ global: true, prepend: true }` 监听 `approval/request`，排在原生 Web 审批应答者之前，只接管命中的已派发分支；其它会话的审批仍走宿主原生面板。
- 流程：记录 pending 审批（`state.json` 的 `approvals`）→ 向发起会话发一条含 `approval_id` 的桥消息 → 发起会话模型在回复末尾写 `action-card` 块（`action: "dispatch-approval"`、`details.approvalId`）→ 对话里出现带「允许一次 / 拒绝」按钮的卡片（`client.js` 注册的卡片 body）→ 用户点击走 `actionCards.act`（Remote）→ 插件 kind 校验只有发起会话能点、审批仍 pending → 分支等待中的那次工具调用得到 `allowed-once`（仅这一次）或 `rejected`。0.7.2 起插件端 `dispatch-approval` kind 改用 `ctx.inject` 延迟注册：`actionCards` 服务晚到也能注册成功（M2）。
- 模型没有可调用的审批工具，不能代用户点；不写卡片/用户不点/超时（`approvalTimeoutSeconds` 默认 900 秒）/请求 abort → 等待中的审批请求返回 `cancelled`（正常超时记 `decision=timeout`，fail closed；正常超时不强行 cancel 分支，分支随宿主 `turn/end` 收敛）；重复点击不翻转结果，过期后点击显示超时/失效。**重载与生命周期（0.7.2，M1）**：审批只在本插件进程内仍有活等待者且未超时时阻塞 reconcile；插件重载/宿主重启后遗留的无等待者 pending 审批会被 sweep 标为 `expired`/`timeout`，对应仍在 `running` 的分支**先结算 `cancelled`（释放 `maxWorkers`、依赖者 `dependency_cancelled`）再异步 best-effort cancel**（先结算后 cancel 防 `turn/end(aborted)` 竞态；cancel 挂起/失败不阻塞 pump）；旧卡（含分支已结算/已删除）不再能放行 `allowed-once`；register/record 异常兜底。
- 被拒或超时后分支不得绕过，按 `blocked` 收尾。用户明确说“不要提权/不要绕过”，或继承预设的审批策略是 `never` 时，不走审批。
- **系统 Toast（0.6.0）**：审批进入 pending 时，通过宿主 `notify` 工具（`@local/dsh-desktop-kit`，与「黑心包工头」卡住提醒同一路）发 Windows Toast：标题 `贪心包工头 · 待审批（分支 b1）`，正文含工具、原因、审批 id、批次并提示回到发起对话点按钮卡。best-effort：`notify` 缺失/关闭/抛错不影响审批；默认开，`approvalNotify: false` 关闭；每个审批只发一次（不随轮询重复）；专注助手/通知关闭可能被系统丢弃，无法确认用户看到。
- 配置：`approvalBridge: true`（默认开）、`approvalTimeoutSeconds: 900`、`approvalNotify: true`（默认开）。

## 结果契约

每支结束前必须写 `<批次目录>/<分支>/result.json`：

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

- `skills`（0.7.8 起，可选但鼓励）：分支主动上报本次真正验证过、可复用的方法/脚本/模板/踩坑（最多 3 条）；`path` 必须在本任务目录内且存在；无效/越界条目被忽略，不影响结果有效性。
- `target` 是汇总的降级开关：用户在分支里改了目标，它自己写 `changed`，汇总就把这一支记成“改向、原目标不计入完成”。
- `status` 必须在白名单内（大小写不敏感，会被归一），`done` / `partial` 还必须有非空 `summary`；`target` 缺省按 `unchanged`。不合格的记为 `invalid-result` 缺口，**不算完成**。
- 0.7.2 起：`dispatch_collect` 摘要新增「失败 N」并返回 `counts`（含 `failed`）；`REPORT.md` 新增「结果统计」节，逐支 failed 标「失败（运行时；…）」只计 failed，hung/unknown/stalled/aborted/blocked 与 done/partial 冲突才计 partial + `runtime-downgrade`（逐支判定与缺口照常）；`open` 同时接受字符串或字符串数组，逐支「遗留」与「遗留事项」都会渲染（空/空白忽略）。
- **人工介入与过时结果**：分支里收到**人工打字的 `user` 消息**（`source.kind === 'user'` 且 `source.rpcId` 不以本插件 `<批次>:<分支>:` 开头）会记 `human-intervention`；DSH 自动注入的 `runtime-context` / `time-context` / `skill-catalog` / `action-cards` 等系统提醒不算；`result.json` 早于最近一次人工消息或新回合会记 `result-stale` 并按“部分完成”计；状态仍是 `running`/`waiting` 却已有 `result.json` 会记 `still-running`。看板对应标 ✋ / ⚠。
- 检测窗口是分支最近 60 条 `user/message` + `assistant/message` 对话消息（工具/步骤/回合等事件不计数，但随窗口一起返回并参与判定）；插话要滚出这个窗口才会漏报，正常一次任务基本不会。
- 排队/等位取消的分支分别记 `queued` / `cancelled` 缺口，不计完成。

## 安全边界

- **批次有归属**：只有发起它的会话能 status / wait / send / cancel / collect / archive。
- **目录必须在本会话目录内**：`cwd` 落在会话目录之外一律拒绝（沙箱边界跟着 cwd 走）。
- **分支不能再派发**：深度固定为 1（即使分支自己的开关被打开也不能再 `dispatch_spawn`）。
- **看板只读路由的数据范围（0.7.2 明确，L10）**：`GET /api/dispatch-board.data` 走宿主路由层的 owner 鉴权（非 owner 请求会被拒 401/403），但对 owner 是全局的：本机 owner 的任意会话页面都能读到所有批次的标题、目标、摘要、审批原因等派发元数据，不是跨会话机密，属于全局看板的设计例外；写操作仍按批次归属校验。
- 分支内部可以用 Agent Teams（派发时传 `team: off | inherit | on`）：那是分支自己的子代理，层级是“你 → 分支 → 分支的子代理”，不算再派发主对话，也不占 `maxWorkers` 名额；**子代理的数量可见**（活跃/累计显示在 `dispatch_status`、看板、`REPORT.md`，0.7.0 起；内存计数、插件重载清零），但**对话内容不可见、不进汇总**——汇总只读该分支的 `result.json`。`team` 语义：`off`（默认）任务包要求分支不要自开子代理（指令约束，非硬拦截）；`on`，或 `inherit` 且调用者当前已开启 Team 时，鼓励按需自由拆分并行子代理提速，不设数量建议或上限（0.7.1 已取消“建议每支 ≤2”），仅提示不占名额、不进汇总。
- 权限默认**继承发起会话**（`permission: inherit`）：批次里的每支拿到与你相同的权限预设，不会掉回部署默认；只允许收窄，指定比自己更宽或更松审批的预设会被拒绝。你自己处于 `custom` / `auto`（没有具名预设）时会**拒绝派发**，直到你切到具名预设或显式传 `permission: 'off'`（`off` 在部署默认比你宽时同样被拒）。
- **共享单点归主对话**：`package.json`、`cordis.patch.yml`、锁文件、`CHANGELOG.md`、`.gitignore` 是保留路径，分支的可写范围命中即拒绝派发。
- **可写范围重叠在派发前拒绝**。
- **路径不由状态文件决定**：批次根目录每次重算，分支名只接受 `b数字`。
- 开关是“别在我没同意时派活”，**不是权限控制**——模型可写 `~/.dsh`，它自己能改状态文件。真正的边界是归属、目录 containment、权限只收窄、保留路径、写范围预检与审批桥。

产物写在 `<工作目录>/.dsh-dispatch/`，建议加进项目 `.gitignore`。

## 限制

- 没有审批门（对 `dispatch_spawn` / `dispatch_send` / `dispatch_archive` 等派发动作本身做执行前人工确认）、队列手术（改/删已排队消息）与反归档。
- 没有逐支进度推醒：看板靠 `dispatch_status` 按需拉或侧边栏每 4 秒轮询；只有批次全部结算才回流一条汇总消息。
- 没有自动推醒主对话去处理“某支在等审批/阻塞/空转”——待审批要靠你看主对话里的卡片或工作台。
- 失败分类是关键词启发式（原始 `error` 保留；输出超限含 `max-tokens` / `max_tokens` / `max tokens`，`context deadline exceeded` 归连接/请求超时；`max-tokens` 变体/`forked`/未知结束原因按 failed）；Token 仅统计最近 `eventWindowMessages` 条消息窗口（默认 60、可配 20–300）内的 usage，不是账单；窗口截断会标注并点名，调大窗口可降低漏计但不能保证全量；宿主明确 `session/not-found` 连续两次 reconcile（约 ≥3 秒）才判 `会话不存在/已删除`，期间看板标 `会话已删除` 且不计入运行；旧版本/已删除历史批次默认隐藏但仍在状态文件里（不会自动清理）。
- 审批生命周期（0.7.2）：pending 审批只在本进程有活等待者且未超时时阻塞 reconcile；正常超时只让审批请求返回 `cancelled`/`timeout`（不强行 cancel 分支）；重载/重启遗留的无等待者 pending 被 sweep 标 `expired`/`timeout`，对应 running 分支先结算 `cancelled` 再异步 best-effort cancel（释放槽位、依赖者 `dependency_cancelled`、不阻塞 pump）；已结算/已删除分支旧卡不再放行 `allowed-once`，null/坏记录 refused。
- **0.7.4 卫生版**：超时配置有限化并夹取 0.05–604800 秒（非法/0/NaN/Infinity→900，提示按实际值，<1 秒显示毫秒）；`cards.record` 同步 throw 与 Promise rejection 都兜底；顶层 approvals 数组/null/字符串被 sweep 归一为 `{}` 且看板不显示幽灵 pending；`boardData.result.open` 用 `openItemsOf` 统计（字符串计 1、空白忽略）；同一分支 session 的 prompt 串行化——重开 drain 先一次性入链全部 `pendingSends`，新的 `dispatch_send` 排后不插队（L4）；`dispatch_send` 直投失败/`dispatch_cancel` 抛错时还原乐观改动的批次/分支字段（L6）；`countRows` 同时供 `dispatch_collect.counts`、`REPORT.md`「结果统计」与结算回流摘要使用，`runtime-downgrade` 文案不再提 failed；`verify-resilience` 增至 115（新增 approvals 数组、open、L4、L6、lossless JSON 断言），合计 **422**。
- **0.7.7 workspace 归属**：`cwd` 精确等于 workspace 根目录时继续用 `workspaceId` 建会话（保留原路径）；`cwd` 是某 workspace 主目录的子目录时，`session.create` 走 cwd-only（保留子目录 cwd），创建后调用 `workspace.attachSession(branchSessionId)` 挂到包含它的最近祖先 workspace（优先调用者自己的 workspace），侧栏归入对应分组而不再显示「未分组」。找不到祖先 workspace、旧版 DSH 无该接口或 attach 失败时均自动退回原行为（best-effort，不影响任务）；修复前已创建的会话不会回溯移动。
- **主动压缩（0.7.10）**：`lib/compact.js` 纯策略（`proactiveCompactOn`/`compactRatio` 0.2–0.95 默认 0.6/`compactCooldownMs` 默认 60s/`shouldProactivelyCompact` 判定 `pressureTokens/contextWindow`）。插件在 `session/event` 收到分发者 `turn/end` 后调度：延迟 400ms 首次尝试（busy 则 1500ms/3000ms 再试，最多 3 次）；取 `ctx.agents.get(session)`，用 `ctx.tokenMeter.contextPressure(agent.session)` 读数，过阈值且 agent 空闲（`runMaintenance` 可用）时 `ctx.compaction.compactNow(agent, signal)`（120 秒超时）。`compactAttempts` 按 session 记录 `lastAt/inFlight`；`compactCooldownSeconds` 只约束非 busy 尝试（busy 回滚冷却以便重试）；失败、缺服务、超时全部静默，不写 state、不影响队列/collect。`startBranchTask` 重开已有 session 的分支时，在入队续派 prompt 前发起同一压缩（`runMaintenance` 维护期内 prompt 排队，压缩完成后自动唤醒）；压缩失败照常续派。任务包新增「## 上下文纪律」（`buildTaskPayload`，`learnSkills:false` 也保留）；POLICY 增加主动收口与运行中分支收敛提醒；`/dispatch status` 显示主动压缩开关与阈值。配置新增 `proactiveCompact`（默认 auto，off 关闭自动触发）、`compactRatio`（0.6）、`compactCooldownSeconds`（60）。限制：只减模型上下文、不减事件日志；运行中分支不能强压；无跨进程压缩协调。
- **分发者轻量协调（0.7.9）**：POLICY 要求分发者只做拆解/派发/改派/等待收集/合并汇报，重读文件、反复跑命令/构建测试/项目审计交给分支或 subagent。默认 `leadGuard: 'block'`：当分发模式开启且本会话拥有 running/queued 分支时，`ctx.tools.guard` 在派发前拦截主会话的 `ops_bash`/`ops_inspect_local_file`/`ops_grep`/`ops_glob`/`bash`/`pwsh`/`terminal_send`/`read`/`read_file`/`grep`/`glob`，返回原因并提示委派或先 `/dispatch off`；`dispatch_*`、`subagent`/`subagent_fork`、`apply_patch`/`edit`/`write`、其它会话、无活跃分支时、`/dispatch off` 均不受限。`leadGuard: 'off'` 只关闭硬拦截；无 `ctx.tools.guard` 的旧宿主退回 POLICY 建议。
- **自愈自成长（0.7.8）**：分支完成后在 `result.json` 的 `skills` 主动上报可复用能力；`dispatch_collect` 写报告时自动收获（只收 done + 未改向；校验/丢弃坏项；同名原地更新；幂等；`$DSH_HOME/storages/dsh-dispatch/skills.json`，按 workspace/cwd scope；默认 200 条/scope、90 天 TTL；坏文件 `.corrupt-*` 后重建）。后续分支按 `title+goal+acceptance` 相关性从同 scope 能力库选最多 5 条注入任务包（含校验过的 artifact 路径；不相关不注入；无能力零注入；累加 uses）；`dispatch_collect` 摘要/REPORT 增「可复用能力」节并返回 `skills`；`/dispatch skills [关键词]` 可查看；`skillsEnabled:false` 全关。能力只是可参考的提示文本，不自动执行、不替代验证。
- 建批与报告（0.7.2）：`dispatch_spawn` 先创建批次目录再写 state，`mkdir` 失败不会留下孤儿 `running` 批次（L5）；collect 摘要新增「失败 N」并返回 `counts`（含 `failed`），`REPORT.md` 增「结果统计」节、failed 行标「失败（运行时；…）」只计 failed（hung/unknown/stalled/aborted/blocked + done/partial 才计 partial），逐支「遗留」支持字符串与字符串数组 `open`（L8）；`GET api/dispatch-board.data` 走宿主 owner 鉴权（非 owner 401/403），但对 owner 全局只读可见（L10，见安全边界）。
- `cwd` 是整次调用的单个参数；要给不同目录只能分多次派发。没有 worktree 隔离与自动 merge（`collect` 给实测 diff 与冲突清单，合并手工做）。
- 人工介入/过时结果的检测只看最近 `eventWindowMessages` 条对话消息窗口（默认 60、可配 20–300）；更早的插话可能滚出窗口，窗口截断会显式提示；`result-stale` 仍看最近回合/消息。
- 并发的边界：`maxWorkers` 只数派发分支，不含分支内子代理；0.7.0 起子代理活跃/累计可见（内存计数、重载清零），`team: off` 的任务包要求分支不自开子代理，但没有硬上限；直接点进分支打字唤醒的回合不占名额，也不重开批次；对正在 `running` 的分支用 `queue` 续话跨回合不单独计一轮。硬并发请压在模型/宿主机层。
- 开关（`/dispatch on|off`）不是安全边界：状态文件在 `~/.dsh`，模型可改；它只是行为约定，不能当权限控制。
- 单实例假设与低优先限制：state 读改写在单 host 进程内同步原子替换，**没有跨进程锁/版本校验**（L3；多个 host 共享 `$DSH_HOME` 同时写可能丢更新或突破 `maxWorkers`）；审批列表只裁剪已决记录（L2，总数约 100，未决靠超时/sweep 清理）；子代理记账为内存 Map（L9，约 600 活跃才触发清理、插件重载清零），仅可见性非硬限制。
- 内部验收清单：[docs/INTERNAL-TEST.md](INTERNAL-TEST.md)。
