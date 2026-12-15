# MyMuse 补全规格（Completion SPEC）

> **派发对象**：正在完善 `E:\Deepseek\work\MyMuse` 的 AI 编码 Agent
> **生成依据**：2026-11-26 对该仓库的只读审计（README、docs/*、benchmarks/*、tests/*、services/*、docs/verification/*）
> **审计基线**：工作区当前状态，HEAD = `ef7565e`（含大量未提交改动）
> **如何使用**：放到项目 `docs/COMPLETION_SPEC.md` 后按 W1→W8 执行；每项完成后在 §7 回执勾选并附证据路径。**不要跳过 §1。**

---

## 0. 一句话结论

六条简历功能的**代码骨架是真落地的**（Cloud Hypervisor provider、SPIRE/SPIFFE、AES-256-GCM 凭据 + 出口网关、四级风险策略 + 污染标签、Playwright ARIA、三层记忆 + 四字段交接均为真实实现），但**作为量化成果基本不成立**：13 个简历数字里，`400ms / 120 真机实例 / 98.1% / 4.7% / 96.2% / 3000万→600万 / 25→5 分钟` 七项被仓库自己的文档标为「待测」或根本没有结果文件；`8000 / 2400 / 13000→450` 有产物但全部是 fixture / 合成标签 / 无模型回放；`4188ms`、`19988500→1027905`、`12/12 契约`、`8/8` 等实测值与简历口径不符。

五项交付：B1/B2/B4 **部分完成**，B3（面试回答文档）、B5（开发运行问题记录）**缺失**。

---

## 1. 最高优先级约束（P0，违反即返工）

1. **禁止伪造测量**：不得用硬编码常量、生成样例、回环假 provider、fake provider、无模型回放的结果冒充真实环境实测。不得为了让报告好看而调小样本、改阈值、改标签。
2. **禁止改写历史报告**：不得修改 `docs/verification/**` 下已有 JSON/日志的数值、`host`、`workflow`、`provider` 字段。已知存疑点：`docs/verification/2026-11-25/README.md:10` 自述「归因报告的主机名替换为操作系统名称」，`docs/verification/2026-11-25/attribution.json:6` 写 `PostgreSQL` 而 `.data/benchmarks/attribution.json` 为 `embedded-test-database`(PGlite)。**必须核实原始报告、还原真实字段，或在报告中显式标注改写原因与原始值**。新结果一律写入新目录（如 `docs/verification/<新日期>/`）。
3. **标签与被测策略不得同源**：`services/agent_core/benchmarks/risk_eval.py:41-57` 的 2400 样例标签由 `index%3 / index%11` 生成，与策略同源，必然得到 100%/0%。真实标注集必须独立产生（人工/外部标注，与策略实现者分离），并保存标注者、标注时间、类别分布、SHA-256。
4. **达不成的指标如实降级**：把简历里的数字改为「实测值」或「目标值 + 待测」，不要圆。README / 文档 / 面试稿三处口径必须一致。
5. **环境隔离**：Windows 原生无 KVM；本机 WSL2 加载 `kvm_intel` 后 `/dev/kvm` 可用（双 VM 已验证，`docs/TWO_VM_VERIFICATION_zh.md:43`），但内存约 8 GiB，不足以做 120 实例容量测试。**禁止把 `MACHINE_PROVIDER=fake` 或 Docker 的结果写成真机结果**，报告必须带 `provider`、`realCloudHypervisor`、`host kernel`、`guest 规格` 字段。
6. **保留来源与合规**：`NOTICE`（CopilotKit/openmuse @ `a4944f4c…`）、`LICENSE`、README 第 5 行的来源说明必须原样保留；不得删除或改写开源归因。不得提交 `.env`、`DEEPSEEK_API_KEY`、OAuth 凭据、SVID 私钥；示例一律用占位符。
7. **不重复造轮子**：§2 列出的是已验证完成的部分，只做补齐与引用，不要重构或回退。
8. **每个数字必须可追溯**：`脚本路径 → 复现命令 → 结果文件 → 样本量 / 分子分母 → 运行环境与版本 → 口径边界`，缺一不可。

---

## 2. 已完成，禁止重做（仅需引用）

| 能力 | 证据 |
| --- | --- |
| Cloud Hypervisor 真 provider（v55.0 API、qcow2/快照、RAM+磁盘清单） | `services/infra/internal/machine/cloudhypervisor.go`、`cloudsnapshot.go`、`infra/ch/mymuse-guest.service` |
| 双 VM 真机隔离 / 快照恢复 / 跨 VM 任务接管（功能级通过） | `docs/verification/2026-11-26/two-vm-smoke.json`、`two-vm-task-handoff.json`、`two-vm-ui.json`、`environment.json` |
| SPIRE 真实签发 4 个 SVID + 严格 mTLS 权限校验 | `docs/verification/2026-11-26/spire-issuance.json`、`two-vm-go-tests.log`、`infra/spiffe/*` |
| AES-256-GCM 凭据 + 60 秒一次性出口令牌 + 撤销失效（含真实 PostgreSQL 集成测试） | `services/infra/internal/credentials/store.go`、`internal/api/egress_integration_test.go` |
| 四级策略 + 污染标签 + 30 条独立人工场景标签 | `services/agent_core/app/policy.py`、`benchmarks/risk-scenarios-v1.json` |
| Playwright 真实 Chrome ARIA/稳定引用 + Canvas/PDF 截图降级 + 最终状态断言 | `apps/worker/src/observation.ts`、`apps/worker/benchmarks/page-context.ts`、`docs/verification/2026-11-25/page-context.json` |
| 三层记忆 + 四字段交接 + 旁路 Memory Agent + 多设备字段级合并 | `docs/ARCHITECTURE.md`、`tests/task-handoff.test.ts`、`docs/MEMORY_VERIFICATION_zh.md` |
| DeepSeek 真实付费 API 500 轮配对缓存实测 | `docs/verification/2026-11-25/cache-live-500.json` |
| PostgreSQL 16 / OTel Collector / SSE 同步 / 三语言 instrumentation | `infra/compose.yaml`、`apps/server/src/db.ts`、`apps/server/src/telemetry.ts` |
| 来源与 NOTICE | `README.md:5`、`NOTICE:1-2`、`LICENSE` |

---

## 3. 缺口总表

| ID | 对应需求 | 现状证据 | 缺口 | 优先级 |
| --- | --- | --- | --- | --- |
| G1 | B1 六模块跑通 + 环境/命令/版本 | `docs/SETUP.md`、`docs/OPERATIONS.md`、`docs/MANUAL_TEST_zh.md:3-53`、`package.json`、`go.mod`、`pyproject.toml` | 无「模块 × 环境 × 启动命令 × 版本 × 实测状态」对照表；默认 `WORKSPACE_MODE=sample` / `AGENT_BACKEND=sample` / 假 Token / `MACHINE_PROVIDER=fake`，不是六模块真实端到端跑通 | P0 |
| G2 | A1 隔离恢复 400ms / 12 类 / 120 实例 | `README.md:77`、`docs/BENCHMARKS.md:11`、`environment.json:29`=4188ms、`benchmarks/resilience.ts`=12/12 本地契约 | 真机 p95、20 样本、双故障类型、120 真机实例全部无结果；「12 类故障」被误读为 12 项夹具契约（`docs/OPERATIONS.md:27-29` 说明 Windows 仅覆盖 4 类 fake） | P1 |
| G3 | A2 8000 并发 100% 归因 / 跨 Agent 隔离为 0 | `docs/verification/2026-11-25/attribution.json`（8000/8000，但 `concurrency=50`、`workflow=generated fixture actions`）、`.data/benchmarks/attribution.json`=PGlite | 并发口径不清、数据库口径不一致、动作自生成、跨 Agent「工作区/文件/网络」隔离未端到端验收（`BENCHMARKS.md:8` 自认） | P1 |
| G4 | A3 凭据出口 / 污染撤销 | `MANUAL_TEST_zh.md:66` 真实第三方出口「阻塞」、`spire-issuance.json` `googleLiveAuthorization: pending`、回环假 provider | 真实 OAuth 下发/撤销、guest 内身份续签、污染命中后撤销自主外网的端到端演示缺失 | P1 |
| G5 | A4 2400 / 98.1% / 4.7% | `risk-eval.json`：30 条人工 + 2400 合成，均为 recall=1.0 / FPR=0.0；`RISK_BROWSER_VERIFICATION_zh.md:9` 明写 98.1%/4.7% 待测 | 真实标注集、混淆矩阵、召回/误拦截口径（分母是什么）全缺；`docs/ARCHITECTURE.md` 提到不可逆操作「当前执行路径没有解除拒绝的强化审批流程」 | P1 |
| G6 | A5 13000→450 / 96.2% | `page-context.json`：8/8、长页 6/6、中位 12433.5→372；`RISK_BROWSER_VERIFICATION_zh.md:15` 明写回放没有调用模型、96.2% 待测 | 450 是字符估算预算而非实测 token；无失败样本回归；无模型自主执行成功率实测 | P1 |
| G7 | A6 3000万→600万 / 25→5 分钟 | `cache-live-500.json`：19988500→1027905（下降 94.9%）；`MEMORY_VERIFICATION_zh.md:53` 25→5 待测；`handoff_eval.py` 仅 CSV 汇总器，无 CSV、无结果 JSON | 缓存数字与简历不符；人因实验零观测数据 | P1 |
| G8 | B3 面试回答文档 | 全仓无 `interview / 面试 / Q&A / 口径 / 数字说明` 文档；最接近的 `docs/BENCHMARKS.md` 是结果+边界表 | **完全缺失** | P0 |
| G9 | B5 问题记录 | 无 `ISSUES / TROUBLESHOOTING / 已知问题 / 复盘 / dev log`；仅 `docs/verification/2026-11-26/README.md:12` 零散提及 qcow2 backing_files / GPT 根盘修复 | **完全缺失**，尤其恢复、重复写入、页面操作失败、风险误拦截四类 | P0 |
| G10 | B4 README 架构图 / 截图 | `README.md` 无 mermaid、无 `![...]`；截图已存在于 `docs/verification/2026-10-30/*.png`（22 张）却未被引用 | 缺架构图、缺页面截图引用；运行方式与边界已有，需补链接 | P0 |

---

## 4. 工作项（按序执行）

### W1 — B1：建立「六模块跑通记录表」 `docs/RUN_MATRIX.md`（P0）

**目标**：把「跑通」变成可核对的事实，而不是文档宣称。

- 表格列：`模块 | 进程/服务 | 启动命令 | 健康检查 | 端口 | 依赖与版本 | 真实模式开关 | 本次实测模式 | 实测结果 | 证据路径 | 未跑通原因`。
- 六行必须覆盖：**对话、浏览器、任务、记忆、风险、凭据**。
- 实测模式必须区分 `sample/fake/model/live/cloud-hypervisor`，禁止把 `sample` 写成跑通。
- 环境段记录：OS + 内核、Node/pnpm、Python、Go、PostgreSQL、Docker/WSL2、Cloud Hypervisor、SPIRE、Chrome/Playwright、OTel Collector 版本，以及 `MACHINE_PROVIDER`、`AGENT_BACKEND`、`WORKSPACE_MODE` 的实际取值。
- 每个模块附一条最小冒烟命令与期望输出（健康检查或测试名）。

**命令基线**（已确认可用）：
```powershell
cd E:\Deepseek\work\MyMuse
.\scripts\bootstrap.ps1
pnpm install
.\.venv\Scripts\python.exe -m pip install -e "services/agent_core[test]"
docker compose --env-file .env -f infra/compose.yaml up --build -d
.\scripts\dev.ps1 -Provider fake
# 健康检查：8081 Web / 8787/api/health / 8789/health / 8792/health
pnpm lint; pnpm typecheck; pnpm test; pnpm --dir apps/worker typecheck; pnpm check:ui-zh
go -C services/infra test ./...
.\.venv\Scripts\python.exe -m pytest services/agent_core/tests
```

**验收**：`docs/RUN_MATRIX.md` 存在；六行均有「实测模式 + 结果 + 证据路径」；README「快速开始」链接到它；表内版本号与 `package.json` / `go.mod` / `pyproject.toml` / `infra/compose.yaml` 一致。

**版本基线（已确认，供填表）**：Node 24（`engines >=22`）/ pnpm 11.19.0 / TypeScript ~5.9.2；Python 3.12+（实测 3.13.9）/ FastAPI ≥0.116 / pytest ≥8.4；Go 1.24.0 / pgx v5.7.6 / otel v1.38.0；PostgreSQL 16-alpine；Cloud Hypervisor v55.0；SPIRE 1.14.0；OTel Collector 0.139.0；Chrome 157.0.8103.79 / Playwright 1.62.1；OS Windows 11 10.0.22631 + WSL2 kernel 6.18.40.1。

---

### W2 — B2：六条各配一个「可复现演示/测试」索引 `docs/DEMO_INDEX.md`（P0）

**目标**：六条功能各有一个**能当场跑**的入口，并在索引里标明它证明什么、不证明什么。

| # | 演示入口 | 现有命令 | 允许声称 | 禁止声称 |
| --- | --- | --- | --- | --- |
| 1 隔离与恢复 | `benchmarks/resilience.ts` + 双 VM 冒烟 | `pnpm bench:resilience`；`docs/verification/2026-11-26/two-vm-smoke.json` | 12 项服务契约通过、双 VM 功能级恢复 | 「12 类故障 <400ms」「120 实例」 |
| 2 SPIFFE 归因 | `benchmarks/attribution.ts` + SPIRE 签发 | `pnpm bench:attribution`；`spire-issuance.json` | 8000 条记录完整、真实 SVID + mTLS 权限 | 「8000 并发」「跨工作区隔离为 0 已验收」 |
| 3 凭据出口 | `internal/api/egress_integration_test.go`、`tests/egress-approval.test.ts` | `go -C services/infra test ./...`；`pnpm test` | 一次性令牌/过期/源绑定/撤销、真实 PG 集成 | 「真实 Google 账户已联调」 |
| 4 风险审批 | `risk_eval.py --strict` | `.venv\Scripts\python.exe services/agent_core/benchmarks/risk_eval.py --strict` | 30 条独立场景 + 2400 合成回归 | 「98.1% 召回 / 4.7% 误拦截」 |
| 5 ARIA 浏览器 | `apps/worker/benchmarks/page-context.ts` | `pnpm bench:page-context`（需 `js-tiktoken@1.0.21`，见 `RISK_BROWSER_VERIFICATION_zh.md:21-32`） | 真实 Chrome 8 项回放、ARIA/稳定引用/Canvas/PDF 降级 | 「长页面任务成功率 96.2%」 |
| 6 记忆与交接 | `cache_eval.py` + `tests/task-handoff.test.ts` + 双 VM 交接 | `pnpm bench:cache`；`docs/verification/2026-11-26/two-vm-task-handoff.json` | 四字段交接、跨真 VM 续做、500 轮真实缓存配对 | 「25→5 分钟」「3000万→600万」 |

**验收**：索引中每条含「命令 / 结果文件 / 证明范围 / 不证明范围 / 环境要求」；六条命令在 README 或索引里可直接复制执行；任一命令失败必须如实记录失败原因，不得静默跳过。

---

### W3 — G2~G7：真实实验（P1，**有环境才跑，没环境也要交付脚本与 blocker 说明**）

分三类，按环境可用性处理：

**(a) 当前 Windows + 已有工具即可补齐**
- 重复外部写入口径：`benchmarks/resilience.ts` 的 `assert.equal(providerRequests,1)` 与 `resilience.json` 的 `loopbackProviderRequests=2` 需统一解释为「两个独立操作各一次、重复审批不触发再写」，并在报告中写明「回环 HTTP 假 provider，非真实邮件/日历」。
- 风险真实标注集：新建 `services/agent_core/benchmarks/risk-scenarios-v2.json`，**独立人工标注 ≥300 条**，字段含 `id / scenario / expectedDecision / expectedApproval / labeler / labeledAt / source`，附 SHA-256 与类别分布；扩展 `risk_eval.py` 输出 `samples / tp / fp / tn / fn / recall / falsePositiveRate / perCategory`，并明确误拦截率分母 = 应放行样本数、召回分母 = 应干预样本数。
- 浏览器失败样本回归：新增失败夹具（元素引用导航后失效、Canvas 无可语义控件、页面超时、DOM 重排），断言「失败可被检测且不误判为成功」；报告区分 `脚本回放成功率` 与 `模型自主成功率`。
- 缓存数字口径：把 `cache-live-500.json` 的 19,988,500→1,027,905 与简历 3000万→600万 的**差异原因**写进报告；如需对齐简历口径，必须重新跑并明确「合成任务时间线、1000 次付费请求、固定模型 deepseek-chat」，不得换算凑数。

**(b) 需要 Linux/KVM 真机（无环境则输出 `docs/verification/<date>/BLOCKERS.md`，不要假造结果）**
```sh
export MACHINE_PROVIDER=cloud-hypervisor DATA_DIR=/mnt/mymuse-bench
go -C services/infra run ./cmd/capacity -instances=1 -workers=1 -soak=5s
go -C services/infra run ./cmd/capacity -mode=restore -samples=20 -fault=graceful-stop -timeout=2m
go -C services/infra run ./cmd/capacity -mode=restore -samples=20 -fault=abrupt-vmm-exit -timeout=2m
go -C services/infra run ./cmd/capacity -instances=120 -workers=16 -soak=60s -timeout=2m
```
判据（`docs/CLOUD_HYPERVISOR_VERIFICATION_zh.md:49`）：每种故障 **20 个有效样本、全部断言通过、p95 < 400ms** 才达标；「只看到 VMM 进程启动不算恢复成功」；报告须含 host、版本、文件系统、guest 规格、逐次结果、provider、realCloudHypervisor。另按 `docs/OPERATIONS.md:27-29` 建立 12 类故障矩阵，逐类标注「已测/待测/仅 fake」。
> 现有唯一真机样本为 `restoreToGuestReadyMs=4188`（`environment.json:29`，单样本、scope 为「API 请求到 guest 就绪」），**不得**据此声称 400ms 达标。

**宿主硬件约束（写入 `BLOCKERS.md`）**：开发机 16 GiB，`docs/verification/2026-11-26/environment.json:7` 显示 WSL2 约 8 GiB；guest 为 3.2 GB 带 Chromium 的 Ubuntu（1 GiB / 2 vCPU），120 个完整 Agent VM 约需 120 GiB，本机不可行。

可选路径（择一并在报告标注口径）：
1. 首选：按小时租用 32~64 GiB 且支持嵌套 KVM 的裸金属/云主机，先执行 `test -r /dev/kvm && test -w /dev/kvm`，跑完上述四条命令后销毁实例；报告须含 host、guest 规格、逐实例结果。嵌套 KVM 有额外开销，`-mode=restore` 的 p95 时延应在裸金属上测。
2. 本机小规模：`MYMUSE_CH_MEMORY` 必须显式调小（默认 `1G` 会直接超限），单机冒烟确定 `guest-agent` 能就绪的最小内存；必要时改用极简 initramfs + guest-agent 容量镜像。真跑 16~24 个给出资源曲线，结论只能写「实测 N 个 + 线性外推」。
3. 不补测：按 W4 的 L1 定稿统一口径，并在 `BLOCKERS.md` 记录原因。

极简镜像测得的是「极简 guest 密度」，不是「完整 Agent 实例密度」；报告须写明 guest 规格与镜像 SHA-256，两种口径禁止混用。

**(c) 需要外部参与者 / 真实站点 / 真实 OAuth（同样允许只交付方案）**
- 96.2%：需固定模型 + 固定真实站点任务集 + 最终状态断言，样本量与分母须预先登记。
- 25→5 分钟：按 `docs/MEMORY_VERIFICATION_zh.md:32-51` 执行人因实验，产出 `handoff-observations.csv` 与 `handoff.json`；无参与者就标注为「待测人因指标」，**不要填数字**。
- 真实 Google OAuth / guest 身份续签：需专用 OAuth 客户端与账户同意，标注 blocker。

**验收**：所有新结果落在 `docs/verification/<新日期>/`；每个 JSON 含 `environment` / `samples` / `numerator` / `denominator` / `provider` / `command` / `limitations`；`docs/BENCHMARKS.md` 增补本轮结果表并同步「待测」状态；未跑的项目在 `BLOCKERS.md` 中写清「缺什么、谁来做、预估成本、临时口径」。

---

### W4 — B3：面试回答文档 `docs/INTERVIEW_ANSWERS_zh.md`（P0，**完全新建**）

**强制结构**：先给「六条各 60 秒讲法」（做什么 / 怎么测 / 边界 / 为什么这样设计），再给数字台账。

**数字台账表头（每个简历数字一行，一个都不能少）**：

| 原稿数字 | 测试场景 | 样本量 | 分子 / 分母 | 实测结果 | 与原件差异 | 口径与边界 | 证据路径（脚本→报告） | 状态 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |

状态只允许三值：`已验证` / `待测（目标值）` / `与原稿不符（已改用实测值）`。

**必须逐行覆盖**：12 类故障 <400ms、单节点 120 实例、重复外部写入 0 次、8000 条并发动作、归因覆盖率 100%、跨 Agent 记忆/工作区访问 0、2400 条危险动作、高风险召回 98.1%、误拦截 4.7%、13000→450 tokens、长页面成功率 96.2%、500 轮 3000万→600万、准备时间 25→5 分钟。

**话术规则（写进文档开头）**：
1. `已验证` — 直接报实测值 + 样本量 + 环境，主动说明边界（如「8000 条记录完整，50 并发，动作由测试生成」）。
2. `待测` — 讲方法、判据和为什么没跑（如「p95<400ms 需 20 样本 ×2 故障类型 + Linux/KVM，当前真机单样本 4188ms，所以简历里那个数我改成目标值」），**绝不报未测数字**。
3. `与原稿不符` — 用实测值替换，并准备「为什么原稿写错了」的解释。
4. 附「最容易被追问的 5 个问题」：fixture 自证怎么避免、p95 怎么算、误拦截率分母是什么、fake 与真机差在哪、跨 Agent 隔离到底测了哪几层。

**简历正文定稿（L1，已决策；替换原「单节点承载 120 个实例」一句）**：
> 以 Cloud Hypervisor 为每个 Agent 提供独立内核、独立状态盘与 RAM/磁盘/进程联合快照；双 VM 真机验证隔离、快照恢复与跨 VM 任务接管，控制面按 120 实例/节点设计并完成生命周期回归。

依据：`capacity.json`（fake，120/120 生命周期零失败）、`two-vm-smoke.json`（真机双 VM 四组断言）、`services/infra/cmd/capacity/main.go:71`（`instances` 默认 120）。「按…设计」「完成生命周期回归」对应 `runCapacity` 的 start→soak→probe→cleanup，不声称真机密度。W3(b) 与 W7 的 120 相关表述须与此稿一致。

**面试必答三句**：
1. 「120 台真跑过吗」→「没有。120 是控制面设计容量与回归规模，fake provider 下 120/120 零失败；真机只验到 2 台，因为开发机 16 GiB、WSL2 仅 8 GiB。真机密度需 32~64 GiB 且带 /dev/kvm 的机器，验收命令与判据已写在文档里。」
2. 「那为什么写进简历」→「作为设计目标写，不是实测成果；能当场演示的是双 VM 隔离、快照恢复和任务接管。」
3. 「给你机器怎么补」→ 按 W3(b)：单机冒烟 → 找最小 guest 内存 → 120 实例 soak → 双故障 20 样本 p95 → 报告带 host/规格/逐次结果。

**数字降级对照**（写进台账）：`12 类 <400ms`→「12 项服务契约通过；真机 p95<400ms 为目标，单样本 4188ms」；`120 实例`→见定稿；`8000 并发 100%`→「8000 条归因写入完整（50 并发、生成动作）」；`98.1%/4.7%`→「30 条人工 + 2400 条合成回归 100%/0%，真实标注集待测」；`96.2%`→「8/8 确定性回放（无模型），模型自主成功率待测」；`3000万→600万`→实测「19,988,500→1,027,905（降 94.9%）」；`25→5 分钟`→删除或标待测人因指标。口径原则：能演示的写成果、测过的写实测值、没测的写目标 + 方法，不得写成已达成。

**验收**：13 行齐全、无空格缺项、每个 `已验证` 行的证据路径可打开、README / BENCHMARKS / 面试稿三处口径一致，且 120 相关表述与 L1 定稿一致。

---

### W5 — B5：开发与运行问题记录 `docs/ISSUES_zh.md`（P0，**完全新建**）

按**四类必写**，每条含：`现象 | 复现步骤 | 根因 | 定位证据（文件/日志/报告） | 修复 | 回归测试 | 遗留风险 | 日期`。

| 类别 | 已有线索（必须核实并展开） |
| --- | --- |
| 恢复 | `docs/verification/2026-11-26/README.md:12` 的 v55 qcow2 `backing_files` 选项、GPT 根盘要求；`environment.json:29` 单样本 4188ms；快照 manifest 缺配置文件哈希需重建基线（`CLOUD_HYPERVISOR_VERIFICATION_zh.md:55`）；`two-vm-go-tests.log:5-6` guest Chromium 测试 SKIP |
| 重复写入 | `benchmarks/resilience.ts` 的 `outcome_unknown` / 重复审批路径、`resilience.json` 的 `loopbackProviderRequests=2`、`docs/OPERATIONS.md:24`「外部写不确定先核对 provider 再创建新动作」；需记录为何只有回环假 provider、真实 provider 未覆盖 |
| 页面操作失败 | 8/8 全通过意味着**没有失败样本**；需补失败夹具与回归；记录元素引用导航后失效、Canvas/PDF 无语义降级、浏览器崩溃后「不把失败读当作页面内容」(`docs/OPERATIONS.md:23`) |
| 风险误拦截 | 2400 合成标签同源导致 FPR=0% 是假象；记录独立标注集建设、误拦截率分母定义、不可逆操作「强化审批流程尚未实现」(`RISK_BROWSER_VERIFICATION_zh.md:5`)、污染命中后撤销自主外网的边界 |

另加一节「环境/工具坑」：WSL2 需手动加载 `kvm_intel` 且重启后需复查（`docs/TWO_VM_VERIFICATION_zh.md:43`）、WSL2 内存 8 GiB 与 120 实例容量冲突、Unix socket 路径长度、D 盘 reports 不在仓库内（`docs/BENCHMARKS.md:43` 引用的 `ch-bench/benchmarks` 仓库内不存在）、结果 JSON 主机名被改写、PGlite 与 PostgreSQL 口径不一致。

**验收**：四类各 ≥2 条真实记录、每条有证据路径、README「已知边界」链接到本文。

---

### W6 — B4：补 README（P0）

1. **架构图**：在 README 新增 `## 架构` 一节，用 `mermaid` 流程图（纯文本、可渲染），至少画出：`Web/Mobile → BFF(apps/server) → {对话/任务/记忆/风险/凭据 模块}`、`BFF → PostgreSQL / SSE`、`Go Infra(Cloud Hypervisor / SPIFFE / Credential / Egress)`、`Python Agent Core(policy / context / memory)`、`Playwright Worker`、`OTel Collector`，并标出四层策略与污染标签的拦截点。
2. **页面截图**：新增 `## 界面` 一节，引用仓库内已有截图（相对路径），至少 4 张：主界面 `docs/verification/2026-10-30/01-中文主界面.png`、浏览器 `04-浏览器.png`、记忆 `07-记忆.png`、安全/凭据 `08-安全.png` / `09-凭据.png`、隔离终端 `10-隔离终端.png`。注明「截图来自 2026-10-30 手动功能验证，模式为 fake/docker」，**不得**把 fake 截图说成真机。
3. **运行方式**：保留现有快速开始，补 `docs/RUN_MATRIX.md` 与 `docs/SETUP.md` 链接。
4. **已知边界**：把 `README.md:77` 改写为与 `docs/BENCHMARKS.md` / 面试稿一致的口径（明确 4188ms 单样本、120/400ms 待验收、8/8 是脚本回放无模型、2400 是合成），并链接 `docs/ISSUES_zh.md`。
5. **来源合规**：README 第 5 行与 `NOTICE` 原样保留，新增「衍生自 CopilotKit/openmuse @ a4944f4c…，MIT」的显式链接。

**验收**：README 含 mermaid 块、≥4 个 `![...](docs/verification/...)` 引用、架构图与 `docs/ARCHITECTURE.md` 文字描述一致、所有相对链接可达、`NOTICE` 未被改动。

---

### W7 — 数字口径一致性修正（P0）

统一以下易错口径，写入 `docs/BENCHMARKS.md` 与面试稿：

- 「12 类故障 <400ms」→ 现有 `resilience.json` 是 **12 项本地服务契约**（夹具耗时 0.92~295ms），不是真机 12 类故障注入；判据见 `CLOUD_HYPERVISOR_VERIFICATION_zh.md:49`。
- 「8000 条并发动作」→ 实为 `requested=8000, concurrency=50`，动作为生成 fixture；数据库口径需澄清（PG vs PGlite）。
- 「跨 Agent 记忆和工作区访问均为 0」→ 仅验证会话与记忆四项否定断言，文件库/网络/浏览器未端到端验收（`BENCHMARKS.md:8`）。
- 「98.1% / 4.7%」→ 现有 30+2400 夹具是 100%/0%，因标签同源；真实标注集待测。
- 「13000→450」→ 实测 12433.5→372（450 为字符估算**预算**，不是实测 token）。
- 「96.2%」→ 现有 8/8=100% 为确定性脚本回放，无模型、无真实站点。
- 「3000万→600万」→ 实测 19988500→1027905（下降 94.9%），且分层组 cache miss 上升。
- 「25→5 分钟」→ 零观测，待测人因指标。

**验收**：全文检索这些数字，确认 README / BENCHMARKS / 面试稿 / 各 `*_VERIFICATION_zh.md` 无互相矛盾的表述。

---

### W8 — 全量回归与交付回执（P0）

```powershell
pnpm lint; pnpm typecheck; pnpm test; pnpm --dir apps/worker typecheck; pnpm check:ui-zh
go -C services/infra test ./...
.\.venv\Scripts\python.exe -m pytest services/agent_core/tests
.\.venv\Scripts\python.exe services/agent_core/benchmarks/risk_eval.py --strict
pnpm bench:attribution; pnpm bench:resilience
```

- 所有新增/修改文档的相对链接可达（写一个脚本或人工逐个核对）。
- `git status` 确认无 `.env`、密钥、快照镜像、大体积报告被加入暂存。
- 在 §7 回执里逐项勾选并附证据路径；未完成的写「阻塞原因 + 需要什么」。

---

## 5. Definition of Done（机器可检查）

- [ ] `docs/RUN_MATRIX.md`、`docs/DEMO_INDEX.md`、`docs/INTERVIEW_ANSWERS_zh.md`、`docs/ISSUES_zh.md` 四个文件存在且非空
- [ ] 面试稿数字台账 13 行无缺项，每行「状态」为三值之一
- [ ] README 含 mermaid 架构图与 ≥4 个截图引用，`NOTICE` 与来源说明未变
- [ ] `docs/BENCHMARKS.md` 已同步本轮结果/待测状态，与 README、面试稿口径一致
- [ ] 新增验证结果全部落在 `docs/verification/<新日期>/`，历史报告未被改写；改写痕迹已被还原或显式标注
- [ ] 所有声称「实测」的数字可追到脚本 + 命令 + 结果文件 + 样本量/分子分母 + 环境
- [ ] 所有「待测」项在 `BLOCKERS.md` 或面试稿里有明确原因，无凭空数字
- [ ] 六条功能各有一个可当场执行的演示入口，且「不证明范围」已写明
- [ ] W8 全量检查通过（若某项失败，如实记录，不得静默跳过）

---

## 6. 执行顺序建议

`W1 → W2 → W4 → W5 → W6 → W7`（纯文档与证据整理，当前环境即可完成，优先交付）
→ `W3(a)`（可补齐的实测）
→ `W3(b)(c)`（依赖 Linux/KVM、真实站点、参与者，按环境可用性推进并产出 BLOCKERS）
→ `W8`（回归 + 回执）

> 若时间有限，优先完成 W4 + W5 + W6 + W7（不依赖外部实验环境）。

---

## 7. 交付回执（本轮）

| 工作项 | 状态 | 新增/修改文件 | 关键证据 | 遗留问题 |
| --- | --- | --- | --- | --- |
| W1 RUN_MATRIX | ☑ 完成 | [六模块运行矩阵](RUN_MATRIX.md) | [六模块运行矩阵](RUN_MATRIX.md) | 完整生产链路仍有外部依赖 |
| W2 DEMO_INDEX | ☑ 完成 | [可复现演示索引](DEMO_INDEX.md) | [可复现演示索引](DEMO_INDEX.md) | 各模式和现场条件已列出 |
| W3 真实实验 | ☐ 部分完成 | [真机容量](verification/2026-11-26-completion/kvm-capacity-four.json)、[正常停止](verification/2026-11-26-completion/kvm-graceful-stop.json)、[异常退出](verification/2026-11-26-completion/kvm-abrupt-vmm-exit.json)、[PG](verification/2026-11-26-completion/attribution.json)、[故障契约](verification/2026-11-26-completion/resilience.json)、[风险](verification/2026-11-26-completion/risk-eval.json)、[浏览器](verification/2026-11-26-completion/page-context.json) | [真机容量](verification/2026-11-26-completion/kvm-capacity-four.json)、[正常停止](verification/2026-11-26-completion/kvm-graceful-stop.json)、[异常退出](verification/2026-11-26-completion/kvm-abrupt-vmm-exit.json)、[PG](verification/2026-11-26-completion/attribution.json)、[故障契约](verification/2026-11-26-completion/resilience.json)、[风险](verification/2026-11-26-completion/risk-eval.json)、[浏览器](verification/2026-11-26-completion/page-context.json) | 400 ms 未达。120 台完整 VM、独立风险数据、真实站点、真实 OAuth 和人工计时见 [阻塞说明](verification/2026-11-26-completion/BLOCKERS.md) |
| W4 INTERVIEW_ANSWERS | ☑ 完成 | [六条讲法和 13 行台账](INTERVIEW_ANSWERS_zh.md) | [六条讲法和 13 行台账](INTERVIEW_ANSWERS_zh.md) | 按实测数字和目标状态区分 |
| W5 ISSUES | ☑ 完成 | [问题记录](ISSUES_zh.md)、[故障矩阵](verification/2026-11-26-completion/FAULT_MATRIX.md) | [问题记录](ISSUES_zh.md)、[故障矩阵](verification/2026-11-26-completion/FAULT_MATRIX.md) | 剩余实测条件已附 |
| W6 README | ☑ 完成 | [项目 README](../README.md) | [项目 README](../README.md) | 来源说明及 NOTICE 保留；截图对应历史 sample/Docker 验证 |
| W7 口径修正 | ☑ 完成 | [基准](BENCHMARKS.md)、[归因来源核对](verification/2026-11-26-completion/PROVENANCE.md) | [基准](BENCHMARKS.md)、[归因来源核对](verification/2026-11-26-completion/PROVENANCE.md) | PostgreSQL 与早期 PGlite 两次实验有独立记录 |
| W8 回归与回执 | ☑ 完成 | [回归状态](verification/2026-11-26-completion/regression.json)、[Go 日志](verification/2026-11-26-completion/go-ext4.log)、[界面检查](verification/2026-11-26-completion/ui-zh.log) | [回归状态](verification/2026-11-26-completion/regression.json)、[Go 日志](verification/2026-11-26-completion/go-ext4.log)、[界面检查](verification/2026-11-26-completion/ui-zh.log) | TypeScript 345 通过、4 跳过，受环境限制的场景保留各自验证报告 |
