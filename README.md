# Intelligent Operations

> 事件驱动、离线优先的个人计算环境智能运维服务。
> Event-driven, offline-first operations for personal computing environments.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

**状态：设计基线 V0.1 · Phase 1 · 守护进程监控与确定性恢复闭环（无模型）**

---

## 这是什么

以低常驻资源开销监控个人计算环境。网络、服务或关键进程异常时，优先使用成熟系统机制和确定性恢复策略；当故障难以穷举或处理流程需要动态组合时，在明确授权、工具与资源边界内按需引入本地小模型。恢复结果由**独立健康检查**确认，不能恢复则记录并升级告警。

要验证的问题只有一个：**AI 能否降低传统自动化难以覆盖的诊断与流程组合成本**，而不是用模型替代所有守护、巡检和恢复程序。

**不是**：企业 AIOps 平台、无边界 shell 自主执行、跨平台完整产品，也不是 PSA 的子模块。

## 设计原则

| 原则 | 含义 |
|---|---|
| 确定性优先 | 已知故障走成熟机制或脚本；已有可靠恢复路径时不增加模型调用 |
| 模型按需 | 推理服务可常驻，模型按事件加载、任务结束释放 |
| 独立验证 | 恢复是否成功由独立探针判定，模型自述只作记录 |
| 权限在模型之外 | 输入、目标、参数、前置状态由执行层校验，凭据不进上下文 |
| 离线可退化 | Ollama 或在线通道不可用时，退回确定性路径并保留证据 |
| 边界诚实 | 整机断电、系统死锁、硬件故障不承诺本机自恢复 |

## 架构概览

```mermaid
flowchart LR
    T["Telemetry / Watchdog"] --> C["Event Classifier<br/>确认 · 去抖 · 去重"]
    C --> S["Event Supervisor<br/>优先级 · 路由 · 生命周期"]
    S --> D["确定性恢复<br/>成熟机制或脚本"]
    S --> L["Local Recovery Agent<br/>受限诊断与规划"]
    S --> X["告警 / 在线诊断 / 人工"]
    D --> E["Action Executor<br/>权限 · 前置条件 · 真实反馈"]
    L <--> E
    E --> V["独立健康验证"]
    V --> R["事故记录与审计"]
    V --> S
    L --> O["Ollama + 本地小模型"]
```

业务服务与可靠性服务运行时独立：智能运维的基本探测、确定性恢复、记录及启动路径不依赖 PSA 或其主 Agent。

## 当前状态（2026-11-30）

| 项 | 状态 |
|---|---|
| 架构与验证基线 | V0.1 完成，见下方文档 |
| 本地推理 | Ollama 0.40.19，launchd 常驻，仅回环监听 |
| 本地模型 | Qwen3.5 4B / Q4_K_M，3.3 GB 权重，32K 上下文 |
| 恢复循环候选 | Pi 源码运行，已跑通工具调用闭环 |
| 单目标闭环 | 已实现：HTTP 探针、白名单重启、独立验证、JSONL 记录、CLI |
| 事件分类、去抖、路由、并发控制 | 已实现：去抖确认、冷却、滑窗重试预算、文件排他锁、策略路由、离线告警出箱 |
| 多目标守护与巡检 CLI | 已实现：`watch` 周期循环、`status` / `incidents` 查询、`launchd` 模板 |
| 本地模型接入恢复循环 | 未开始（Phase 2 待实现） |

实测记录：4B 模型加载后约占 4.3 GB 统一内存；一次「读日志并判断是否报错」的完整 Agent 往返，冷启动约 15 s，模型常驻后约 10 s。

## 开发与运行

需要 Node.js 24 或更新版本（直接运行 TypeScript，无需构建）。

```sh
npm install         # 仅 typescript 与 @types/node
npm run check       # tsc --noEmit + node --test

cp config/targets.example.json config/targets.json   # 本地配置不进仓库
node src/cli.ts list      -c config/targets.json
node src/cli.ts probe     -c config/targets.json -t <name>   # 只读，健康退出 0
node src/cli.ts handle    -c config/targets.json -t <name>   # 闭环；escalated/unknown 退出 1
node src/cli.ts watch     -c config/targets.json [-t <name>] # 多目标周期巡检，SIGINT/SIGTERM 退出
node src/cli.ts status    -c config/targets.json [-t <name>] # 查看持久化状态与待发告警
node src/cli.ts incidents [-t <name>] [-n 20]                # 查看近期事故记录
```

恢复命令只在目标的 `recovery.allowed` 为 `true` 时执行；未授权时记录 `escalated` 并退出 1。事故记录默认写入 `~/.intelligent-operations/incidents/<date>.jsonl`，可用 `IOA_STATE_DIR` 覆盖。

## 目录

```text
.
├── README.md
├── AGENTS.md                                    # 编码 Agent 工作约定
├── Intelligent_Operations_Architecture_V0.1.md  # 架构与验证基线
├── config/                                      # 示例配置（真实配置不进仓库）
├── deploy/                                      # launchd 示例模板
├── docs/                                        # 需求规格与后续拆分文档
├── src/
│   ├── cli.ts                                   # CLI 入口
│   ├── config.ts                                # 配置加载与校验
│   ├── types.ts                                 # 核心契约类型
│   ├── monitor/                                 # 探针、watch 周期循环
│   ├── supervisor/                              # 事件分类、路由、状态与锁、主循环
│   ├── recovery/                                # 确定性恢复（Phase 2 本地模型待接入）
│   ├── executor/                                # 权限校验与受控执行器
│   ├── incidents/                               # JSONL 事故流水账
│   └── verification/                            # 独立核验与离线告警出箱
└── tests/                                       # 单元与 CLI 集成测试
```

## 文档

- [架构与验证基线 V0.1](./Intelligent_Operations_Architecture_V0.1.md) — 定位、边界、状态机、验证路径与验收底线
- [AGENTS.md](./AGENTS.md) — 给编码 Agent 的约束与协作约定
- [需求规格：守护进程持续监控与分级处置](./docs/requirements-daemon-monitoring-and-tiered-remediation.md) — 多态探针、网络分层监控与四级处置需求草案

## 本地模型验证（当前可复现）

前提：macOS（Apple Silicon）、Ollama 已安装并运行、仓库外已有本地模型。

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

[MIT](./LICENSE) © 2026 Yiping Mao。

第三方依赖与模型权重分别遵循其上游许可证；本仓库不包含模型权重。
