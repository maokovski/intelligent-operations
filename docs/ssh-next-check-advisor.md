# 用本地模型建议 SSH 诊断的下一项检查

从两端运行 `ssh-observe`，再用 `diagnose-ssh` 汇总为一份报告。报告中的 `nextChecks` 是由确定性诊断列出的只读候选。生成报告后，可以手动让本地 Ollama 选其中一项。

```sh
node src/advise-ssh.ts --report "$HOME/.config/ioa/ssh-report.json"
```

使用可信的本机 Ollama 实例，预先配置为[本地模式](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features)，并安装 GGUF 模型。默认模型为 `qwen3.5:4b-q4_K_M`，端口为 `11434`。可以用 `--model <local-tag>` 或 `--port <n>` 选择另一个本机实例。程序只和 `127.0.0.1` 通信。服务须提供 `GET /api/status` 并明确报告 `cloud.disabled: true`。确认后用 `/api/show` 检查模型元数据，再把脱敏后的观察状态与候选 ID 交给 `/api/chat`。两次模型请求都附加 Ollama 的 `:local` 源限定。若共享服务仍开启云功能，可按下述 C0 方式另启隔离实例。

如果输出 `decision: "check"`，读取 `check.id` 和 `check.observer`，切到对应观察端，用本地受信配置运行 `ssh-observe --check <id>`，再把新证据汇入报告。`peer` 是发起 SSH 的一端，`target` 是被访问的一端。TCP 握手的证据只覆盖端口可达性。

如果输出 `decision: "stop"`，查看 `reason`。已可达、没有候选项或模型选择停手时结束该轮。报告过期时重新运行确定性诊断。模型未安装、超时、本地模式无法确认、远程模型元数据或输出无法校验时，退出码为 `1`，原报告和候选项仍可用于人工决定。输入文件或参数无效时退出码为 `2`。

模型输入只有固定观察 ID、观察端、探针类型、三态结果及证据时效。模型输出经程序校验，只有当前候选 ID 或停手会被接受。模型选择是建议，由操作者执行下一项检查。每次调用独立处理，`watch` 巡检继续走确定性逻辑。

Ollama 状态检查、模型元数据和推理共用一个总超时，默认 45 秒，可用 `--timeout <ms>` 调整，上限 60 秒。模型按 Ollama 实例原有策略驻留，命令不覆盖 `keep_alive`。若要单独测量驻留和卸载，请使用隔离的测试实例，参见 [C0 本地模型隔离实测](phase2-pilot.md)。
