# dsh-fs-observe-bridge

让 bash 里「已经把文件内容打出来了」的读操作，也被记进 DSH（DeepSeek Harness）的文件观察账本。

## 解决什么问题

读一个文件有两条路，但只有一条会留痕：

- 用 `read` 工具 → 记一条 observation，之后 `edit` / `write` 检查的就是它；
- 用 bash 打印同一个文件（`sed -n 88,92p`、`cat`、`head`）→ **什么都不记**，于是紧接着的 `edit` 失败并报 `file has not been read`，白付一次多余的 `read` 往返。

本插件监听 `tools/post-execute`：当一次成功的 bash 调用**确实显示了某个文件**时，发出与 `read` 工具同款的 `fs/observed` 事件，内置的 `fs-observation-policy` 本来就消费这个事件，不需要任何改动。

## 特性

- **保守解析**：只桥接一种窄而明确的命令形状——可选的单个 `cd <dir> &&` 前缀，加一条管道，且第一段是已知的读取器。出现 `;`、第二个 `&&`、命令替换、heredoc、或除 `/dev/null` 以外的输出重定向，一律忽略。**漏记一次没有代价（只是维持原来的失败），误记一次才是真正的 bug。**
- **只认会暴露内容的读取器**：`cat` / `nl` / `head` / `tail` / `sed` / `awk` / `less` / `more` / `bat`。`grep -l`、`ls`、`find`、`wc`、`test` 不显示内容，永远不会被桥接。
- **版本号取自 `ctx.fs.stat`**，和 `read` 工具走的是同一个调用，所以桥接出来的观察记录和真实读到的无法区分。如果 bash 之后文件变了，记下的版本已经过期，后面的 `edit` 会照常报 `FS_STALE_VERSION` —— 与「先读、外部改动、再编辑」的结果一致。
- **全路径 fail-open**：监听器里任何一次抛出都会把成功的 bash 结果变成错误，所以整段都包了 try/catch。

## 已知取舍（直说）

窗口读（`sed -n 88,92p`）只揭示了文件的一部分，账本却把整个文件标成「已观察」。想要最严格的策略语义，把 `wholeFileOnly` 设为 `true`，这样只桥接整文件读取器（`cat` / `nl` / `bat`）。

## 要求

- Node.js `>=22.13.0`。
- DSH（DeepSeek Harness）`>=0.2.1-rc.3 <0.3.0 || >=0.3.0-rc.1 <0.4.0`（已在 `0.3.0-rc.3` 一次性 Profile 完成安装、启动、卸载与基线恢复验证）。

## 安装

插件是「本地目录 bundle」，克隆到任意位置后安装：

```bash
git clone https://github.com/Lqg97/dsh-fs-observe-bridge.git
```

在 DSH 里打开 **插件管理 → 安装本地目录**，选择克隆后的目录；或让 agent 调用插件管理器的 `install_bundle`，target 填该目录的绝对路径。

安装后重启 DSH。插件本身没有设置页。

## 配置

配置项写在 [`cordis.patch.yml`](cordis.patch.yml) 的 `config` 里：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用桥接 |
| `wholeFileOnly` | `false` | 只桥接整文件读取器（`cat` / `nl` / `bat`） |
| `excludeSuffixes` | 见下 | 命中这些后缀的文件不桥接（二进制/不透明格式） |

`cordis.patch.yml` 里给出的默认排除列表是 `.png .jpg .jpeg .gif .pdf .zip .gz .zst .bin .so .dylib .a .o`；不写该项时插件内置一份更全的默认值（额外含 `.webp .ico .tar .class`）。这是刻意设计的：**没配 config 的挂载也不能去桥接二进制文件**。

## 实现

- **Host 半边** [`index.js`](index.js)：`inject: ['fs', 'workingDirectory']`。服务按调用解析而非 apply 时解析，因此不受 bundle 加载顺序影响。
- 解析器 [`parseReads`](index.js) 是纯函数并已导出，可以单独测；引号感知的管道切分与 argv 切分，`sed -i` / `awk` 的程序操作数不作为文件，`tail -f` 被排除。
- 相对路径按 `cd` 目标或 agent 的工作目录解析，绝对路径直接使用。
- **加载可诊断**：加载/apply/桥接结果都会往 `$DSH_HOME/plugin-boot.log` 追加标记（`BRIDGED n file(s)`），用来区分「没加载」「加载了但没生效」「生效了几次」。
- 不替换任何内置行、不直接读写磁盘、不注册工具。

## 已知边界

- **只桥接 bash**：其它工具打印文件内容不在覆盖范围内。
- **不做内容比对**：只按文件版本记账，不检查 bash 实际显示了文件的哪一段。
- **复合命令一律放弃**：`a && b`、带 `;` 的链式命令、命令替换，全部按「不属于可信任的读」处理。
- **依赖上游事件契约**：桥接的是 `fs/observed`，内置 `fs-observation-policy` 改成不消费它时，本插件就只会留下日志。

## 项目结构

```text
dsh-fs-observe-bridge/
├── index.js            # 命令解析 + fs/observed 桥接
├── cordis.patch.yml    # bundle 插入的插件行与配置
├── package.json        # dsh.bundle 清单
└── test/smoke.mjs
```

## 测试

```bash
node test/smoke.mjs
```

用假 cordis context 跑，不启动 profile。覆盖：事件名正确、版本号来自 stat、exec 作为 actor 传入、`sed -i` 不发出、失败的 bash 不发出、非 bash 工具不发出、未知文件不发出、被排除后缀不发出、`enabled: false` 不注册监听器、`fs` 抛错不冒泡。测试不需要网络，也不依赖仓库外的任何路径。

## License

[MIT](LICENSE)
