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

### 按需诊断两端的 SSH 连通性

发生故障时，在两端分别采样，再把脱敏文件拿到同一台机器汇总。用同一个新 UUID 标记一次诊断，并确保两端时钟同步。对端检查拒绝显式回环和未指定地址。操作者负责核对机器、主机名解析、端口与本机配置，也负责确认文件中的观察角色。

```sh
# 在发起诊断的一端生成一次，将同一个值带到另一端。
case_id=$(node -e 'console.log(require("node:crypto").randomUUID())')

# 在观察机上，例如 MBP。使用上节的对端 TCP 配置。
node src/cli.ts ssh-observe --case "$case_id" --check peer-ssh-tcp \
  --config "$peer_config" --target peer-ssh-tcp > peer.json
```

如果对端握手失败，可在目标机（例如 Mini）执行报告给出的候选检查。用本机配置分别定义一个指向同一服务端口的回环 TCP 探针（`127.0.0.1` 或 `::1`），以及一个要求运行的 Tailnet 服务 `launchd` 探针。下面的目标名称对应本机配置中的条目。

```sh
node src/cli.ts ssh-observe --case "$case_id" --check local-ssh-tcp \
  --config "$local_config" --target local-ssh-tcp > local.json
node src/cli.ts ssh-observe --case "$case_id" --check local-tailnet-service \
  --config "$local_config" --target local-tailnet-service > tailnet.json
```

通过已有可信渠道传递实际生成的文件。诊断时只附上已有证据，可随时加入一项新采样重新汇总。同一检查只接受一份证据。同一诊断的配置或对象换了之后，请生成新的 UUID 重新采样。

```sh
node src/cli.ts diagnose-ssh --evidence peer.json --evidence local.json --evidence tailnet.json
```

- `verdict` 表示对端的 TCP 握手结果。缺失、超过五分钟的样本或时间戳在未来时，结果为 `indeterminate`，`nextChecks` 会建议重新从对端采样。观察机睡眠或暂时无法接触时，可以先汇总已有文件。
- 对端握手失败后，`nextChecks` 会列出缺少可判定结果的本机检查。回环端口和 Tailnet 进程状态帮助缩小范围。故障根因、SSH 主机身份与登录仍需要额外证据验证。
- 两个子命令成功输出 JSON 时均返回退出码 0，包括失败或未知的观测。操作错误返回非零。文件和报告仅包含固定标识、时间与观测结果，报告省略诊断 UUID。命令按次执行，可将文件放在仓库外的临时目录。

## 安装或更新 macOS 常驻巡检

在目标 Mac 上准备 Node.js 24 或更新版本和一份 IOA 源码，再用普通登录用户运行下面的命令。首次安装和更新使用同一个入口。把端口、主机名、网卡名及服务标签改成目标机实际使用的值。

```sh
node src/cli.ts deploy --config "$ioa_config" --probe
node src/cli.ts status --runtime
```

`deploy` 会检查配置、准备状态和日志目录，从随仓库提供的 [LaunchAgent 模板](../deploy/com.intelligent-operations.watch.plist.example) 安装用户级服务，并核对新进程加载的配置。它将代码和候选配置复制到状态目录的 `deployments/`，这样修改候选文件或切换 Git 分支也不会改变正在运行的版本。更新时先停止旧 IOA，再启动新版本。若未能启动或确认新配置，恢复旧 LaunchAgent 和原先的加载状态。成功的部署会保留本次快照和上一份 LaunchAgent。

`--probe` 是可选的只读预检，任一目标试探失败都会阻止本次切换。配置本来就包含暂时离线的目标时，可先运行 `validate` 检查结构，再用不带 `--probe` 的 `deploy` 上线。上线确认表示守护进程加载了快照，各目标的最新健康结果请用 `status --config <path>` 查看。如果配置包含恢复授权，部署前应审阅配置及目标机上的动作路径。

部署和查询使用相同的 `IOA_STATE_DIR`。常驻入口目前使用 macOS 的 `launchd`。首次接管手工部署时，原 LaunchAgent 需在标准路径，以 `cli.ts watch` 启动并使用绝对配置路径。先复制原配置，再编辑候选文件和部署。原服务如果用过 `--target`，部署后将巡检候选配置里的全部目标，需要保留范围时请从候选文件中选好目标。

强制中断后，如有残留锁，先用锁中的 PID、时间和当前 LaunchAgent 状态核对是否还有部署在运行。锁路径为 `~/Library/LaunchAgents/com.intelligent-operations.watch.plist.deploy.lock`，同目录的暂存文件匹配 `com.intelligent-operations.watch.plist.<uuid>.tmp`。

`status --config <path>` 用这次读取的磁盘配置列出目标，并按目标名称关联该状态目录中的巡检记录。查询线上部署时，可以从 `status --runtime` 取得服务实际加载的配置路径，再用该路径查询健康状态。准备预授权恢复时，参阅[受控恢复执行器](recovery-executor.md)。

## 读、测、写单元样板

现有 `targets.json` 仍通过同一巡检入口执行。下面的接口用于在代码内独立验证单元。

| 单元 | 输入和检查 | 输出 |
|---|---|---|
| HTTP 读 `readHttpEvidence` | HTTP(S) 地址、GET 或 HEAD、超时。GET 可指定在哪个状态码读取正文，正文最多 64 KiB | 状态码、取证时间、耗时和本轮证据。无法取得响应时记录观测失败 |
| HTTP 测 `testHttpEvidence` | 合法的 HTTP 证据、期望状态码及可选 JSON 字段条件 | 健康、异常或无法判定。结果可以记录，原始正文只在进程内传递 |
| 重启写 `executeRestartAction` | 目标名称、显式授权、绝对可执行路径、参数数组和超时。执行前重新校验 | 执行结果、时间及是否未启动或结果未知。业务恢复由独立探针复查 |

格式错误在单元入口拒绝。格式合法但缺少判定所需证据时，例如指定了 JSON 判据而本轮只读了状态码，结果为无法判定。

已收到状态码时，正文超时或读取取消会作为正文证据的一部分保留。只检查状态码的判据仍可得出结果，要求正文的判据才会使用这条失败证据。
