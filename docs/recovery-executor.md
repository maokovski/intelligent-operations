# 受控恢复执行器

## 执行与授权

预授权的 `restart` 由受信配置中 `allowed: true`、绝对路径 `executable` 和字符串数组 `args` 固定。每个参数都按字面量传递，包括空字符串、空格和 shell 元字符。配置加载和启动前均验证动作，进程通过 `shell: false` 启动。Supervisor 将恢复处理器的执行请求绑定到原目标及预授权动作。

命令按已选配置执行。撤销目标授权前，须先处理持有旧配置的在途处置，操作边界见 [CLI 配置选择](./cli-design.md#配置选择)。

每轮恢复最多接受一次通过授权的执行请求。处理器返回后，执行回调失效。目标锁会持有到已启动的动作结束。

超时或取消时，执行器先向进程组发 `SIGTERM`，必要时再发 `SIGKILL`。强杀后的等待有上限，达到上限时会关闭仍然打开的输出管道。服务是否恢复由独立健康探针确认。

业务入口 `handle --business` 的 `write.when` 绑定到同一写目标的一项检查。业务和该检查均明确失败时，Runtime 才请求写入。Supervisor 在锁内重新取证、确认前置条件。动作后，目标的独立复查决定目标事故能否结案。业务报告还要结合新采集的业务证据确认恢复。[业务恢复配置与报告](./target-authoring-guide.md#单次业务恢复)

## 输出和判定

| 情况 | 执行结果 |
|---|---|
| 自然退出 | 保留实际退出码。非零退出码表示执行失败 |
| 输出超过记录上限 | 每个输出流保留前 64 KiB，继续读取并丢弃后续数据，标记 `outputTruncated: true`。执行成败仍由实际退出结果决定 |
| 启动后超时、取消或被信号终止 | 记录原因与未知执行结果，独立复查目标，并以 `actionReviewRequiredAt` 保留跨轮写保护 |
| 启动前已取消 | 跳过执行，记录 `skipped: true` |
| 确认进程未启动 | 记为 `notStarted: true`，保留错误，同一事故中的同一启动错误只写一次。该轮不消耗动作预算或新增冷却 |

## 兼容性和回退

- 已启用的旧 `recovery.command` 会导致配置校验失败。删除 `command`，填入固定的 `executable` 和 `args`，再运行 `node src/cli.ts validate --config <path>`。旧命令涉及管道、重定向或变量展开时，请人工迁移到受信的专用脚本，并配置该脚本的绝对路径及固定参数。
- 迁移前也可以设置 `allowed: false`。旧禁用配置继续可读，加载时丢弃旧字符串命令。示例配置默认禁用恢复。
- `outputTruncated` 是可选的事故审计字段，历史 JSONL 继续可读。回退版本时一并恢复与上一版匹配的受信配置，并保留事故记录。

[Issue #18](https://github.com/maokovski/intelligent-operations/issues/18) · [Issue #20](https://github.com/maokovski/intelligent-operations/issues/20)
