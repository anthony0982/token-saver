# token-saver

让 VS Code 里的 AI agent 少吃 token：把大体量的工具输出（命令输出、大文件、日志、diff）挡在上下文之外，只把有用的那一小部分交给模型，完整内容存进本机索引，随时可以再查。

- **本地运行，零依赖**：只需要 Node.js，数据存在 `~/.token-saver`，不联网。
- **用户级安装，所有项目自动生效**：配置写在用户目录，不需要每个项目单独设置；每个项目的索引彼此独立。
- **小输出零损耗**：4 KB 以内的输出原样返回，不加任何包装。
- **中文可检索**：中日韩文本按二元组切分建索引，标识符按驼峰/下划线拆分。

思路参考了 [context-mode](https://github.com/mksglu/context-mode)（沙箱执行 + 本地索引 + hook 拦截），代码为独立实现。

## 安装

需要 Node.js 22.13 或更高版本。

```sh
git clone https://github.com/anthony0982/token-saver.git
cd token-saver
npm link            # 提供 token-saver 命令
token-saver setup   # 写入用户级配置
```

然后重启 VS Code（或新开一个会话），运行 `token-saver doctor` 检查。

`setup` 写入的内容（都在用户目录，改动前会备份到 `~/.token-saver/backups`）：

| 文件 | 作用 |
|---|---|
| VS Code 用户目录下的 `mcp.json` | 注册 `token-saver` MCP server（保留其他 server） |
| `~/.copilot/hooks/token-saver-vscode.json`、`token-saver.json` | PreToolUse hook，分别是 VS Code 和 Copilot CLI 的格式 |
| `~/.copilot/instructions/token-saver.instructions.md` | 对所有文件生效的一段使用指引 |

卸载：`token-saver setup --remove`（保留 `~/.token-saver` 里的数据），再 `npm unlink -g token-saver`。

## 工作方式

三层配合，任何一层单独也能起作用：

1. **工具**（MCP server）——模型用它们代替“把原始输出整段读进来”。
2. **指引**（instructions 文件 + server 自带的说明）——让模型把这些工具当作“查看类操作”的默认选择，而不是先猜输出大不大。
3. **hook**（PreToolUse）——兜底：模型要整段读取超过 16 KB 的文件，或直接 `cat` 这样的文件时，拒绝这次调用并给出应改用的 token-saver 调用。带行号范围的读取、经过管道过滤的命令、小文件都直接放行。

### 工具

| 工具 | 行为 |
|---|---|
| `ts_run` | 在项目目录运行代码（shell / python / javascript）。输出 ≤ 4 KB 原样返回；更长则入库，只返回与 `intent` 匹配的片段，没给 `intent` 就返回开头和结尾。`file` 会以 `$TS_FILE` 传给代码。 |
| `ts_read` | 读文件。≤ 16 KB 原样返回；更大则返回带行号的大纲，或与 `query` 匹配的片段，或精确的 `start_line`..`end_line`。 |
| `ts_search` | 检索本项目里 `ts_run` / `ts_read` 之前存下的内容，一次可带多个查询。 |
| `ts_stats` | 报告本项目挡在上下文之外的字节数。 |

最省的用法始终是**让代码只打印答案**（例如 `git log -5 --shortstat` 而不是 `git log -p -5`）。`intent` 是关键词检索，适合“在一大堆输出里找某件事”，不适合“总结这一大堆输出”。

### 项目目录怎么确定

依次取：`--workspace-folder` 参数 → 客户端提供的 MCP roots → server 进程的当前目录。不同宿主提供的信息不一样（VS Code 自带的 MCP 宿主提供 roots，Copilot SDK agent host 只提供当前目录），所以任何一项缺失都不会报错。

## 实测

在一个真实的多仓库工作区上跑了 10 个任务，对比“原始命令输出整段进上下文”和“走 token-saver”。两边都计入了模型需要写出的部分（命令本身或工具参数）。token 用 o200k_base 计数，与你实际使用的模型的分词器会有出入。

| 任务 | 原始 token | token-saver | 节省 |
|---|---:|---:|---:|
| 读 212 KB 的源文件，了解结构 | 39,039 | 782 | 98.0% |
| `git log --stat -40`，找某一类改动 | 10,879 | 682 | 93.7% |
| 从 164 KB 的 lock 文件里查几个依赖的版本 | 66,437 | 255 | 99.6% |
| 列出一个仓库的全部文件，统计构成 | 35,167 | 300 | 99.1% |
| 从 26 份文档（271 KB）里查两个问题 | 70,530 | 2,050 | 97.1% |
| 全仓库 grep 一个词，按文件统计 | 22,667 | 178 | 99.2% |
| `git log -p -5`，问“改了什么” ※ | 56,980 | 662 | 98.8% |
| 依赖树里找多版本的包 | 9,192 | 445 | 95.2% |
| 小输出：`git status` + 最近 5 条提交 | 123 | 130 | −5.7% |
| 小输出：三条命令，共 4 KB | 1,135 | 1,142 | −0.6% |
| **合计** | **312,149** | **6,626** | **97.9%** |

怎么读这张表：

- **这是上限，不是日常平均。** 基线是“不加任何克制地把原始输出读进来”。一个本来就会用 grep 和行号范围的 agent，基线没这么高，能省的也就没这么多。
- **※ 那一行的返回里没有答案。** 对 232 KB 的 diff 用一句自然语言做关键词过滤，拿回来的是不相关的代码行。正确做法是让代码直接打印答案：`git log -5 --shortstat` 只有 708 字节，五个提交齐全。
- **小输出没有收益**，也基本没有损耗：输出是原样返回的，差的那几个 token 是工具调用的封装。
- **固定开销**：四个工具的定义约 385 token，每次请求都会带上（通常会被缓存）；指引文件约 190 token（按 4 字节一个 token 估算）。

### 模型会不会主动用

在三个没有做过任何项目级配置的项目里各开一个新会话，给普通的只读分析任务，提示里不提 token-saver：

| 项目 | 模型的工具调用 | token-saver 记录 |
|---|---|---|
| 有 58 KB 源文件的 git 仓库 | 全部走 `ts_read` / `ts_run` | 125.5 KB → 15.1 KB |
| 有 42 KB 源文件的 git 仓库 | 全部走 `ts_read` / `ts_run` | 97.0 KB → 16.9 KB |
| 最大源文件不到 10 KB 的小项目 | 8 次走 token-saver，1 次原生 `grep` | 34.7 KB → 25.5 KB |

小项目里没什么可省的：内容本来就短，都是原样返回。每个会话还要多一次加载工具的调用。样本只有三个会话、同一个模型，不能当作保证。

自己跑：

```sh
node bench/bench.mjs bench/tasks.example.json --cwd <某个 git 仓库>
```

## 报告

```sh
token-saver report            # http://localhost:4777/
token-saver report --port 5000
```

一个本机网页，显示每个项目省下了多少 token 和多少钱：总量、今天的量、挡掉比例、各工具调用次数、最近 14 天的每日趋势。页面开着的时候每 2 秒读一次各项目的记录并推送变化，不用刷新。

- 只监听 `127.0.0.1`，并拒绝 Host 不是 localhost 的请求。
- token 数是估算：按每 4 字节 1 个 token 折算，实际比例随模型和内容变化。
- “省下”的含义与 `ts_stats` 相同：原始输出（整段命令输出、整个文件）减去实际返回给模型的部分；按行读取和检索不计入。
- 命令退出后页面即停止更新；需要常驻的话自行用 launchd / systemd 等托管。

### 金额

```sh
token-saver price 10 USD     # 每百万个进入上下文的 token 的价格
token-saver price            # 查看当前设置
```

设置单价后，报告会显示省下的钱：省下的 token × 单价。没有设置时只显示 token，不显示金额——价格随模型和套餐变化，工具不替你猜。

- **单价填什么**：一个新 token 进入上下文时的价格。用支持提示缓存的模型时，新内容按“缓存写入”计费，就填这个价；没有缓存写入价的模型填输入价。GitHub Copilot 的价格见[官方定价页](https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing)。
- **偏保守**：每个 token 只算一次。实际上它留在上下文里，之后每一轮对话还会按“缓存读取”价再计一次，这部分没有算进去。
- **只有一个单价**：记录里没有每次调用用的是哪个模型，所以混用不同价格的模型时，金额只是按你填的那个价估算。

## 覆盖范围和局限

- **只对 agent 的工具调用起作用。** 行内补全、不调用工具的普通问答不经过它；它也压缩不了对话历史和系统提示词——VS Code 没有开放拦截模型请求本身的入口。
- **模型可以不听。** 工具和指引只是让省 token 的路径最好走；hook 是唯一的强制手段，而它只拦“整段读大文件”这一类最明确的情况。
- **hook 是否被宿主实际执行，取决于宿主。** `token-saver doctor` 的最后两行如实报告“是否有宿主启动过 server”和“是否有宿主执行过 hook”，自检不会让这两行变绿。
- **不是安全沙箱。** `ts_run` 的代码以你的用户权限运行，和终端工具一样。
- **`mcp.json` 含注释时不会自动改写**，`setup` 会停下并打印需要手工加入的条目。
- 只在 macOS + Node 25 上测试过；Windows 未测试。

## 开发

```sh
npm test
```
