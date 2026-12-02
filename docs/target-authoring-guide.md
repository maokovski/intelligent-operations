# 配置监控目标

把配置放在仓库外的 JSON 文件里。每个目标需要唯一的 `name` 和一个 `probe`。`intervalMs` 默认 30 秒，`timeoutMs` 默认 3 秒，配置值用毫秒填写。首次试跑使用 `"policy": {"handler": "observe"}`，并省略 `recovery`。

## 选择探针

| 类型 | 必填字段 | 健康证据和边界 |
|---|---|---|
| `http` | `url` | `GET` 或 `HEAD` 返回预期状态码，默认 200。使用服务的健康端点检查应用响应。省略 `kind` 时按 HTTP 处理 |
| `tcp` | `host`、`port` | 从运行 IOA 的机器成功建立 TCP 连接。可用于 SSH 或代理监听端口，可用性结论限于 TCP 连接 |
| `launchd` | `label` | macOS 上指定服务已加载，默认还要求运行。需要时填写 `domain`，可用 `gui/<uid>`、`user/<uid>` 或 `system`。系统服务的业务可用性需另测 |
| `interface` | `interface` | macOS 网卡已启用且链路就绪。设 `requireIpv4: true` 可同时检查 IPv4，外部连通性需另测 |
| `dns` | `hostname` | 本机系统解析器返回记录，可用 `family` 指定 4 或 6。解析成功后仍需另测服务连接 |
| `command` | `argv` | 当前仅允许 `["/usr/sbin/scutil", "--dns"]`。可以设 `expectedExitCode` 和 `matchStdout`，用于检查本机 DNS 配置。其他命令不能直接作为探针 |

工具无法启动或输出证据不足时，探针会报告 `indeterminate`。依赖目标异常或无法判定时，IOA 会暂缓对子目标的处置。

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

确认后可使用 [LaunchAgent 模板](../deploy/com.intelligent-operations.watch.plist.example)。填写 Node、CLI、配置文件和状态目录的绝对路径，提前创建日志目录。部署和查询使用相同的 `IOA_STATE_DIR`。更新配置后重启对应的 IOA 守护进程，运行中的实例在启动时读取配置。

`status --config <path>` 用这次读取的磁盘配置列出目标，并按目标名称关联该状态目录中的巡检记录。改过配置后，记录可能来自上次启动时的配置。查询线上部署时，先在 LaunchAgent 的启动参数里核对实际配置路径。准备预授权恢复时，参阅[受控恢复执行器](recovery-executor.md)。
