# 「贪心的包工头」内部测试说明（v0.7.10）

把一个任务分发给多个**独立的主对话**并行执行——不是子智能体，侧栏里就是普通对话，可以点进去接管。收尾时按结果文件与运行时状态汇总，缺口显式列出。

包名：`@ouyangqiusheng/dsh-dispatch` · 插件显示名：贪心的包工头 · 侧边看板显示名：**贪心包工头任务看板** · 兼容 DSH `>=0.3.0-rc.1 <5.0.0-0`（0.3.0-rc.3 与 0.4.0-rc.1 实测）
上架状态：**已上架发布**——npm `@ouyangqiusheng/dsh-dispatch@0.7.10`（latest）、GitHub 仓库 `Qthinoyy/dsh-dispatch`；市场 PR `awesome-dsh-plugin/awesome-dsh-plugin#24236`（已于 2026-12-21 合并）· `#28450`（开放中，把条目 tarball 更新到 v0.7.10）。`plugin_audit` **47/47**。

## 安装

```powershell
# 推荐：从 npm 安装（发布未满 24h 时带版本号）
dsh plugin --profile <你的 profile> add @ouyangqiusheng/dsh-dispatch@0.7.10

# 或从 Release / tgz 资产安装
dsh plugin --profile <你的 profile> add <路径>\ouyangqiusheng-dsh-dispatch-0.7.10.tgz
```

装完在插件页确认「贪心的包工头」已启用（`application: applied`），或把包名加入该 profile 的 `dsh.profile.bundles`，重启 profile 或让插件管理器热加载。**装好后刷新一次页面**以加载 `client.js` 的新看板名称、状态修正与审批卡片 body。

**验证安装**：任意对话里发 `/dispatch-status`（裸发，不带参数），应回显：

```
多对话分发：关
本会话批次：0
状态文件：...
切换：/dispatch on 或 /dispatch off
```

左侧栏应出现「**贪心包工头任务看板**」图标，点开标题是「贪心包工头任务看板」（空状态有提示）。

## 最小冒烟（约 3 分钟）

1. 在一个对话里发 `/dispatch on`（若斜杠命令被吞，直接说「打开多对话分发」，模型会调 `dispatch_mode`）。
2. 说：「分发两个互不相关的任务，一个写 A，一个写 B」。预期：侧栏新增两条 `[d-xxxxxxxxxxxx/b1] …` / `[d-xxxxxxxxxxxx/b2] …` 独立对话并各自开跑；原对话里出现 `dispatch_spawn` 的成功结果（返回值带 `state`、`depends_on`）。
3. 说：「看看进度」。预期：`dispatch_status` 返回一张表（分支 / 状态 / 轮次 / 最近工具 / 文件 / 空转）+ `tokens`；侧边栏看板 4 秒内显示这一批。
4. 说：「汇总一下」。预期：`dispatch_collect` 返回汇总串与 `tokens`，并写出 `<工作目录>/.dsh-dispatch/<批次>/REPORT.md`（含缺口/写冲突/遗留事项/Token 用量）。

## 重点验证项

| 项 | 预期 |
|---|---|
| 开关 | 新对话默认关；`/dispatch on` 后才可派发。关闭后已派出的对话继续跑；关着时只有 `dispatch_mode` / `dispatch_status` 可调，其余 6 个工具被拒（共 8 个工具） |
| 独立主对话 | 每条分支在侧栏可见、可点进去打字；不是子代理树里的节点；分支内再调 `dispatch_spawn` 被拒（深度 1） |
| 权限继承 | 分支权限与你派发时的预设一致（返回值 `permission: applied`）；指定更宽的预设被拒；`custom`/`auto` 时拒派；回写失败归档分支并标 failed（整批继续） |
| 结果契约 | 分支写 `result.json`；缺失/null 记 `no-result`，空对象/非对象/未知 status/缺 summary 记 `invalid-result`，不算完成；`target=changed/aborted` 降级；`open` 进「遗留事项」（0.7.2 起字符串或字符串数组都接受，逐支「遗留」同样渲染，空/空白忽略） |
| 干预 | `dispatch_send` 的 `steer` 能立刻纠偏；`dispatch_cancel` 停当前轮但保留排队；对已结算分支 `dispatch_cancel` 返回 `accepted:false`，不重开批次、不重置汇总标记 |
| 汇总 | `REPORT.md` 含「结果统计」「缺口」「写冲突」「遗留事项」「Token 用量」「口径与边界」；`open` 里的未解决问题会单列；0.7.2 起 `dispatch_collect` 摘要新增「失败 N」并返回 `counts`（含 `failed`），`REPORT.md` 新增「## 结果统计」且 failed 行标「失败（运行时；…）」只计 failed；`open` 兼容字符串/数组（`REPORT.md` 逐支「遗留」与「遗留事项」都渲染，空/空白忽略） |
| 人工介入（防误报） | 仅在分支对话里**手动打字**（`source.kind=user` 且 rpcId 非派发前缀）后：`dispatch_collect` 报 `human-intervention`；若 `result.json` 早于这句话/新回合，再报 `result-stale` 并按“部分完成”计；`dispatch_status` / 看板该支标 ✋ / ⚠。**系统自动注入的 runtime-context / time-context / skill-catalog 等提醒不算介入、不触发 stale**（正常分支不应出现 ✋ 或 `human-intervention`） |
| 运行中旧结果 | 分支仍是 running/waiting 但已有 `result.json` → `still-running` 缺口，不算完成 |
| 实测 diff | 「改动文件」优先显示宿主实测的 `+增/-删`；拿不到时标注「分支自报」；冲突按实测 ∪ 自报取并集判 |
| 并发队列 | 设 `maxWorkers: 1` 后派 2 支：第一支 `running`，第二支 `queued` 且无会话 id；第一支回合结束后第二支自动开工 |
| depends_on | `depends_on:[0]`：前序完成前保持 `queued`；前序 failed/aborted/blocked/丢失 → 依赖者 `cancelled`（`dependency_failed`）；上游在等位被用户取消 → 依赖者 `dependency_cancelled`；非法下标（自引用/越界/重复）被拒 |
| 批次回流 | 整批全部终态后，发起会话只收到**一条**汇总消息（requestId 含 `<批次>:summary`），含计数并提示 `dispatch_collect`；不重复 |
| 续派重开批次 | 对已结算分支 `dispatch_send`：有空位立刻回 `running`（复用会话、不新建会话），批次回 `running`、`summarySent` 复位；满员则 `queued`、返回 `queued:true`，等位期间多次发送按序投递；`dispatch_cancel` 可取消等位续派（不投递）；新一轮全结算后再发**一条**新汇总；中途 `dispatch_collect` 写临时报告但保持 `running` |
| 贪心包工头任务看板（侧边栏） | 图标/标题均为「贪心包工头任务看板」。进行中批次排最前、其余倒序（默认展示最多 8 个，可展开/收起）；顶部：并发上限、单批上限（16）、运行/排队（仅存活会话）、进行中批次、待审批数；分支行：状态徽标、结果判定+摘要、依赖、权限/Team、待审批（工具 + `ap-…`）、失败原因+分类、Token（入/缓存读/缓存写/出）、会话尾号。每 4 秒刷新（后台标签暂停） |
| 看板状态归一化 | 旧版本记录（无 `state`）→ 徽标“历史/已结束” + 旧版本记录，**不显示运行中**；会话已被删的旧批次 → 批次 `orphaned`/`legacy-orphaned`，默认**隐藏**，底部「显示已删除/历史批次 (N)」（N 为 orphaned ∪ legacy）才显示，并标「会话已删除」。删除一个正在跑的分支会话（且不是 pending 审批）→ 约 5–10 秒（连续两次 `session/not-found`，间隔 ≥3 秒）收敛为 failed（`会话不存在/已删除`），依赖者取消，看板不再计运行。仅 `state()` 瞬时超时/报错**不会**判 failed（≥6 次/≥20 秒才记 `状态读取失败`）。冷会话（host 重启/卸载后 `active:false`）按本轮 `turn/end` 收敛：completed→done；无本轮 `turn/end`→failed（`会话中断/已卸载`），绝不谎报完成；等按钮审批的分支不被 reconcile 结算（仅本进程仍有活等待者且未超时；超时按 `cancelled` 收尾，重载/重启遗留的无等待者 pending 会被 sweep 标 `expired`/`timeout` 并 cancel 对应 running 分支、结算 `cancelled`，释放名额，见审批超时行） |
| 失败诊断 | 各类 `turn/end`：error（如 `Connect Timeout` / `context deadline exceeded` → `连接/请求超时`；429 → `限流（429）`；context → `上下文超限`）、`max-tokens` / `max_tokens` / `max tokens` → **failed** + `输出超限（max-tokens）`、`aborted` → aborted、`blocked` → blocked；`forked`/未知 → failed。`dispatch_status` 分支含 `error`/`error_kind`；`dispatch_collect` failed 缺口带 `[分类] 原因`；`REPORT.md` 带原因；`max-tokens` 的依赖者被取消。0.7.2 起补 `max_tokens` / `max tokens` 变体与 `context deadline exceeded`→连接/请求超时；仍为关键词启发式 |
| 子代理可见性与资源口径（0.7.0） | `maxWorkers` 只数派发分支。分支内自开子代理（`subagent` 工具，即使 `team:off` 仍存在）通过宿主 `agent/created`/`agent/disposed` 统计：`dispatch_status`/`dispatch_collect` 返回 `agents: {active, seen, by_branch}` 与每支 `subagents_active`/`subagents_seen`；看板顶部显示「子代理(活跃/累计)（不占名额）」、分支行有计数；`REPORT.md` 与文本看板同样显示。嵌套子代理（父为子代理）归到同一分支。子代理 dispose 后活跃减、累计保留；插件重载计数清零。这是**数量**可见，不是对话内容可见：子代理的对话内容不可见、不进汇总（汇总只读该分支 `result.json`）。`team:off` 分支任务包明确写“不要自开子代理”（指令，不是硬拦截）；`team:on` / `inherit`（调用者开启时）任务包鼓励按任务需要自由拆分子代理提速，不设数量建议/上限（0.7.1 已去掉“建议每支 ≤2”），仅提示不占名额、不进汇总。**这是可见性不是硬上限** |
| 事件窗口与截断披露（0.7.0） | 配置 `eventWindowMessages`（默认 60，可配 20–300）：调大后 `dispatch_status`/`dispatch_collect` 的 `window.messages` 等于设置值，`REPORT.md` 标题与口径节显示对应数字。把 fake `events.hasMore` 置真：`dispatch_status.window.truncated`、分支 `window_truncated`、`dispatch_collect.window.truncated` 为 true，`collect.summary` 追加「事件窗口（最近 N 条消息）已截断：bX…」，`REPORT.md` 出现「本次窗口已截断：b1」「可能漏计」 |
| 口径与边界（0.7.0） | `dispatch_collect` 写出的 `REPORT.md` 固定含「## 口径与边界」：失败分类为关键词启发式；Token/人工介入只覆盖最近 N 条窗口（截断点名）；maxWorkers 不计子代理并给观测计数；共享工作目录/无 worktree/不自动合并，write_scopes 只做预检与事后冲突；开关不是安全边界。文件仍含实测 diff 与冲突清单 |
| Token 用量 | 分支有模型调用后：`dispatch_status` 的 `tokens`（逐支与合计，含 `input`/`cacheRead`/`cacheWrite`/`output`/`total`/`steps`）非零；`dispatch_collect` 的 `tokens` 与 summary 尾部「Token 输入 …（缓存 …+写 …）/ 输出 … / 合计 …」；`REPORT.md`「## Token 用量」逐支+合计，缓存写非零时显示，**分项之和=合计**；看板逐支显示。只统计最近 60 条消息窗口的 `assistant/message.usage`，不是账单 |
| `dispatch_wait` | 有分支仍在跑时调用：阻塞到全部分支结算后返回 `settled:true, timed_out:false` 与当前 board/逐支状态（`branches` 含 error/error_kind/tokens）；到点未结算返回 `timed_out:true` 并带当前 board；已结算/旧记录批次立即返回；等待期间不取消/不唤醒分支；**等到结算时不再另发一条汇总消息**（避免多一轮），超时则之后照常回流；`timeout_seconds` 默认 30、0.05–300 |
| 审批桥（按钮卡片） | 发起会话保持 `workspace-write`（ask）。**直接说普通任务**即可，例如「在 Downloads 创建一个空文件」（不要写“禁止提权/不要绕过”）。分支首次被沙箱拒绝后，工具结果带【权限不足时的下一步】，分支自动带 `sandbox_permissions: "danger-full-access"` + `justification` 重试 → 发起会话收到含 `approval_id` 的桥消息 → 回复末尾写 `action-card`，下方出现带「允许一次 / 拒绝」按钮的卡片（`approval: ap-…`）。点「允许一次」→ 分支那次调用以提权模式执行（`allowed-once`）；点「拒绝」→ 不执行、分支按 blocked 收尾；超时（900 秒）/取消 → `cancelled`。模型侧没有 `dispatch_approve` 工具，不能代批；其他会话/重复点击/过期点击不生效。0.7.2 起插件端 `dispatch-approval` kind 用 `ctx.inject` 延迟注册，`actionCards` 服务晚到也能注册（M2） |
| 审批系统 Toast（0.6.0） | 前提：本机已启用 `@local/dsh-desktop-kit`（`notify` 工具在工具列表里，Windows）。发起会话处出现待审批卡片的同时，Windows 右下角/通知中心弹一条 Toast：标题「贪心包工头 · 待审批（分支 b1）」，正文含「bash」/原因/审批 `ap-…`/批次 id/「允许一次 / 拒绝」提示。每个审批只弹一次（看板刷新不重复）；`notify` 抛错/缺失或被 `approvalNotify:false` 关掉时审批流程照常（不报错、不改变放行结果）；专注助手/系统通知关闭可能看不到横幅（与黑心包工头相同限制） |
| 审批超时/失效 | 不点卡片 900 秒后：等待中的审批请求以 `cancelled` 返回、审批记录 `decision=timeout`（**正常超时不强行 cancel 分支**，分支随宿主 `turn/end` 收敛；fail closed）；之后再点卡片显示超时/失效。插件重载/重启遗留的无等待者 pending 会被 sweep 标 `expired`/`timeout`：对应 running 分支**先结算 `cancelled`（释放槽位、依赖者 `dependency_cancelled`）再异步 best-effort cancel**（不阻塞 pump/spawn），旧卡（含已结算/已删除分支）不再放行 `allowed-once`；null/数组坏记录 refused。等按钮卡的分支（活审批）不会被 reconcile 误判 done/failed |
| 0.7.2 建批顺序（L5） | `dispatch_spawn` 先创建批次目录再写 state；自动化回归：把 `cwd/.dsh-dispatch` 置为普通文件使 `mkdir` 失败 → 工具报错且 state 不出现任何新批次（无 `status: running`、分支全 `queued` 的孤儿批次）；独立 QA 另用 `adv-l5-fixed` 22/22 验证通过，回退旧顺序会失败 |
| 0.7.2 报告与摘要（L7/L8） | `dispatch_collect` 摘要新增「失败 N」并返回 `counts`；`REPORT.md` 增「## 结果统计」；逐支 failed 标「失败（运行时；…）」只计 `failed`，`hung/unknown/stalled/aborted/blocked` + `done/partial` 才计 `partial` 并记 `runtime-downgrade`（failed 不再写“按部分完成计”）；`verify-model` 覆盖：字符串 open 双处渲染、空白忽略、counts 十桶/混合桶、aborted+done partial 标签、结果统计节 |
| 0.7.2 M1 竞态/旧卡/阻塞加固（QA 后） | 自动化覆盖：① fake `cancel` 同步 emit `turn/end(aborted)` → 分支仍是 `cancelled`、依赖者 `dependency_cancelled`、cancel 仍被请求；② `cancel` 永不 resolve → `dispatch_spawn` 仍及时返回并启动新分支；③ 分支已 settled 后点旧卡 → phase=`expired`、waiter=`cancelled`、分支保持 done；④ `approvals[id]=null` → `act` refused 不抛错；⑤ 已 `settled/done` 的分支后续会话有晚到活动（fake state=inactive 变 running + 新 tool/call）→ `dispatch_status` 仍 `idle`/done、`dispatch_collect` 无 `still-running` 缺口且 counted done（0.7.3，K5）；⑥ 独立 QA 探针复现回退版本会失败（`log-m1-races`、`bridge-cancel-race-probe`、`bridge-deadbranch-probe`） |
| 0.7.4 卫生版（L2/L3 文档、L4、L6、低优先观察） | `approvalTimeoutSeconds` 夹取 0.05–604800 秒、非法回退 900、<1 秒提示毫秒；`cards.record` 同步/异步异常兜底；顶层 approvals 为数组时看板隐藏并经 sweep 归一为 `{}`；`boardData.result.open` 字符串计 1；L4：重开 drain 时先入链全部 pendingSends，drain 中新 `dispatch_send` 排后（测试队列 m1,m2 被 gate 阻塞时 m3 立即入链但不先投递，释放后顺序 m1→m2→m3）；L6：prompt/cancel 抛错后还原 `status/summarySent/summaryAttempts/startedAt`；输出 lossless JSON 断言（无 undefined/NaN/Infinity）。L2/L3/L9 保留为已知限制 |
| 0.7.5 DSH 0.4.0-rc.1 兼容 | 隔离 profile 加载 0.4.0-rc.1 Web host，侧栏看板与 board API 正常；真实模型完成 `dispatch_mode → dispatch_spawn → dispatch_wait → dispatch_collect`，分支 b1 创建、继承权限、写 `result.json` 并 `done` 结算，生成 `REPORT.md`。未改运行时代码，自动化 422 项仍全过 |
| 0.7.6 版本范围放宽 | `engines.dsh` 统一为 `>=0.3.0-rc.1 <5.0.0-0`；semver 校验旧 0.3、0.4.0-rc.1、4.9.9 通过，5.0.0-0/5.0.0 拒绝；运行时代码不变，422 项全过 |
| 0.7.7 子目录 cwd 的 workspace 归属修复 | `cwd` 精确等于 workspace 根目录 → `session.create({ workspaceId })`；`cwd` 为 workspace 主目录子目录 → `session.create({ cwd })` 后 `workspace.attachSession(branchSessionId)` 挂到最近祖先 workspace（优先调用者自己的），侧栏不再落「未分组」。`verify-host` 新增 4 项：子目录 cwd-only 创建 + 挂载记录、批次保存 `groupWorkspaceId`、精确根目录不重复 attach、attach 失败仍启动分支；旧版 DSH 无接口/无祖先 workspace 自动退回原行为；修复前已创建会话不回溯迁移 |
| 0.7.8 自愈自成长（skills 上报/能力库/注入） | 结果契约新增可选 `skills`，分支完成后主动上报可复用能力；`dispatch_collect`（write=true 且 skillsEnabled）收获 done+未改向分支的 skills，坏项 skipped、同名更新/幂等、TTL 90 天、每 scope 200 条；持久化 `DSH_HOME/storages/dsh-dispatch/skills.json`，坏文件自动 `.corrupt-*` 重建；`dispatch_spawn` 新分支按 title+goal+acceptance 相关性命中最多 5 条注入任务包（只注入匹配项，含已校验 artifact 路径，uses++）；`REPORT.md`/collect 增「可复用能力」，`/dispatch skills [关键词]` 可查；`skillsEnabled:false` 全关。新增 `verify-skills` 38 项；verify-model 120、verify-host 99；合计 480 |
| 0.7.9 分发者轻量协调守卫（lead guard） | POLICY 新增强建议：分发者只做轻量协调，重读/跑命令/审计交给分支或 subagent；默认 `leadGuard:'block'` 用 `ctx.tools.guard` 在分发者拥有 running/queued 分支时拦截重活工具（ops_bash/ops_inspect_local_file/ops_grep/ops_glob/bash/pwsh/terminal_send/read/read_file/grep/glob），返回原因并提示委派或先 `/dispatch off`；`dispatch_*`、`subagent`/`subagent_fork`、`apply_patch/edit/write`、其它会话、无活跃分支与 `/dispatch off` 放行；`leadGuard:'off'` 只关硬拦截；无 `ctx.tools.guard` 旧宿主退回 POLICY。新增 `verify-lead-guard` 12 项；verify-host 101；合计 494 |
| 0.7.10 主动压缩（proactive compaction） | 分发模式开启的会话在 `turn/end` 后，压力 ≥ `compactRatio`（默认 0.6）且 agent 空闲时调用宿主 `ctx.compaction.compactNow` 压缩旧历史（忙碌重试 3 次、冷却 60s、120s 超时、失败静默）；`dispatch_send` 重开空闲分支时，续派 prompt 入队前先按同一阈值压缩旧历史（维护期内 prompt 排队、失败照常续派）；任务包新增「## 上下文纪律」，POLICY 增加主动收口与运行中分支收敛提醒；`/dispatch status` 显示开关与阈值；`proactiveCompact:'off'` 关闭自动触发。新增 `scripts/verify-compact.mjs` 23 项；`verify-model` 120→121；合计 **518** 全过。 |
| 归档 | `dispatch_archive` 把整批分支从侧栏归档；空失败批次会被剪除（state + 目录），仍有排队/运行的批次不允许剪除 |

## 已知限制（不是 bug）

- 主动压缩（0.7.10）只减小模型上下文、不删事件日志；需要 agent 空闲才能压，运行中的分支由 DSH 自带压力压缩处理（无法强压）；缺少 `compaction`/`tokenMeter` 服务时静默跳过；无跨进程压缩协调；`proactiveCompact:'off'` 不影响任务包/POLICY 文案。
- 默认关闭，**每个新对话都要先开一次**。
- 权限继承是**派发时快照**：之后改自己的权限不会回溯影响已派出的分支；继承规则只收窄不放大。
- 审批系统 Toast 依赖 `@local/dsh-desktop-kit` 的 `notify` 工具（Windows；默认 `approvalNotify:true` 可关）；非 Windows、未装/禁用 desktop-kit、`notify:false` 或系统专注助手/通知设置下可能无声/不显示，best-effort 不影响审批；每个审批只在 pending 建立时发一次。
- 审批桥只在分支继承到 `ask` 策略时生效；`never` 时宿主直接拒绝，无审批可桥。卡片由发起会话的模型按桥消息写 `action-card` 产生，模型漏写/用户不点会超时（fail closed）。待审批只在本进程有活等待者且未超时时阻塞 reconcile；插件重载/宿主重启后遗留的无等待者 pending 审批会被 sweep 标 `expired`/`timeout`，对应 running 分支被 cancel 并结算 `cancelled`（释放 `maxWorkers` 名额），旧卡片不再能放行（0.7.2，M1）；审批按钮 kind 用 `ctx.inject` 延迟注册，`actionCards` 晚到也能注册（M2）。
- “任务说明/用户明确说不要提权则分支不申请”依赖模型遵从说明，代码不做关键词硬拦截；要硬禁审批就把预设设为 `never`。
- `maxWorkers` 只数派发分支：分支内部 `team: on` / 自带 `subagent` 子代理不占名额（默认 `team: off` 也不移除宿主的 `subagent` 工具）；0.7.0 起通过 `agent/created`/`agent/disposed` 内存统计并显示活跃/累计子代理（重载清零；只是**数量可见性**，不是对话内容可见、不进汇总，也不是硬上限），`team: off` 的任务包会要求分支不要自开子代理（属指令，不是硬拦截），`team: on` / `inherit`（调用者已开）鼓励按需自由拆分且不设数量建议/上限（0.7.1 取消“≤2”）；你直接点进分支打字唤醒的回合不占名额也不重开批次；向 `running` 分支发 `queue` 消息跨回合不单独计一轮。
- 沙箱拒绝提示是文本启发式（仅运行中分支、六种可提权工具、参数无 `sandbox_permissions`）；普通输出里恰好含 `permission denied` 等词可能多给一次提示（不改变权限，仍需用户点卡片）；已带提权参数的尝试不会重复提示。
- 失败分类是关键词启发式（原文 `error` 仍保留；输出超限含 `max-tokens` / `max_tokens` / `max tokens`，`context deadline exceeded` 归连接/请求超时；`max-tokens` 变体/`forked`/未知结束原因按 failed）；Token/人工介入只统计最近 `eventWindowMessages` 条消息窗口（默认 60，可配 20–300；`hasMore` 截断会在 status/collect/看板/REPORT 标注并点名；调大窗口降低漏计但不保证全量，不是计费账单）；会话丢失仅认宿主明确 `session/not-found`，瞬态读错不判删除。
- 合并是**手工**的：`collect` 给实测 diff 与冲突清单，不自动 merge；分支与主对话**共享工作目录，没有 worktree/隔离**，`write_scopes` 只做派发前重叠预检 + 事后冲突清单，不阻止运行时越界（靠权限沙箱/审批兜底）；并行越多人工收尾负担越大（worktree 隔离是后续大版本候选）。
- **开关不是安全边界**：`/dispatch on|off` 记在 `~/.dsh` 状态文件里，模型可改；它只是行为约定，不能当权限控制。真正的边界是权限预设、宿主沙箱、审批桥、保留路径/写范围预检与目录 containment。
- 没有审批门（对 `dispatch_spawn` / `dispatch_send` / `dispatch_archive` 等派发侧动作再做执行前人工确认）；没有逐支进度自动推醒（待审批/阻塞/空转不会单独提醒；只有批次结算一条汇总 + 看板轮询）；没有队列手术（改/删已排队消息）；没有反归档。
- 人工介入/过时结果只看分支**最近 60 条 `user/message` + `assistant/message` 对话消息**窗口（系统注入的 runtime-context/time-context/skill-catalog/action-cards 不算介入；工具调用/结果/步骤/回合等事件不计数，但随窗口一起返回并参与判定）；一次插话要滚出窗口得其后又产生约 30 个来回，正常一次任务不会。
- 分支共享工作目录，靠 `write_scopes` + 保留路径自律（`package.json`、`cordis.patch.yml`、锁文件、`CHANGELOG.md`、`.gitignore` 不能被分支认领）。
- 开关不是安全边界：模型可写 `~/.dsh`，能自己改状态文件；真正的边界是归属校验、目录 containment、权限只收窄、保留路径/写范围预检、审批桥与 fail-closed 超时。看板只读路由 `GET /api/dispatch-board.data` 走宿主路由层的 **owner 鉴权**（非 owner 请求会被拒 401/403），但对 owner 是全局的：本机 owner 的任意会话页面都能读到所有批次的标题、目标、摘要、审批原因等派发元数据，不是跨会话机密（全局看板的设计例外）；写操作仍按批次归属校验（0.7.2 明确，L10）。
- 0.7.2/0.7.3/0.7.4 修复口径：审批只在本进程有活等待者且未超时时阻塞 reconcile；正常超时只让等待中的审批请求返回 `cancelled`/`timeout`（不强行 cancel 分支，分支随宿主 `turn/end` 收敛）；重载/重启遗留的无等待者 pending 被 sweep 标 `expired`/`timeout`，对应 running 分支先结算 `cancelled`（释放槽位、依赖者 `dependency_cancelled`）再异步 best-effort cancel（避免 `turn/end(aborted)` 竞态、不阻塞 pump/spawn）；旧卡（含已结算/已删除分支）不再放行 `allowed-once`；M2 延迟注册 + register/record 异常兜底；L5 先 mkdir 后 state（有自动化回归）；L7 分类扩展；L8 failed 单列 + 结果统计 + collect counts + `countRows` 同源 + 字符串 open；L10 路由 owner 鉴权说明；0.7.3：已 `settled/done` 分支即使会话有晚到活动，status/collect 仍按 `done`/`idle`（durable outcome 优先，不再报 `still-running`/降级 partial）；0.7.4：超时夹取与提示、approvals 畸形归一、看板 open、L4 续派 FIFO、L6 失败回滚、cards.record 异步拒绝兜底、runtime-downgrade 文案、输出 lossless JSON 断言。独立 QA（b5 + 4 子代理）发现并修复了 4 个重要边界问题；测试 10/114/85/51/47/115 = **422** 全过。
- 低优先已知限制（0.7.4 文档化）：L2 审批列表只裁剪已决记录（总数约 100，未决靠超时/sweep 清理）；L3 state 读写无跨进程锁，按单 host 实例设计，多进程共享 `$DSH_HOME` 同时写可能丢更新或突破 `maxWorkers`；L9 子代理记账为内存计数、约 600 活跃才触发清理、插件重载清零，仅可见性不是硬限流；`needs-approval + done` 仍按结果文件计 done（缺口另列）。超时提示夹取 0.05–604800 秒，非法值回退 900。0.7.7 起子目录 cwd 分支挂到最近祖先 workspace；无 workspace 祖先或旧版 DSH 仍可能未分组，修复前已创建会话不回溯。

## 复跑测试

tgz 里带 `test/` 与 `scripts/`。解包后在 `package/` 目录：

```powershell
npm test
```

预期全部通过：

```
smoke: 10 checks passed
verify-model: 121 checks passed
verify-skills: 38 checks passed
verify-lead-guard: 12 checks passed
verify-compact: 23 checks passed
verify-host: 101 checks passed
verify-queue: 51 checks passed
verify-bridge: 47 checks passed
verify-resilience: 115 checks passed
```

合计 **518** 项。上架审计：`plugin_audit` **47/47**（npm 已发布、仓库已建，0 阻塞 0 建议）。文档：`README.md`、`docs/DETAIL.md`、`docs/DESIGN.md`、`docs/INTERNAL-TEST.md`、`CHANGELOG.md`。

## 报问题时请附上

- DSH 版本、profile 名
- 批次 id（形如 `d-xxxxxxxxxxxx`）或 `~/.dsh/storages/dsh-dispatch/state.json` 的相关片段（含 `approvals` 记录）
- 报错原文（工具返回的 message / code）；审批问题请附发起对话的卡片截图或分支的工具结果截图；看板问题请附刷新后的面板截图
- 是否开了 `team`、`permission`、`maxWorkers` 改过什么
