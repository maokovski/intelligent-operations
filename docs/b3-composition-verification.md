# B3.2 业务组合专项验证记录

- **验证基线**：`main` `31cff34`（PR #75），分支 `test/b3-composition-verification`
- **阶段入口**：[#65](https://github.com/maokovski/intelligent-operations/issues/65)，需求边界见 [R8 §10.7](./requirements-daemon-monitoring-and-tiered-remediation.md#107-运行时业务组合的能力与验收边界)
- **交付物**：
  - [tests/b3-composition-oracle.test.ts](../tests/b3-composition-oracle.test.ts)
  - [tests/b3-composition-properties.test.ts](../tests/b3-composition-properties.test.ts)
  - [tests/b3-composition-cli.test.ts](../tests/b3-composition-cli.test.ts)
  - [config/b3-verification.example.json](../config/b3-verification.example.json)

## 1. 独立 Oracle 与三态组合验证

- **方法**：从 Kleene 强三值逻辑独立推导 `independentThreeValuedOracle`（不调用生产 `combineVerdicts`），枚举 4 判据全部 $3^4 = 81$ 种组合，覆盖 `all` 与 `any` 两个模式共 **162** 种情况。
- **结果**：`combineVerdicts` 与 `diagnoseBusiness` 162/162 全部一致；短路跳过项输出 `verdict: "not-evaluated"` 且无 `evidenceId`，已执行但无法判定的项输出 `verdict: "indeterminate"` 且保留 `evidenceId`。

## 2. 生成测试与边界校验

- **生成测试参数**：固定 PRNG 种子 `20261204`（80 轮随机生成，1–8 项判据、随机 `all`/`any` 与随机声明排列），失败样本输出包含 `seed`、`trial`、`mode`、`checks`。
- **验证性质**：
  - 声明排列不变性与检查 ID 确定性排序；
  - 范围隔离（未被引用的外部目标与未用本地目标零探测）；
  - 重复运行与并发运行事实隔离；
  - 跨目标/错配类型事实绑定拒绝（`no-progress`）、未登记能力拒绝（`no-capability`）；
  - 预算终止（`maxSteps` -> `step-limit`）、超时（`timeout`）、取消（`cancelled`）及无证据不得宣告 `healthy`；
  - 配置边界矩阵：1–8 项合法、0 项与 9 项超限拒绝、重复业务名与检查 ID 拒绝、未知/错配 `test` 拒绝、非回环 IP（含 `localhost`、域名、`::ffff:127.0.0.1`、`0.0.0.0`）拒绝。

## 3. 真实 CLI、隔离探针与脱敏/无写入边界

| 验证类别 | 覆盖项 | 证据来源 |
|---|---|---|
| 真实调用 | `validate --config config/b3-verification.example.json` | 真实 CLI，exit 0，无探测副作用 |
| 真实调用 | 多业务、一采多判（单次 HTTP Read 支撑 `http-response` + `http-health`）、`any`/`all` 短路后零额外 I/O | 真实 CLI + 隔离回环 HTTP/TCP 服务计数 |
| 真实调用 | 异常（exit 1）、超限响应体 `indeterminate`（exit 2）与 `http-response` 证据隔离、代理环境变量拦截（`proxy-enabled`） | 真实 CLI + 隔离回环服务 |
| 真实调用 | `SIGTERM` 取消（exit 2，后续目标零连接）、URL 查询参数与响应体脱敏、`IOA_STATE_DIR` 无状态写入、配置 `recovery` 时无 Write 执行 | 真实 CLI 子进程 + 临时目录与文件标记 |
| 真实调用 | `launchd` 只读观测（`com.apple.Finder` 与不存在的 `com.example.ioa-nonexistent-b3-test`） | 真实 CLI + macOS `launchctl print`（未变更任何共享服务） |
| 受控样本 | 162 种三态全组合、80 轮生成属性测试、预算/超时/错误事实注入 | `launchd` `commandRunner` 与 `runDiagnosis` 受控桩 |
| 范围外/不可验证 | Write 闭环、LLM Logic、跨主机取证（§10.6）、通用工作流、#67–#70；不在宿主机共享服务上制造真实 `launchd` 未加载或瞬态等待故障 | 按本机规则与 B3 边界保持在范围外 |

## 4. 仓库正式检查

```text
npm run check
```

- 包含 `tsc --noEmit` 与 `node --test tests/*.test.ts`；实际运行结果见 PR 描述与最终回复。
