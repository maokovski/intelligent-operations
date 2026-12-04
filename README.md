# Intelligent Operations

**面向个人计算环境的离线优先运维服务。**

*Event-driven, offline-first operations for personal computing.*

个人工作站上的服务可能仍在运行，却已经无法正常响应。Intelligent Operations（IOA）定期检查服务是否健康，确认异常后按预设策略处置，再用独立探针判断服务是否恢复。故障无法自动处理时，系统在本地保留处置记录和待处理告警，方便之后排查。

## 工作方式

- **先确认故障，再采取动作。** 连续失败达到阈值才进入恢复流程。冷却期、重试预算和单目标互斥限制重复或并发处置。
- **优先使用确定性恢复。** 已知故障由事先配置并授权的动作处理。恢复动作的执行结果进入记录，服务是否恢复由独立的健康探测判定。
- **离线保留处置证据。** 巡检、预授权恢复、事故记录和告警出箱都可以在本机运行。需要升级的告警先写入出箱，供后续处理。

```mermaid
flowchart TB
    P["周期性健康探测"] --> G["异常确认与恢复护栏"]
    G --> S["按策略处置"]
    S -->|"确定性恢复"| E["执行预授权动作"]
    E --> V["独立健康复查"]
    S -->|"观察或升级"| R["处置结果"]
    V --> R
    R --> J["事故记录"]
    R -->|"符合告警策略"| A["离线告警出箱"]
    S -.-> M["本地模型诊断与规划<br/>后续研究"]
    M -.-> E

    classDef monitoring fill:#dbeafe,stroke:#2563eb,color:#172554
    classDef recovery fill:#dcfce7,stroke:#15803d,color:#14532d
    classDef pending fill:#fef3c7,stroke:#b45309,color:#78350f,stroke-dasharray:5 4
    classDef recording fill:#e2e8f0,stroke:#64748b,color:#0f172a
    class P,G,S monitoring
    class E,V recovery
    class R,J,A recording
    class M pending
```

## 本地模型的角色

有些故障需要结合现场证据判断原因，并临时组合诊断步骤。IOA 的后续研究方向是让本地小模型按需参与这类事件的诊断和规划，验证它能否降低传统规则难以覆盖的处置成本。常规巡检由程序执行，执行权限由模型之外的执行层控制，恢复仍由独立探针判定。

## 快速开始

需要 Node.js 24 或更新版本。源码可直接用 `node src/cli.ts` 运行。当前可监控 HTTP 健康端点，并通过预授权的重启动作恢复服务。示例配置默认关闭自动恢复。

### 安装命令行入口

在仓库根目录运行 `npm install` 安装开发依赖。开发时可用 `npm run build` 和 `npm link` 将当前 checkout 链接到 npm 全局前缀。源码有变动时重新构建。

对其他机器分发时，运行 `npm pack` 构建 JavaScript 并生成 tarball，再用 `npm install -g ./intelligent-operations-0.1.0.tgz` 安装。使用较新版本的 tarball 执行同一安装命令即可升级。包中的 `ioa` 无第三方运行时依赖。请确保 npm 全局命令目录在 PATH 中，并运行 `ioa --version` 和 `ioa status --help` 验证。

`npm uninstall -g intelligent-operations` 移除全局命令。常驻巡检由独立部署快照运行。服务管理和配置选择见[停止或移除常驻巡检](https://github.com/maokovski/intelligent-operations/blob/main/docs/target-authoring-guide.md#停止或移除常驻巡检)和 [CLI 交互设计](https://github.com/maokovski/intelligent-operations/blob/main/docs/cli-design.md)。

### 查询状态与能力

用 `ioa list` 查目标、业务及 Watch 覆盖范围，用 `ioa tools` 查只读目录，用 `ioa incidents --human --limit 20` 阅读一批事故记录的摘要。终端默认显示摘要。Agent 可显式运行 `ioa list --json`、`ioa tools --json`、`ioa status --json` 和 `ioa incidents --json`，取得结构化结果。执行已有恢复操作时用 `ioa handle --target <name>` 或 `ioa handle --business <name>`，由 Supervisor 校验授权。

### 隔离试运行

在仓库根目录启动测试 HTTP 服务：

```sh
node tests/fixtures/service.mjs 18080
```

另开终端，在仓库根目录探测示例目标并启动巡检：

```sh
export IOA_STATE_DIR="$(mktemp -d)"
node src/cli.ts probe --config config/targets.example.json --target demo-http
node src/cli.ts watch --config config/targets.example.json
```

按 Ctrl+C 退出巡检，在测试服务终端按 Ctrl+C 停止服务。运行 `node src/cli.ts --help` 查看单次处置、状态查询和事故记录等命令。macOS 常驻部署可参考 [LaunchAgent 模板](./deploy/com.intelligent-operations.watch.plist.example)。

探针无法取得可靠证据时返回 `ok: false, indeterminate: true`。守护进程保留原有故障计数和保护状态，等待下一次可判定的证据。HTTP 状态码不符、连接被拒绝、HTTP/TCP 超过可用性时限仍可证明相应健康条件未满足。命令探针只在有界输出内判断匹配，原始输出不进入事故记录。

`watch` 的 stdout 默认与事故台账一致。首次健康、异常及恢复跃迁可查，后续连续健康仅更新状态。用 `status` 查看最近一次常规健康观测及其有效性，恢复复查和历史处置结果各自展示。需要旧版的逐轮 stdout 时加 `--all-records`，此选项只影响 stdout。使用 LaunchAgent 时预先创建模板指定的日志目录，并为 Node、配置文件和外部命令使用绝对路径。

使用与守护进程相同的 `IOA_STATE_DIR` 运行 `ioa status --runtime` 可查看实际巡检的目标和启动配置。运行 `ioa status` 可查询唯一活跃配置下目标的持久化状态，也可用 `ioa status --config <path>` 按目标名查询指定的磁盘配置。终端中的 `status` 默认显示摘要，自动化脚本可用 `--json` 固定输出格式。使用绝对路径设置 `IOA_STATE_DIR` 可以在不同工作目录中查询同一运行态。

`status --config <path>` 的 `stateStatus` 区分状态可读（`available`）、文件缺失（`missing`）、内容损坏（`corrupt`）和读取失败（`unreadable`）。损坏或读取失败的目标显示未知的生命周期、失败计数和维护状态，其余目标照常展示。

同一输出中的 `lockStatus` 是查询时的只读快照。其值包括未持锁（`unlocked`）、当前 PID 存活（`held`）、所有者已退出且可尝试回收（`orphaned`）、正在回收（`reaping`）、回收被协调文件阻塞（`reap_blocked`）、所有者记录损坏（`corrupt`）、权限不足（`permission_denied`）、读取失败（`unreadable`）和无法确认进程状态（`owner_unknown`）。持续阻塞时可用 `status --config <path> -t <name>` 排查。常规 `watch` 遇到目标锁占用会跳过本轮，避免每轮写入重复的事故和默认输出。`watch --all-records` 仍会输出每轮结果，手动 `handle` 也会保留本次结果。

## 文档

- [配置监控目标](https://github.com/maokovski/intelligent-operations/blob/main/docs/target-authoring-guide.md)
- [架构与验证基线](https://github.com/maokovski/intelligent-operations/blob/main/Intelligent_Operations_Architecture_V0.1.md)
- [持续监控与分级处置的需求规格](https://github.com/maokovski/intelligent-operations/blob/main/docs/requirements-daemon-monitoring-and-tiered-remediation.md)

[MIT 许可证](./LICENSE) · © 2026 Yiping Mao
