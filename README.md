# Intelligent Operations

事件驱动、离线优先的个人计算环境智能运维服务。

Event-driven, offline-first operations for personal computing environments.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

**当前阶段 · Phase 1 进行中，基础监控与确定性恢复闭环已实现。**

IOA 定期探测本机服务，用预授权的确定性策略处理已知故障，再重新探测确认恢复结果。无法恢复或结果未知时，可将告警保存在本地出箱，并留下事故记录。后续将验证按需调用本地小模型能否降低复杂故障的诊断与流程组合成本。

## 快速开始

需要 Node.js 24 或更新版本。服务直接运行 TypeScript，无需构建或安装第三方运行时依赖。

在仓库根目录启动测试 HTTP 服务：

```sh
node tests/fixtures/service.mjs 18080
```

另开一个终端，在仓库根目录运行。示例目标是 `demo-http`，探测 `http://127.0.0.1:18080/health`，默认 `recovery.allowed: false`。

```sh
# 使用临时目录保存配置和演示状态
ioa_demo_dir="$(mktemp -d)"
ioa_config="$ioa_demo_dir/targets.json"
export IOA_STATE_DIR="$ioa_demo_dir/state"
cp config/targets.example.json "$ioa_config"

# 查看配置、执行一次只读探测
node src/cli.ts list --config "$ioa_config"
node src/cli.ts probe --config "$ioa_config" --target demo-http

# 运行一轮处置并记录结果，然后查看状态与近期记录
node src/cli.ts handle --config "$ioa_config" --target demo-http
node src/cli.ts status --config "$ioa_config"
node src/cli.ts incidents --target demo-http --limit 10

# 周期性巡检已配置的目标，按 Ctrl+C 退出
node src/cli.ts watch --config "$ioa_config"
```

`watch` 和 `status` 支持 `--target` 筛选单个目标。`probe` 在健康时退出 0，`handle` 在 `escalated` 或 `unknown` 时退出 1。恢复还需满足故障确认、冷却和重试预算等条件，且目标必须显式设置 `recovery.allowed: true` 并配置已获授权的命令。

状态目录默认是 `~/.intelligent-operations`，可用 `IOA_STATE_DIR` 指定。事故记录按天追加到 `incidents/<date>.jsonl`，待处理告警保存在 `alerts/pending.jsonl`。

### macOS 常驻部署

1. 将 [LaunchAgent 示例](./deploy/com.intelligent-operations.watch.plist.example)复制到 `~/Library/LaunchAgents/com.intelligent-operations.watch.plist`。
2. 填入 Node 可执行文件、CLI、工作目录、持久配置、`IOA_STATE_DIR` 和日志文件的本机绝对路径。创建日志父目录，使其与模板中的两个日志路径一致。
3. 校验配置文件并在当前登录用户的 GUI 域加载：

```sh
ioa_plist="$HOME/Library/LaunchAgents/com.intelligent-operations.watch.plist"
plutil -lint "$ioa_plist" && launchctl bootstrap "gui/$(id -u)" "$ioa_plist"
```

### 开发检查

```sh
npm ci
npm run check
```

开发依赖为 TypeScript 和 Node.js 类型定义。`check` 运行类型检查和 Node.js 内置测试。

## 架构概览

```mermaid
flowchart LR
    W["Watchdog / HTTP 探针"] --> G["故障确认与护栏<br/>去抖 · 冷却 · 预算 · 文件锁"]
    G --> S["Supervisor / 策略路由"]
    S --> D["确定性恢复"]
    S -.-> L["本地恢复 Agent<br/>Phase 2"]
    S --> F["记录处置结果"]
    D --> E["ActionExecutor<br/>检查授权与参数 · 子进程执行"]
    L -.-> E
    E --> V["独立健康验证<br/>重新探测"]
    V --> F
    F --> R["事故记录 · JSONL"]
    F --> A["离线告警出箱<br/>按策略记录 escalated / unknown"]
```

- **确定性恢复优先。** 健康巡检、预授权恢复与本地记录独立于业务 Agent 和在线模型运行。
- **按独立探针判定恢复。** 执行结果用于记录，服务恢复由重新探测确认。结果未知时，`unknown_guard` 会阻止继续尝试，直到探针再次确认健康。
- **权限在模型之外。** 动作由执行层校验，模型仅作为 Phase 2 的按需诊断与规划候选。

## 当前进度与路线图

| 状态 | 范围 |
|---|---|
| `main` 已实现 | HTTP 探针、并发护栏、策略路由、预授权重启、独立验证、事故 JSONL、离线告警出箱，以及多目标 `watch` 和 macOS 部署模板 |
| [PR #15](https://github.com/maokovski/intelligent-operations/pull/15) 待合入 | 多态探针（HTTP、TCP、launchd、网卡、DNS、命令）、`dependsOn` 依赖抑制、只读 `validate` |
| Phase 2 规划 | 在受限工具和明确授权下，验证本地小模型的诊断与恢复规划 |
| [PR #17](https://github.com/maokovski/intelligent-operations/pull/17) 需求提案 | 后置的终端排障 TUI，拟复用状态、事故、告警查询和人工接管接口 |

## 目录

```text
.
├── README.md
├── AGENTS.md                                    # 编码 Agent 工作约定
├── Intelligent_Operations_Architecture_V0.1.md  # 架构与验证基线
├── config/                                      # 示例配置（真实配置不进仓库）
├── deploy/                                      # macOS launchd 示例模板
├── docs/                                        # 需求规格与后续拆分文档
├── src/
│   ├── cli.ts                                   # CLI 入口
│   ├── config.ts                                # 配置加载与校验
│   ├── types.ts                                 # 核心契约类型
│   ├── monitor/                                 # 探针、watch 周期循环
│   ├── supervisor/                              # 事件分类、路由、状态与锁、主循环
│   ├── recovery/                                # 确定性恢复
│   ├── executor/                                # 权限校验与受控执行器
│   ├── incidents/                               # JSONL 事故流水账
│   └── verification/                            # 独立核验与离线告警出箱
└── tests/                                       # 单元测试与集成测试
```

## 文档

- [架构与验证基线 V0.1](./Intelligent_Operations_Architecture_V0.1.md) — 定位、边界、状态机、验证路径与验收底线
- [AGENTS.md](./AGENTS.md) — 给编码 Agent 的约束与协作约定
- [需求规格：守护进程持续监控与分级处置](./docs/requirements-daemon-monitoring-and-tiered-remediation.md) — 多态探针、网络分层监控与四级处置需求草案

## 本地模型预研

此前在 Apple Silicon 上单独试跑了 Ollama、Qwen3.5 4B（Q4_K_M，32K 上下文）和 Pi 的工具调用。试跑中模型加载后约占 4.3 GB 统一内存，一次读日志任务的 Agent 往返约为冷启动 15 s、模型常驻时 10 s。这是历史环境的观察值。

复现需要在仓库外准备 Ollama、本地模型和 Pi 的源码运行环境。下列命令用于验证推理与工具调用，IOA 守护进程尚未接入这条路径。

```sh
# 1. 推理服务与模型
ollama list
ollama run qwen35-4b "只回答：OK"

# 2. Pi 侧识别与无头调用（Pi 以源码方式运行，无需构建）
cd /path/to/pi
./pi-test.sh --list-models qwen
./pi-test.sh --print --model ollama/qwen35-4b --thinking low \
  "读取 svc.log 的最后 3 行，判断服务是否报错。只回答：是 或 否。"

# 3. 证明不依赖云端凭据
./pi-test.sh --no-env --print --model ollama/qwen35-4b "只回答：OK"
```

模型配置示例（Pi 的 `~/.pi/agent/models.json`，Ollama 的 OpenAI 兼容端点）：

```json
{
  "providers": {
    "ollama": {
      "baseUrl": "http://127.0.0.1:11434/v1",
      "api": "openai-completions",
      "apiKey": "ollama",
      "models": [{ "id": "qwen35-4b", "contextWindow": 32768, "reasoning": true }]
    }
  }
}
```

## 边界与安全

- 首期只覆盖本机可安全隔离的故障；共享服务器、实验室资源需单独授权并限定范围。
- 日志、文件与外部响应一律视为不可信数据，不得改变权限策略或触发越权执行。
- 重启可能中断在途任务，配置回退也可能无法恢复业务状态；不可逆或高影响操作默认阻止或交由人工。
- 模型权重、真实日志、事故记录、密钥与运行状态保存在仓库外。

## 许可

© 2026 Yiping Mao。[MIT](./LICENSE)

第三方依赖与模型权重分别遵循其上游许可证；本仓库不包含模型权重。
