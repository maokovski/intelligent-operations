# B3.2 业务组合专项验证记录

- **验证基线**：`main` `31cff34`（PR #75），分支 `test/b3-composition-verification`
- **阶段入口**：[#65](https://github.com/maokovski/intelligent-operations/issues/65)，需求边界见 [R8 §10.7](./requirements-daemon-monitoring-and-tiered-remediation.md#107-运行时业务组合的能力与验收边界)
- **交付物**：
  - [tests/b3-composition-oracle.test.ts](../tests/b3-composition-oracle.test.ts)
  - [tests/b3-composition-properties.test.ts](../tests/b3-composition-properties.test.ts)
  - [tests/b3-composition-cli.test.ts](../tests/b3-composition-cli.test.ts)
  - [config/b3-verification.example.json](../config/b3-verification.example.json)

本记录覆盖 B3 的只读路径。后续 C2 对单目标授权 Write、独立复查和跨轮重试保护的专项验证见 [C2 测试](../tests/c2-runtime-write-cli.test.ts)与[验收记录](https://github.com/maokovski/intelligent-operations/pull/81)。

## 1. 独立 Oracle 与三态组合验证

- **方法**：从 Kleene 强三值逻辑独立推导 `independentThreeValuedOracle`（不调用生产 `combineVerdicts`），枚举 4 判据全部 $3^4 = 81$ 种组合，覆盖 `all` 与 `any` 两个模式共 **162** 种情况。
- **结果**：`combineVerdicts` 与 `diagnoseBusiness` 162/162 全部一致；短路跳过项输出 `verdict: "not-evaluated"` 且无 `evidenceId`，已执行但无法判定的项输出 `verdict: "indeterminate"` 且保留 `evidenceId`。

## 2. 混合交错业务、生成测试与边界校验

- **混合交错业务执行路径**：以真实回环 HTTP + 真实回环 TCP + 受控 `launchd` 组成 5 项交错 ID 业务（`01-http-resp` → `02-launchd-loaded` → `03-tcp-port` → `04-http-health` → `05-launchd-running`），测试原序与逆序声明、`all`/`any` 模式及多种底层状态：
  - 验证已有证据优先消费（`04-http-health` 在 `01-http-resp` 后复用 `read:svc-http` 立即执行，`05-launchd-running` 在 `02-launchd-loaded` 后复用 `read:svc-launchd` 立即执行）、每目标最多一次 Read、配对判据共享 `evidenceId`，以及 `all`/`any` 短路后的零额外 I/O。
- **生成属性测试**：固定 PRNG 种子 `20261204`（80 轮随机生成，1–8 项判据、随机 `all`/`any` 与随机声明排列），失败样本输出包含 `seed`、`trial`、`mode`、`checks`：
  - 声明排列不变性，并与独立计算的预期排序检查 ID 列表逐一核对；
  - 范围隔离：同时监控未引用的真实本地回环 HTTP 监听端（`unusedHttpHits === 0`）与未引用 `launchd` 目标；
  - 重复与并发运行隔离：同一配置并发执行相反底层状态与交错延迟，核对各自结论与独立 `evidenceId` 不串扰；
  - 事实与能力绑定：注入跨目标绑定、同目标错配 `evidenceKind`（TCP Read 喂给 `launchd` Test）、Read 返回错误 `fact.kind`、未登记能力（`no-capability`）及重复执行步骤（`no-progress`）；
  - 中断与部分证据保留：验证 `maxSteps: 2` 耗尽与首项完成后发生 `timeout` 时，已完成判据及其 `evidenceId` 保留、未执行判据为 `not-evaluated`、后续目标零 I/O，以及无证据不得宣告 `healthy`；
  - 配置边界矩阵：1–8 项合法、0 项与 9 项超限拒绝、重复业务名与检查 ID 拒绝、未知/错配 `test` 拒绝、非回环 IP（含 `localhost`、域名、`::ffff:127.0.0.1`、`0.0.0.0`）拒绝。

## 3. 真实 CLI、隔离探针与脱敏/无写入边界

| 验证类别 | 覆盖项 | 证据来源 |
|---|---|---|
| 真实调用 | `validate` 校验示例配置及指向实时本地 HTTP/TCP 服务的临时配置，实测 HTTP/TCP 命中数均为 0 | 真实 CLI + 隔离回环监听计数 |
| 真实调用 | 多业务、一采多判（单次 HTTP Read 支撑 `http-response` + `http-health`）、`any`/`all` 短路后零额外 I/O（`all` 短路使用确定性 503 端点，避免端口竞争） | 真实 CLI + 隔离回环 HTTP/TCP 服务计数 |
| 真实调用 | 异常（exit 1）、超限响应体 `indeterminate`（exit 2）与 `http-response` 证据隔离、代理环境变量拦截（`proxy-enabled`） | 真实 CLI + 隔离回环服务 |
| 真实调用 | 首项完成后 `SIGTERM` 取消（exit 2，保留 `01-fast` 结论与 `evidenceId`，`02-slow` 记 `interrupted`，`03-never` 零请求，带 5s 退出超时与清理）、URL 查询参数与响应体脱敏、`IOA_STATE_DIR` 无状态写入、配置 `recovery` 时无 Write 执行 | 真实 CLI 子进程 + 临时目录与文件标记 |
| 真实调用 | `launchd` 只读观测（`darwin` 下对不存在标签 `com.example.ioa-nonexistent-b3-test` 必跑；`com.apple.Finder` 仅在活动 GUI 会话已加载时执行） | 真实 CLI + macOS `launchctl print`（未变更任何共享服务） |
| 受控样本 | 162 种三态全组合、80 轮生成属性测试、混合交错业务中的 `launchd` 状态切换、预算/超时/错类型事实注入 | `launchd` `commandRunner` 与 `runDiagnosis` 受控桩 |
| 范围外/不可验证 | Write 闭环、LLM Logic、跨主机取证（§10.6）、通用工作流、#67–#70；不在宿主机共享服务上制造真实 `launchd` 未加载或瞬态等待故障 | 按本机规则与 B3 边界保持在范围外 |

## 4. 仓库正式检查

```text
npm run check
```

- 包含 `tsc --noEmit` 与 `node --test tests/*.test.ts`；实际运行结果见 PR 描述与评审回复。
