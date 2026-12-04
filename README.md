<p align="center">
  <img src="docs/assets/hero.jpg" alt="Intelligent Operations — Offline-first operations for personal computing" width="100%">
</p>

# Intelligent Operations

**面向个人计算环境的事件驱动、离线优先运维服务。**

*Event-driven, offline-first operations for personal computing.*

个人工作站上的服务可能仍在运行，却已经无法正常响应。Intelligent Operations（IOA）以轻量、零运行时依赖的本地守护进程持续探测服务健康；确认异常后，在明确的授权与护栏内优先执行确定性恢复，并由独立探针复查恢复结果。无法自动处理的故障会在本地保留事故台账与离线告警出箱，供后续排查或人工介入。

---

## 核心能力与边界

- **多维健康观测**：支持 `http`（含可选 `jsonEquals` 业务字段断言）、`tcp`、`launchd`、`interface`、`dns`、受限 `command` 及 `composite`（`all` / `any`）组合探针；支持 `dependsOn` 依赖抑制，明确区分健康、异常与证据不足（`indeterminate`）。
- **受控恢复与独立复查**：连续失败达到阈值后进入处置流程，由 Supervisor 统一执行冷却期、重试预算、单目标互斥锁、维护挂牌（`pause` / `resume`）及动作结果未知时的跨轮写保护。预授权动作通过 `shell: false` 与固定参数数组执行；目标事故结案与业务恢复均依据动作后新采集的独立探针证据，不以进程退出码替代健康结论。
- **只读诊断与单次业务处置**：基于静态登记的 `Read / Test / Write` 工具目录，支持单目标与声明式业务诊断（`diagnose`）及受监督的单次业务恢复（`handle --business`）。人类与 Agent 共用同一 CLI、能力范围与授权边界。
- **离线台账与轻量常驻**：基于 Node.js ≥ 24，运行时零第三方依赖。巡检、确定性恢复、JSONL 事故记录与离线告警出箱（`alerts/outbox.json`）均可完全在本机运行，当前首发支持 macOS `launchd` 常驻部署。
- **本地模型的角色（后续研究）**：常规巡检与已知故障恢复由确定性程序完成。后续研究方向是让本地小模型按需作为 Logic 层的受限推理器参与复杂故障诊断与候选规划；权限校验、执行护栏与独立复查始终留在模型之外。

## 工作流程

```mermaid
flowchart TB
    P["健康观测（Read + Test）<br/>周期巡检 / 单次诊断"] --> G["异常确认与护栏<br/>去抖 · 依赖抑制 · 维护挂牌 · 互斥锁"]
    G --> S["策略路由（Supervisor）"]
    S -->|"预授权确定性恢复"| E["受控执行（Write, shell: false）"]
    E --> V["独立健康复查<br/>日常探针 / verification.probe"]
    S -->|"观察或直接升级"| R["处置结论与状态落盘"]
    V --> R
    R --> J["事故台账（JSONL）"]
    R -->|"符合升级策略"| A["离线告警出箱"]
    S -.->|"后续研究"| M["本地小模型受限诊断与规划"]
    M -.->|"候选步骤（经外部校验）"| E

    classDef observe fill:#f1f5f9,stroke:#64748b,color:#0f172a
    classDef route fill:#eff6ff,stroke:#2563eb,color:#1e3a8a
    classDef recover fill:#ecfdf5,stroke:#059669,color:#064e3b
    classDef record fill:#f8fafc,stroke:#94a3b8,color:#334155
    classDef research fill:#fffbeb,stroke:#d97706,color:#78350f,stroke-dasharray:5 4
    class P,G observe
    class S route
    class E,V recover
    class R,J,A record
    class M research
```

## 快速开始

环境要求：**Node.js 24 或更新版本**（运行时零第三方依赖）。仓库源码可直接通过 `node src/cli.ts` 运行，安装后使用 `ioa` 命令。

### 1. 安装与验证

**源码开发链接**（在仓库根目录执行，源码变动后重新运行 `npm run build`）：

```sh
npm install
npm run build
npm link
```

**跨机器打包安装**（通过 tarball 离线安装或升级）：

```sh
npm pack
npm install -g ./intelligent-operations-0.1.0.tgz
```

确保 npm 全局命令目录在 `PATH` 中，运行以下命令验证：

```sh
ioa --version
ioa --help
```

如需卸载全局命令，运行 `npm uninstall -g intelligent-operations`。卸载只移除命令行软件，已部署的常驻巡检快照、配置与事故记录独立管理，详见[停止或移除常驻巡检](https://github.com/maokovski/intelligent-operations/blob/main/docs/target-authoring-guide.md#停止或移除常驻巡检)。

### 2. 隔离试运行

示例配置 [`config/targets.example.json`](./config/targets.example.json) 默认关闭自动恢复，适合在隔离状态目录中快速体验。

在一个终端启动测试 HTTP 服务：

```sh
node tests/fixtures/service.mjs 18080
```

另开终端，在仓库根目录校验配置、单次探测并启动巡检：

```sh
export IOA_STATE_DIR="$(mktemp -d)"
node src/cli.ts validate --config config/targets.example.json
node src/cli.ts probe --config config/targets.example.json --target demo-http
node src/cli.ts watch --config config/targets.example.json
```

按 `Ctrl+C` 退出巡检并停止测试服务。

### 3. macOS 常驻部署

在目标 Mac 上准备好仓库外的监控配置文件后，可使用 `deploy` 生成隔离快照并安装用户级 LaunchAgent（基于 [LaunchAgent 模板](./deploy/com.intelligent-operations.watch.plist.example)）：

```sh
ioa deploy --config "$ioa_config" --probe
ioa status --runtime
```

首次部署、滚动更新、回退与卸载步骤见[安装或更新 macOS 常驻巡检](https://github.com/maokovski/intelligent-operations/blob/main/docs/target-authoring-guide.md#安装或更新-macos-常驻巡检)。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `ioa validate` | 校验目标与业务配置，可附加 `--probe` 执行只读预检 |
| `ioa list` | 列出已配置的目标、业务及当前 Watch 覆盖范围 |
| `ioa tools` | 查看静态登记的 Read、Test、Write 能力目录 |
| `ioa probe` | 对单个目标执行一次只读健康探测 |
| `ioa diagnose` | 对单个目标或声明式业务执行有界只读诊断 |
| `ioa handle` | 对单个目标或业务执行一次受 Supervisor 监督的处置周期 |
| `ioa watch` | 启动周期健康巡检直到收到 `SIGINT` / `SIGTERM` |
| `ioa deploy` | 从候选配置安装或更新 macOS Watch 常驻服务 |
| `ioa status` | 查看目标持久化健康与控制状态，或通过 `--runtime` 查看巡检进程状态 |
| `ioa pause` / `resume` | 为单个目标设置带 TTL 的维护挂牌或解除维护暂停 |
| `ioa incidents` | 按时间倒序查阅事故台账（终端模式自动折叠相邻同源观测） |

- **人类与 Agent 共用入口**：终端默认展示人类可读摘要；脚本与 Agent 可显式传入 `--json` 获取结构化结果。配置自动发现、输出契约、退出码与健康观测状态语义见 [CLI 交互设计](https://github.com/maokovski/intelligent-operations/blob/main/docs/cli-design.md)。
- **巡检日志与状态目录**：`watch` 默认仅在首次健康、状态跃迁及异常时输出记录（加 `--all-records` 可恢复逐轮输出）。建议使用绝对路径设置 `IOA_STATE_DIR`（默认 `~/.intelligent-operations`），以便在不同工作目录查询同一运行态。

## 文档

- [架构与验证基线](https://github.com/maokovski/intelligent-operations/blob/main/Intelligent_Operations_Architecture_V0.1.md) — 系统定位、四层能力边界、设计不变量与验收底线
- [目标配置指南](https://github.com/maokovski/intelligent-operations/blob/main/docs/target-authoring-guide.md) — 探针选型、独立复查、业务诊断与 macOS 常驻部署
- [CLI 交互设计](https://github.com/maokovski/intelligent-operations/blob/main/docs/cli-design.md) — 配置发现、Human / JSON 输出契约、退出码与状态语义
- [受控恢复执行器](https://github.com/maokovski/intelligent-operations/blob/main/docs/recovery-executor.md) — 预授权执行、进程组清理与未知结果止损规则
- [人工接管与维护挂牌](https://github.com/maokovski/intelligent-operations/blob/main/docs/human-takeover.md) — `pause` / `resume` 行为、目标锁与告警出箱
- [需求规格](https://github.com/maokovski/intelligent-operations/blob/main/docs/requirements-daemon-monitoring-and-tiered-remediation.md) — 守护进程持续监控与分级处置需求追踪
- [C0 本地模型隔离实测](https://github.com/maokovski/intelligent-operations/blob/main/docs/phase2-pilot.md) · [B3.2 业务组合专项验证](https://github.com/maokovski/intelligent-operations/blob/main/docs/b3-composition-verification.md) — 实验参数、结果与验证证据
- [开发与协作规范](https://github.com/maokovski/intelligent-operations/blob/main/AGENTS.md) — 工程原则、Git 流程与项目红线

---

[MIT 许可证](./LICENSE) · © 2026 Yiping Mao
