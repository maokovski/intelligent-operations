<p align="center">
  <img src="https://raw.githubusercontent.com/maokovski/intelligent-operations/main/docs/assets/hero.jpg" alt="Intelligent Operations — Offline-first operations for personal computing" width="100%">
</p>

# Intelligent Operations

**面向个人计算环境的事件驱动、离线优先运维基础设施。**

*Event-driven, offline-first operations for personal computing.*

个人工作站上的服务可能仍在运行，却已经无法正常响应；而真实运维既包含可固化的周期巡检与受控重启，也包含需要结合多个判据按证据取证的业务诊断。Intelligent Operations（IOA）以轻量、零运行时依赖的本地程序把这两类工作纳入同一套可信边界：一方面持续探测服务健康并在护栏内执行预授权的确定性恢复，另一方面通过声明式业务判据与静态登记的 `Read / Test / Write` 能力目录动态组合诊断与单次受监督处置，并为未来按需接入本地小模型保留统一的校验与写保护机制。无法自动处理的故障会在本地保留事故台账与离线告警出箱，供后续排查或人工介入。

---

## 设计理念

传统轻量 Watchdog 通常把「探测 → 重启」写死在脚本里；当业务健康需要跨多个目标、多项判据综合判断，或未来需要引入本地模型协助排障时，规则与权限边界往往难以维持。IOA 将关注点拆分为四层，使业务声明、决策逻辑、能力执行与写入护栏各自独立：

- **业务目标与判据**：配置声明受监控目标、业务组合判据（当前支持平坦的 `all` / `any`）与允许使用的能力范围，无需为单一业务编写专用诊断模块。
- **Logic · 动态决策**：围绕本次目标与当前证据，在运行时决定下一步（继续 `Read`、复用事实做 `Test`、满足条件时申请 `Write` 或直接停止）。当前由确定性规则实现；后续研究方向是让本地小模型作为同一层的按需推理器参与复杂故障诊断与候选规划，而非替代常规巡检。
- **Runtime · 可信执行（`Read / Test / Write`）**：所有可用能力在静态工具目录中登记。Runtime 在调度前独立校验步骤合法性、目标绑定、证据关联与步数/时间预算；同一目标采集的 `Read` 事实可在多个 `Test` 间复用。
- **Supervisor · 目标处置与写入安全边界**：所有周期目标处置与授权写入统一收口到 Supervisor，由其执行故障确认、依赖抑制、维护挂牌、单目标互斥锁、冷却与重试预算、未知动作跨轮写保护及受控执行（`shell: false`）。

> **当前边界**：主线已实现确定性 Logic、平坦 `all` / `any` 业务组合、静态工具目录及单机单目标受监督 Write；本地小模型推理仍处于隔离实验与后续研究阶段，本仓库不宣称已实现通用智能运维。

## 总体架构

下图展示 IOA 的总体分层与两条运行路径（详细的周期恢复控制流与生命周期状态机见[架构与验证基线](https://github.com/maokovski/intelligent-operations/blob/main/Intelligent_Operations_Architecture_V0.1.md)）：

```mermaid
flowchart TB
    G["业务目标与判据<br/>目标配置 · 业务声明（all / any）"]

    subgraph DYN["单次诊断与业务处置（diagnose / handle --business）"]
        L["Logic · 动态决策<br/>当前：确定性规则"]
        M["本地小模型推理器<br/>后续研究：受限诊断与候选规划"]
        RT["Runtime · 可信执行<br/>静态目录校验 · 权限与预算 · 证据关联"]
        RW["Read / Test 能力<br/>采集事实 · 复用事实评估判据"]

        L -.->|"后续研究：按需调用"| M
        L -->|"候选步骤（Read / Test / Write / 停止）"| RT
        M -.->|"候选步骤（同边界校验）"| RT
        RT -->|"只读执行"| RW
        RW -->|"证据回流（diagnose 全程只读）"| L
    end

    W["周期巡检与单目标处置<br/>watch / handle --target"]

    subgraph SUP["Supervisor · 目标处置与写入安全边界"]
        S["Supervisor<br/>异常确认 · 依赖抑制 · 维护挂牌 · 互斥锁 · 预算 · 未知动作保护"]
        E["Write · 受控执行（shell: false）"]
        V["独立健康复查<br/>日常探针 / verification.probe"]

        S -->|"预授权动作"| E
        E --> V
        V --> S
    end

    R["事故台账（JSONL）与离线告警出箱"]

    G --> L
    G --> W
    RT -->|"Write 申请（仅 handle --business）"| S
    S -->|"动作与复查回执（重评业务判据）"| RT
    W -->|"探针观测"| S
    S -->|"结案 / 观察 / 升级"| R

    classDef goal fill:#f1f5f9,stroke:#64748b,color:#0f172a
    classDef logic fill:#eff6ff,stroke:#2563eb,color:#1e3a8a
    classDef runtime fill:#f0fdfa,stroke:#0d9488,color:#134e4a
    classDef supervisor fill:#ecfdf5,stroke:#059669,color:#064e3b
    classDef record fill:#f8fafc,stroke:#94a3b8,color:#334155
    classDef research fill:#fffbeb,stroke:#d97706,color:#78350f,stroke-dasharray:5 4
    class G,W goal
    class L logic
    class RT,RW runtime
    class S,E,V supervisor
    class R record
    class M research
```

## 核心能力与边界

- **多维健康观测**：支持 `http`（含可选 `jsonEquals` 业务字段断言）、`tcp`、`launchd`、`interface`、`dns`、受限 `command` 及 `composite`（`all` / `any`）组合探针；支持 `dependsOn` 依赖抑制，明确区分健康、异常与证据不足（`indeterminate`）。
- **受控恢复与结案核验**：连续失败达到阈值后由 Supervisor 执行冷却期、重试预算、单目标互斥锁、维护挂牌（`pause` / `resume`）及动作结果未知时的跨轮写保护；预授权动作通过 `shell: false` 与固定参数数组执行，不以进程退出码替代健康结论。目标事故既可依据恢复动作后的独立探针复查结案，也可因后续巡检观测到目标自行/外部恢复而结案（若另配 `verification.probe`，还须通过该复查）；单次业务恢复则须同时满足动作后的目标独立复查通过与重新评估后的业务总体判据通过。
- **只读诊断与单次业务处置**：基于静态登记的 `Read / Test / Write` 工具目录，支持单目标与声明式业务只读诊断（`diagnose`）及受监督的单次业务恢复（`handle --business`）。人类与 Agent 共用同一 CLI、能力范围与授权边界。
- **离线台账与轻量常驻**：基于 Node.js ≥ 24，运行时零第三方依赖。巡检、确定性恢复、JSONL 事故记录与离线告警出箱（`alerts/outbox.json`）均可完全在本机运行，当前首发支持 macOS `launchd` 常驻部署。

## 快速开始

环境要求：**Node.js 24 或更新版本**（运行时零第三方依赖）。安装后使用 `ioa` 命令；若仅克隆仓库源码试跑，可将下文示例中的 `ioa` 替换为 `node src/cli.ts`。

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

### 2. 隔离试运行：单目标巡检

示例配置 [`config/targets.example.json`](./config/targets.example.json) 默认关闭自动恢复，适合在隔离状态目录中快速体验。

在一个终端启动测试 HTTP 服务：

```sh
node tests/fixtures/service.mjs 18080
```

另开终端，在仓库根目录校验配置、单次探测并启动巡检：

```sh
export IOA_STATE_DIR="$(mktemp -d)"
ioa validate --config config/targets.example.json
ioa probe --config config/targets.example.json --target demo-http
ioa watch --config config/targets.example.json
```

按 `Ctrl+C` 退出巡检（若要继续运行下面的业务诊断示例，可先保留测试 HTTP 服务）。

### 3. 声明式业务诊断示例

保持上述测试服务在 `127.0.0.1:18080` 运行，在仓库外生成一份包含多目标与平坦 `all` 业务判据的配置：

```sh
export IOA_STATE_DIR="${IOA_STATE_DIR:-$(mktemp -d)}"
business_config="$IOA_STATE_DIR/business.json"
cat <<'EOF' > "$business_config"
{
  "targets": [
    {
      "name": "app-port",
      "probe": { "kind": "tcp", "host": "127.0.0.1", "port": 18080 },
      "policy": { "handler": "observe" }
    },
    {
      "name": "app-http",
      "probe": { "kind": "http", "url": "http://127.0.0.1:18080/health", "expectedStatus": 200 },
      "policy": { "handler": "observe" }
    }
  ],
  "businesses": [
    {
      "name": "application-health",
      "mode": "all",
      "checks": [
        { "id": "port-open", "target": "app-port", "test": "tcp-connect" },
        { "id": "http-responded", "target": "app-http", "test": "http-response" },
        { "id": "http-ok", "target": "app-http", "test": "http-health" }
      ]
    }
  ]
}
EOF
```

查看已登记的 `Read / Test / Write` 工具目录、列出配置中的目标与业务，并执行一次只读业务诊断：

```sh
ioa tools --human
ioa list --human --config "$business_config"
ioa diagnose --human --config "$business_config" --business application-health
```

运行时 `app-http` 仅采集一次 `http-read`，同一份事实会复用于 `http-health` 与 `http-response` 两项判据；若停止测试服务后重新运行，`all` 模式会在首个明确失败的判据处短路结束（退出码 `1`），且全程只读、不触发恢复动作。脚本或 Agent 可将 `--human` 改为 `--json` 获取含 `evidenceId` 的结构化步骤报告；完成后按 `Ctrl+C` 停止测试服务。

### 4. macOS 常驻部署

在目标 Mac 上准备好仓库外的监控配置文件后，可使用 `deploy` 生成隔离快照并安装用户级 LaunchAgent（基于 [LaunchAgent 模板](./deploy/com.intelligent-operations.watch.plist.example)）：

```sh
ioa_config="$HOME/.intelligent-operations/targets.json"  # 替换为仓库外的实际配置文件路径
ioa deploy --config "$ioa_config" --probe
ioa status --runtime
```

首次部署、滚动更新、回退与卸载步骤见[安装或更新 macOS 常驻巡检](https://github.com/maokovski/intelligent-operations/blob/main/docs/target-authoring-guide.md#安装或更新-macos-常驻巡检)。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `ioa validate` | 校验目标与业务配置，可附加 `--probe` 执行只读预检 |
| `ioa list` | 列出已配置的目标、业务及当前 Watch 覆盖范围（非交互模式请显式加 `--human` 或 `--json`） |
| `ioa tools` | 查看静态登记的 Read、Test、Write 能力目录 |
| `ioa probe` | 对单个目标执行一次只读健康探测 |
| `ioa diagnose` | 对单个目标或声明式业务执行有界只读诊断（全程不触发写入） |
| `ioa handle` | 对单个目标或业务执行一次受 Supervisor 监督的处置周期 |
| `ioa watch` | 启动周期健康巡检直到收到 `SIGINT` / `SIGTERM` |
| `ioa deploy` | 从候选配置安装或更新 macOS Watch 常驻服务 |
| `ioa status` | 查看目标持久化健康与控制状态，或通过 `--runtime` 查看巡检进程状态 |
| `ioa pause` / `resume` | 为单个目标设置带 TTL 的维护挂牌或解除维护暂停 |
| `ioa incidents` | 按时间倒序查阅事故台账（终端模式自动折叠相邻同源观测） |

- **人类与 Agent 共用入口**：终端默认展示人类可读摘要；脚本与 Agent 应显式传入 `--json`（或在管道中显式传入 `--human`），因为非交互默认模式会保留旧版 stdout 契约（例如 `ioa list` 默认仅输出目标 TSV，不展示业务与 Watch 覆盖范围）。配置自动发现、输出契约、退出码与健康观测状态语义见 [CLI 交互设计](https://github.com/maokovski/intelligent-operations/blob/main/docs/cli-design.md)。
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
