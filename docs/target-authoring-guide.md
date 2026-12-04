# 配置监控目标

把配置放在仓库外的 JSON 文件里。每个目标需要唯一的 `name` 和一个 `probe`。`intervalMs` 默认 30 秒，`timeoutMs` 默认 3 秒，配置值用毫秒填写。首次试跑使用 `"policy": {"handler": "observe"}`，并省略 `recovery`。

## 选择探针

| 类型 | 必填字段 | 健康证据和边界 |
|---|---|---|
| `http` | `url` | `GET` 或 `HEAD` 返回预期状态码，默认 200。`GET` 可加 `jsonEquals` 检查应用响应。省略 `kind` 时按 HTTP 处理 |
| `tcp` | `host`、`port` | 从运行 IOA 的机器成功建立 TCP 连接。可用于 SSH 或代理监听端口，可用性结论限于 TCP 连接 |
| `launchd` | `label` | macOS 上指定服务已加载，默认还要求运行。需要时填写 `domain`，可用 `gui/<uid>`、`user/<uid>` 或 `system`。系统服务的业务可用性需另测 |
| `interface` | `interface` | macOS 网卡已启用且链路就绪。设 `requireIpv4: true` 可同时检查 IPv4，外部连通性需另测 |
| `dns` | `hostname` | 本机系统解析器返回记录，可用 `family` 指定 4 或 6。解析成功后仍需另测服务连接 |
| `command` | `argv` | 当前仅允许 `["/usr/sbin/scutil", "--dns"]`。可以设 `expectedExitCode` 和 `matchStdout`，用于检查本机 DNS 配置。其他命令不能直接作为探针 |
| `composite` | `mode`、`checks` | 在同一轮执行 2–8 个具名只读检查，按 `all` 或 `any` 合并判定 |

工具无法启动或输出证据不足时，探针会报告 `indeterminate`。依赖目标异常或无法判定时，IOA 会暂缓对子目标的处置。

### 检查 HTTP 响应中的业务字段

声明 `jsonEquals` 后，状态码和全部字段条件都要满足才算健康。以下探针要求响应包含 `{"service":{"ready":true},"error":null}` 中的两个字段，允许响应带其他字段。

```json
{
  "kind": "http",
  "url": "http://127.0.0.1:18080/health",
  "jsonEquals": [
    { "path": ["service", "ready"], "equals": true },
    { "path": ["error"], "equals": null }
  ]
}
```

每个探针可声明 1–16 个条件。每条路径由 1–8 个对象键组成，点号是普通字符。期望值支持字符串、数字、布尔值和 `null`，按类型和值精确比较。省略 `jsonEquals` 时沿用状态码检查。

响应不是有效 JSON、缺字段、值不匹配或正文超时均判为异常。正文超过 64 KiB 或观测被取消时判为无法判定。探针结果只记录状态码和简短原因，响应正文及字段值不会写入巡检证据。

### 组合多个只读检查

下面是一份 `targets.json`。把两个 URL 换成实际业务的备用入口。只有都明确不可用时，整个入口才判为异常。

```json
{
  "targets": [{
    "name": "redundant-entry",
    "probe": {
      "kind": "composite",
      "mode": "any",
      "checks": [
        { "id": "primary", "probe": { "url": "http://127.0.0.1:18080/health" } },
        { "id": "backup", "probe": { "url": "http://127.0.0.1:18081/health" } }
      ]
    }
  }]
}
```

`all` 要求每项健康，有一项明确异常即可判异常。`any` 有一项健康即可判健康，全部明确异常才判异常。证据不足以判为健康或异常时，结果为 `indeterminate`，保留原失败计数。两种模式都会记录各项结果。

检查 ID 在目标内唯一，使用字母或数字开头，后续可加 `_`、`-`，最多 64 个字符。子探针可声明超时，组合目标统一配置 `intervalMs`。组合只支持一层；策略默认 `observe`，可选择 `escalate` 发告警。

`validate --config <path>` 会列出各项类型、超时和判定模式。加 `--probe` 实际检查一次。`status --config <path>` 的 `lastCompositeProbe` 是按目标名查询到的最近巡检结果，应结合 `status --runtime` 所报告的配置路径核对在跑的声明。

## 声明恢复后的独立复查

通常，IOA 在预授权动作结束后重新运行目标的 `probe`。如果业务恢复需要更具体的证据，可以在单探针目标中配置 `verification.probe`。例如，日常巡检用 `/live` 发现服务掉线，恢复后用同一服务的 `/ready` 确认业务已就绪。在已有目标中配置以下字段。

```json
{
  "probe": { "url": "http://127.0.0.1:18080/live" },
  "verification": {
    "attempts": 3,
    "delayMs": 500,
    "probe": {
      "url": "http://127.0.0.1:18080/ready",
      "timeoutMs": 1000,
      "jsonEquals": [{ "path": ["ready"], "equals": true }]
    }
  }
}
```

复查使用单一叶子探针的字段规则，由 `attempts` 和 `delayMs` 控制动作后的尝试次数和间隔。选择能直接证明同一业务目标已恢复的条件。需要持续监控的条件应写在日常探针中。显式复查只读，恢复动作仍须在可信配置中单独预授权。动作退出码为 `0` 后也必须拿到新证据才能确认恢复。

如果事故还开着，后续巡检一旦通过，IOA 也会再用显式探针取证一次。复查失败或无法判定时，旧事故和已有的未知保护继续保留。日常探针通过仍会重置它自己的连续失败次数。动作因取消而未启动时，等下一轮日常探针和显式复查均通过后再结案。连续健康且没有未结事故时，仅运行日常探针。

`validate` 的 `verificationPlan` 展示探针类型、超时、尝试次数和间隔。`validate --probe` 的实际预检仍使用日常探针。需要实测复查判据时，可以在临时只读目标中把它配置为日常探针并运行 `probe`。

## 单次业务恢复

在 `businesses` 的某一项中加入 `"write": { "target": "local-app", "when": "app-health" }`。`when` 是该业务中针对 `local-app` 的检查 ID。业务总体和这项检查都明确失败时，才会向 Supervisor 请求一次恢复。目标仍须单独配置 `recovery.allowed` 和具体动作，并通过既有护栏。Supervisor 取得目标锁并确认目标故障后，在启动动作前重新采样，复核上述两项业务条件。写目标、显式复查和直接依赖仅使用回环 HTTP/TCP 或本机 launchd 探针。

```sh
node src/cli.ts diagnose --config "$ioa_config" --business app
node src/cli.ts handle --config "$ioa_config" --business app
```

`diagnose` 只执行 Read/Test。`handle --business` 启用该业务声明的单次 Write；`steps` 分开记录动作前后的事实、判定和动作回执，回执含目标事故 ID（可用时）。动作已执行或结果未知时，`verdict` 仅反映动作后的业务证据，`recovery` 汇总目标的独立复查和业务判定。两者均健康才确认恢复，任一明确失败则整体判定为不健康，其余情况为无法判定。Supervisor 的事故结案继续只依据锁内的目标复查。此入口的退出码为 `0`（健康）、`1`（不健康）或 `2`（无法判定、取消或超时）。

写回执的 `reason` 在动作待复核时为 `action-review-required`。零动作的常见原因包括护栏阻止 `guard-blocked`、无需恢复 `no-longer-needed` 和前置条件无法确认 `prerequisites-indeterminate`。后两种情况下，业务从 `recheck` 阶段的 Read/Test 得出当前结论。已执行的动作回执提供动作结果时间 `actionAt`。独立复查回执提供探针来源、采样时间和事故引用，Runtime 拒绝早于动作结果的复查证据。

业务工具按领域定义并在 [`src/tools/registry.ts`](../src/tools/registry.ts) 静态登记。注册时拒绝重复标识、重复的 Read 探针类型，以及引用未注册 Read 的 Test。配置校验和能力绑定共用工具定义。同一目标的多个 Test 可以共享一次 Read，采集范围由该领域工具根据已声明的 Test 决定。工具不可用时，业务报告传递该工具提供的停止原因。登记和绑定限定了可选工具，Write 是否执行仍由 Supervisor 根据目标授权和现场状态裁决。

动作可能已执行但结果未知时，`status` 的 `actionReviewRequiredAt` 表示该目标的自动写入已挂起。业务回执和事故记录会指出待复核的动作。目标探针仍可采样并结案，写入保护继续适用于 `watch`、`handle --target` 和 `handle --business`。`resume` 只解除维护暂停。当前版本保留现场供后续诊断，动作复核和放行流程待后续实现。

## 新增领域工具

以 [`src/tools/contracts.ts`](../src/tools/contracts.ts) 中的接口为准。每种工具有稳定 ID、用途描述及明确的输入和输出。先在同一领域定义原语和绑定，再将 Read、Test 或 Write 登记到静态注册表。

| 工具 | 开发与验证要求 |
|---|---|
| Read | 声明适用的目标配置和输出证据类型。绑定时校验目标与参数，执行时遵守取消和超时。采样结果携带目标、来源、时间及证据 ID，只保留判定所需事实。 |
| Test | 用配置中的 Test ID 登记并引用实际登记的 Read。按目标配置绑定判据，使用该 Read 的证据返回三态判定和证据 ID。测试同一份事实能否供不同判据复用。 |
| Write | 用可信入口登记适配器，绑定预授权目标和触发 Test。由 Supervisor 在目标锁内复核前置条件、执行授权与预算、未知动作保护及独立复查。测试未授权、重复调用和异常中断的实际副作用。 |

接入后用独立调用验证工具契约，用声明式业务验证与其他工具的组合，补测非法绑定和既有安全回归。新增领域所需的证据定义与静态注册应当可从 diff 中识别。

### Interface 示例

配置 macOS 本机回环接口和隔离 HTTP 服务，再运行 `node src/cli.ts diagnose --config <path> --business local-service`。HTTP 示例假定已在本机运行 `node tests/fixtures/service.mjs 18080`。

```json
{
  "targets": [
    { "name": "nic", "probe": { "kind": "interface", "interface": "lo0", "requireIpv4": true } },
    { "name": "app", "probe": { "kind": "http", "url": "http://127.0.0.1:18080/health" } }
  ],
  "businesses": [
    { "name": "local-service", "mode": "all", "checks": [
      { "id": "a-interface", "target": "nic", "test": "interface-ready" },
      { "id": "b-http", "target": "app", "test": "http-health" }
    ] }
  ]
}
```

`interface-ready` 和 Interface 巡检共用同一判据。macOS 取证包含实际读到的 `UP`、`RUNNING`、可用的链路状态和 IPv4 存在性。其他平台沿用地址列表判定，只记录有无地址条目及是否存在 IPv4。`requireIpv4` 由 Test 应用，原始地址和命令输出不进入业务报告。Interface 可用于业务 Read/Test，Supervisor Write 的目标、复查与直接依赖仍遵循原有探针范围。

## 可复制的只读配置

以下一份配置同时观察本地 HTTP 服务、网卡、DNS 和有依赖的 TCP 目标。将端点、域名和网卡名换成实际要观察的目标。示例中的 TCP 目标和 HTTP 目标指向同一个测试服务，便于在本机试跑。可在仓库根目录运行 `node tests/fixtures/service.mjs 18080` 启动该服务。

```json
{
  "targets": [
    {
      "name": "local-app",
      "probe": { "kind": "http", "url": "http://127.0.0.1:18080/health" },
      "policy": { "handler": "observe" }
    },
    {
      "name": "network-interface",
      "probe": { "kind": "interface", "interface": "en0", "requireIpv4": true },
      "policy": { "handler": "observe" }
    },
    {
      "name": "system-dns",
      "probe": { "kind": "dns", "hostname": "example.com" },
      "policy": { "handler": "observe" }
    },
    {
      "name": "dependent-port",
      "probe": { "kind": "tcp", "host": "127.0.0.1", "port": 18080 },
      "dependsOn": ["local-app"],
      "policy": { "handler": "observe" }
    }
  ]
}
```

`dependsOn` 填同一份配置中的目标名称。子目标探测失败时，IOA 会即时复测父目标。使用 `watch --target <name>` 单独巡检时，该目标的依赖仍可供复测。示例将 TCP 端口和 HTTP 健康端点当作两种观测证据，日常配置可把子服务真正依赖的上游目标填进去。

## 试跑和部署

保存为仓库外的 `targets.json`。在仓库根目录替换下面的绝对路径，再试跑。

```sh
ioa_config="$HOME/.intelligent-operations/targets.json"
node src/cli.ts validate --config "$ioa_config"
node src/cli.ts validate --config "$ioa_config" --probe
node src/cli.ts list --config "$ioa_config"
node src/cli.ts watch --config "$ioa_config"
```

`validate` 检查结构和依赖。`--probe` 再按配置试探一次每个目标，探测不健康或无法判定时退出码为 1，仍会输出各目标结果。仅想试跑一个目标时，可加 `--target <name>`。

`validate`、`watch` 和 `deploy` 会拒绝未知字段，并报告字段路径，例如 `targets[0].guardrails.confirmFailuers`。省略 `probe.kind` 的旧 HTTP 配置仍可读取。旧恢复配置的字符串 `command` 仅在 `allowed: false` 时兼容，读取后会丢弃。默认校验检查恢复命令的结构，执行文件是否存在以目标机为准。

## 从另一台机器检查远程可达性

本机 `launchd` 探针可以确认指定服务在运行。要验证另一台机器是否能经私网连接 SSH 端口，需在那台机器上另跑 TCP 探针。TCP 成功只证明这次连接握手成功。SSH 主机指纹和登录应独立验证。

在观察机器上，把以下配置存到仓库外，并将示例域名换成已获准检查的远程主机的私网域名或地址。

```json
{
  "targets": [{
    "name": "peer-ssh-tcp",
    "probe": { "kind": "tcp", "host": "mini.tailnet.example", "port": 22, "timeoutMs": 3000 },
    "policy": { "handler": "observe" }
  }]
}
```

在观察机器的 IOA 仓库根目录运行。使用 `probe` 时只返回当次结果，使用 `handle` 可将只读判定和证据留在观察机自己的状态目录。

```sh
peer_config="$HOME/.config/ioa/peer-targets.json"
export IOA_STATE_DIR="$(mktemp -d)"
node src/cli.ts validate --config "$peer_config"
node src/cli.ts handle --config "$peer_config" --target peer-ssh-tcp
node src/cli.ts incidents --target peer-ssh-tcp
```

- 查看观察机记录的 `evidence.initialProbe`，将它与目标机的本机服务探测结果按时间对照。端口拒绝连接或超时说明这一次从该观察点连接失败，不能单凭它定位根因。
- 观察机睡眠、离线或没有运行检查时，外部可达性没有新证据。历史记录仍可用于排查，本机服务结果也继续独立更新。`composite` 的子探针都由同一 IOA 进程执行，两台机器的结果需要分别查看。
- 隔离验证时，可以在目标机临时启动一个只绑定回环地址的监听器。同端口的本机 TCP 检查应成功，另一台机器经私网地址检查应失败。用临时配置和状态目录保存两份证据，演练结束后停止临时监听器。

## 安装或更新 macOS 常驻巡检

在目标 Mac 上准备 Node.js 24 或更新版本和已安装的 `ioa` 命令，再用普通登录用户运行下面的命令。源码 checkout 也可通过 `node src/cli.ts` 运行相同子命令。首次部署和更新使用同一个入口。

```sh
ioa deploy --config "$ioa_config" --probe
ioa status --runtime
```

`deploy` 会检查配置、准备状态和日志目录，从随仓库提供的 [LaunchAgent 模板](../deploy/com.intelligent-operations.watch.plist.example) 安装用户级服务，并核对新进程加载的配置。它将代码和候选配置复制到状态目录的 `deployments/`，这样修改候选文件或切换 Git 分支也不会改变正在运行的版本。更新时先停止旧 IOA，再启动新版本。若未能启动或确认新配置，部署程序尝试还原原先的 plist 和加载状态。首次部署原来没有 plist 时，回退会移除已安装的新 plist。回退也失败时，程序抛出 `AggregateError` 并报告保留的快照目录；操作者需核对实际加载的服务、plist 和快照配置。成功时保留本次快照，原有 plist 存在时才会备份 `previous-watch.plist`。

`--probe` 是可选的只读预检，任一目标试探失败都会阻止本次切换。配置本来就包含暂时离线的目标时，可先运行 `validate` 检查结构，再用不带 `--probe` 的 `deploy` 上线。上线确认表示守护进程加载了快照，各目标的最新健康结果请用 `status --config <path>` 查看。如果配置包含恢复授权，部署前应审阅动作路径。撤权切换前须先收敛使用旧配置的处置，详见 [CLI 配置选择](./cli-design.md#配置选择)。

部署和查询使用相同的 `IOA_STATE_DIR`。常驻入口目前使用 macOS 的 `launchd`。首次接管手工部署时，原 LaunchAgent 需在标准路径，以 `cli.ts watch` 或 `cli.js watch` 启动并使用绝对配置路径。先复制原配置，再编辑候选文件和部署。原服务如果用过 `--target`，部署后将巡检候选配置里的全部目标，需要保留范围时请从候选文件中选好目标。

部署有两把锁。`~/Library/LaunchAgents/com.intelligent-operations.watch.plist.deploy.lock` 串行化同一 plist 的更新，记录部署 PID 和开始时间。`$IOA_STATE_DIR/watch/deployment.lock` 标记该状态目录正在切换，存在时 CLI 拒绝自动选择配置。强制中断后，先核对在途部署进程、实际加载状态、plist 和 Watch 快照；确认部署已退出、现场已交接后，再处理残留文件。

`status --config <path>` 用这次读取的磁盘配置列出目标，并按目标名称关联该状态目录中的巡检记录。查询线上部署时，`status` 可自动选择唯一可确认的活跃配置，`status --runtime` 显示巡检进程及其启动配置。准备预授权恢复时，参阅[受控恢复执行器](recovery-executor.md)。

### 停止或移除常驻巡检

需要停止当前登录会话中的巡检时，明确卸载 LaunchAgent：

```sh
launchctl bootout "gui/$(id -u)/com.intelligent-operations.watch"
```

若以后也不再随登录加载，停止后移除 `~/Library/LaunchAgents/com.intelligent-operations.watch.plist`。配置、事故记录和 `IOA_STATE_DIR/deployments/` 中的快照由运维者单独保留或清理。npm 安装、升级和卸载只管理命令行软件，已部署快照的运行和存储独立管理。

## 读、测、写单元样板

现有 `targets.json` 仍通过同一巡检入口执行。下面的接口用于在代码内独立验证单元。

| 单元 | 输入和检查 | 输出 |
|---|---|---|
| HTTP 读 `readHttpEvidence` | HTTP(S) 地址、GET 或 HEAD、超时。GET 可指定在哪个状态码读取正文，正文最多 64 KiB | 状态码、取证时间、耗时和本轮证据。无法取得响应时记录观测失败 |
| HTTP 测 `testHttpEvidence` | HTTP 证据、期望状态码及可选 JSON 字段条件，或 `"response-received"` | 可用同一份响应分别判断健康条件和是否收到 HTTP 响应 |
| TCP 读 `readTcpEvidence` | 地址、端口、超时、可选取消信号 | 握手成功、拒绝、超时、其他连接失败或未能观测 |
| TCP 测 `testTcpEvidence` | TCP 连接事实 | 握手成功判为通过，已观测到的连接失败判为失败，未能观测判为无法判定 |
| 进程读 `readLaunchdEvidence` | 服务标签、可选域、超时和可选取消信号 | 读取指定服务的状态和 PID，区分服务未找到与观测失败 |
| 进程测 `testLaunchdEvidence` | launchd 事实、是否要求服务正在运行 | 同一份事实可以分别用于判断服务已加载和服务正在运行 |
| 网卡读 `readInterfaceEvidence` / 测 `testInterfaceEvidence` | 接口名与超时，判据可要求 IPv4 | 区分接口缺失、已取得状态和无法观测，可复用同一份事实判断就绪条件 |
| 重启写 `executeRestartAction` | 目标名称、显式授权、绝对可执行路径、参数数组和超时。执行前重新校验 | 执行结果、时间及是否未启动或结果未知。业务恢复由独立探针复查 |

每份 Read 事实带有取证 ID、能力类型、目标、观察来源和采样时间。来源 `local` 表示由当前进程发起观测。HTTP 目标是请求方法和 URL 的摘要，计算时移除凭据与片段。Test 仅消费事实，并用 `evidenceId` 关联原始事实。三态 `healthy`、`unhealthy` 和 `indeterminate` 分别表示满足该判据、不满足该判据和证据不足。现有巡检只记录归约后的探针结果，原始事实在进程内使用。

独立 Read 会在 I/O 前校验参数。Test 拒绝格式错误的事实或条件。缺少判定所需证据时，例如指定了 JSON 判据而本轮只读了状态码，结果为无法判定。独立 Read 已取消时跳过 I/O。巡检和恢复使用的 `probe()` 仍保留已有的有界最终观测，直接传入非法 TCP 端点时仍返回无法判定。

已收到状态码时，正文超时或读取取消会作为正文证据的一部分保留。只检查状态码的判据仍可得出结果，要求正文的判据才会使用这条失败证据。

`launchctl print` 成功时，`requireRunning: false` 的加载检查通过。若要求服务正在运行但未取得状态和 PID，结果为无法判定。

## 单次只读诊断

```sh
node src/cli.ts diagnose --config config/targets.example.json --target demo-http
```

`diagnose` 接受使用字面回环 IP 的 HTTP(S) 目标（IPv4 `127.0.0.0/8` 或 IPv6 `::1`）。它先按登记条件判定 HTTP 健康。健康时直接结束。否则用同一份证据判定是否收到 HTTP 响应。只有未观测到响应且配置中恰有一个 IP 和端口都匹配的 TCP 目标时，才补查该监听端口。TCP 结果单独报告，目标健康结论始终来自 HTTP 健康判据。Node 的环境代理模式启用时，命令以 `proxy-enabled` 停止，避免回环请求经代理转发。

`diagnose` 也接受 macOS 上已登记的 `kind: "launchd"` 目标。`requireRunning: false` 时只判定是否加载。默认先判定是否运行，未能确认运行时再用同一份事实判定是否加载。加载通过时仍保留原有运行判定。

两种诊断共用执行循环。策略根据当前目标、可用能力与证据摘要提出下一步；执行循环校验已登记的能力和所需事实，再执行并留下证据关联。一次运行最多 5 步，总限时 15 秒，每次读取仍受各自配置的超时限制。`SIGINT` 和 `SIGTERM` 会取消本次运行。JSON 报告记录每步选择依据、判定、证据 ID 和停止原因。原始响应、请求地址和底层错误留在进程内。命令只向 stdout 输出报告，不创建巡检状态或执行恢复动作。

诊断退出码 `0` 表示目标通过配置的判据，`1` 表示目标未通过，`2` 表示无法判定、取消、达到总限时或缺少有效目标。取消或总超时前已取得的判定仍保留在报告中。

### 声明式业务诊断

在现有目标文件中增加可选的 `businesses`。每项检查引用 `targets` 中已登记的目标，引用范围即本次诊断允许使用的能力范围。下面两个业务共用同一执行机制，分别要求服务已运行且通过 HTTP 健康检查，或服务已运行且 TCP 可连接。示例假设已登记 `app-job`、`app-http` 和 `app-port` 三个目标。

```json
{
  "businesses": [
    {
      "name": "application-health",
      "mode": "all",
      "checks": [
        { "id": "job", "target": "app-job", "test": "launchd-running" },
        { "id": "ready", "target": "app-http", "test": "http-health" }
      ]
    },
    {
      "name": "application-listener",
      "mode": "all",
      "checks": [
        { "id": "job", "target": "app-job", "test": "launchd-running" },
        { "id": "listener", "target": "app-port", "test": "tcp-connect" }
      ]
    }
  ]
}
```

```sh
node src/cli.ts diagnose --config config/targets.json --business application-health
```

- 每个业务声明包含 1–8 项具名判据，使用 `all` 或 `any`。用 `ioa tools --json` 查看已登记的 Test、各自依赖的 Read 及适用的探针类型。网卡判据 `interface-ready` 的配置见上文 Interface 示例。判据必须与目标的探针类型匹配。HTTP 和 TCP 仅接受字面回环地址，HTTP 沿用环境代理限制。
- 程序优先使用已采集的事实。需要新事实时按检查 ID 确定顺序。同一登记目标每轮最多读取一次，多个 Test 可关联同一个证据 ID。HTTP 正文只在同一目标绑定了需要 JSON 判定的 `http-health` 时读取。只读诊断中，`all` 遇到明确失败、`any` 遇到明确通过就结束。启用 Write 的业务处置在总体异常后，仍可能补查尚未评估的 `write.when`。
- JSON 报告用 `not-evaluated` 表示尚未执行的判据，已执行但无法判定时使用 `indeterminate`。每轮总限时为 15 秒，最多执行检查数两倍的 Read 和 Test。配置在任何探测前校验，现有巡检、恢复和 `diagnose --target` 继续使用各自入口。
- `all` 遇到明确失败时，报告 `verdict: unhealthy`、`stopReason: policy-stopped` 和 `policyReason: combination-decided`，退出码为 `1`。这表示诊断已正常完成并得出业务异常结论。
