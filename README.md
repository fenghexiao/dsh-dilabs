# dsh-dilabs

面向 **DeepSeek Harness（DSH）** 的插件，对接 **「海豚大数据及人工智能实验室平台」**（Dolphin / DiLabs，<https://labs.wd.dilabs.cn>）。它把课程进度读取、选择题作答、Notebook 实验和命令行实验接进 DSH，用你自己的模型（BYOK）和平台真实反馈完成操作。

> 这不是“无条件刷满分”的脚本：模型答案不保证正确，平台不可用的实验不会被绕过，指导模式生成的报告也不会被冒充成真实实验通过记录。

## 功能

| 工具 | 作用 | 真实性边界 |
| --- | --- | --- |
| `dilabs_progress` | 动态发现账号当前有效实训营、课程、实验与进度；可只查一门课 | 只读 |
| `dilabs_assessments` | 列出当前账号可见的考试和作业 | 只读；列表为空只说明当前账号当时没有可见条目 |
| `dilabs_answer_quiz` | 用 BYOK 模型回答纯单选题/多选题/判断题，逐题校验并缓存，可提交后回读成绩 | 试卷含填空、编程、简答等任何其他题型时，在写入或提交前整体拒绝；答案正确率由模型决定 |
| `dilabs_solve` | 自动处理待做实验：Notebook 在真实 Jupyter kernel 中执行并按 traceback 修复；命令行实验经平台 Dolphin 终端网关在真实实验 VM 中执行并生成 DOCX 报告 | 只有全部单元/命令成功才提交成功结果；没有模型或关闭 VM 执行时只生成如实标注的指南报告 |

### Notebook：真实执行，按报错迭代

- `generationMode=auto|model|examples`：有 BYOK 模型时优先补全；也可只用教材示例填充。
- 空白格或“请在这里填写/请输入代码”等练习格，会结合相邻 Markdown、非空上下文交给模型；模型返回的代码在平台分配的 Jupyter kernel 中执行。
- 从真实 traceback 生成修复提示，在同一 kernel 保持状态重跑，最多 `maxFixRounds` 轮；每轮把 Notebook 保存回平台。
- 只有全部单元执行成功才创建并提交报告。仍有失败或未执行单元时，返回真实计数和错误，不把完成度写成 100%。

### 命令行实验：真实 VM 与指南报告明确区分

- **真实执行路径（默认优先）**：`vmExecution=true` 且有可用 BYOK 模型。读取指南后由模型生成严格 JSON 的 shell 计划；插件限制命令数、单步超时并过滤明显危险命令，然后经 Dolphin WebSocket 终端网关在真实隔离实验机执行。
- 每条命令返回真实退出码与 stdout/stderr；超时为 `124`。失败或超时会把真实输出反馈给模型，最多修复 `maxFixRounds` 轮。
- 只有所有计划命令成功，才生成含真实命令、退出码和输出的 DOCX，上传并回读进度。报告由内置 ZIP/XML 写入器生成，不依赖 Python `python-docx`。
- **指南报告路径**：没有模型、`vmExecution=false` 或显式选择时，仍可读取指南并上传 DOCX 登记。报告明确写明未在 VM 中独立执行命令。这只是如实的指南报告，**不代表真实实验完成或技能评测通过**。

## 安装

需要 DSH Desktop 或带插件管理能力的 DSH CLI、Node.js ≥ 20.3、Python 3。真实 Notebook/终端路径还需：

```sh
python -m pip install requests websocket-client
```

### 从 GitHub 安装

DSH Desktop 可在 **Plugins → Add plugin** 输入：

```text
github:fenghexiao/dsh-dilabs
```

DSH CLI 可安装到对应 profile（把 `web` 换成你的 profile）：

```sh
dsh plugin --profile web add github:fenghexiao/dsh-dilabs
```

安装后在 Plugins 中启用，按 DSH 提示重载/重启。只装插件不会自动带上账号 Cookie 或模型密钥，配置见下文。

### 本地开发

将本仓库克隆到工作区，然后在 DSH 中使用插件管理器的 `install_bundle` 指向该目录即可；修改源码后重新启用/重载使其生效。

## 配置

可在 DSH 插件配置中填写，也可用下方本地文件/环境变量。**不要把 Cookie、模型密钥提交进仓库。**

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `cookie` | 读取 `~/.dilabs/cookie.txt` | 海豚平台登录 Cookie（Secret） |
| `baseUrl` | `https://labs.wd.dilabs.cn` | 平台地址 |
| `trainingCampId` | `0` | `0` 自动选择账号当前未过期的进行中实训营；也可固定为数字 ID |
| `timeoutSec` | `180` | 平台 API 请求超时（秒） |
| `modelBaseUrl` | `https://api.openai.com/v1` | OpenAI 兼容 API 根地址，不含 `/chat/completions` |
| `modelName` | 空 | 模型标识 |
| `modelApiKey` | 空 | BYOK 密钥（Secret） |
| `generationMode` | `auto` | `auto` / `model` / `examples` |
| `maxFixRounds` | `2` | Notebook 或 VM 命令按真实错误修复的轮数（0–5） |
| `pythonExecutable` | `python` | 运行临时 worker 的 Python |
| `jupyterTimeoutSec` | `120` | 单轮 Notebook 执行超时 |
| `workerTimeoutSec` | `1800` | worker 子进程总超时 |
| `vmExecution` | `true` | 有模型时是否尝试真实 VM；`false` 走指南报告 |

模型配置也可通过 `~/.dilabs/model.json`（字段 `apiKey`、`model`、`baseUrl`）或环境变量 `DILABS_MODEL_API_KEY`、`DILABS_MODEL_NAME`、`DILABS_MODEL_BASE_URL` 提供。模型接口只需兼容 `POST {modelBaseUrl}/chat/completions`，使用 Bearer、`messages`、`temperature`、`max_tokens` 和 `stream:false`。

Cookie 会过期。失效时在本人已登录的浏览器会话中重新取得并更新 `~/.dilabs/cookie.txt` 或 DSH Secret；插件只把 Cookie 发往海豚平台，不写入仓库或日志，也不发给模型。

## 选择题作答流程

1. 使用账号同源接口读取试卷题目、选项和 `topic_type`。
2. 仅接受单选、多选、判断；答案值取接口 `options[].option`（如 A/B/C 或 T/F），不取选项正文。
3. 模型以 `temperature=0` 返回严格 JSON。逐题检查关联 id、选项存在性、单选/判断只能一项、多选无重复；格式不对最多重试 `maxAttempts` 次（上限 4）。
4. 校验通过后逐题缓存，再按考试或作业接口提交；`submit=false` 可用于只缓存。提交后尽量回读安全的成绩字段。
5. 任何非选择题都会使整张卷子在缓存和提交前被拒绝，避免把半张卷子盲目提交。正式考试是否消耗次数由平台规则决定，请自行确认。

## 隐私与安全

- Cookie、模型 API Key、学生报告、Notebook 输出、VM 输出、账号进度和截图都不应进入版本控制。`inventory.json`、`.env*`、日志与缓存已在默认忽略范围内。
- 模型输出是不可信输入。命令过滤只降低明显风险，**不是安全沙箱**；最终隔离边界是平台分配的实验 VM。
- 只对本人有权使用的账号和课程使用，遵守平台规则。不要绕过访问控制或拿它攻击其他站点。
- 详见 [SECURITY.md](SECURITY.md)。

## 测试与验证现状

- 单元/集成测试覆盖：Notebook 示例与错误提取、DOCX 真实执行记录、BYOK HTTP 请求、计划 JSON 与危险命令识别、worker 自检、动态营发现、过期营过滤、多营聚合、选择题题型识别/严格校验/提交与拒绝逻辑。
- Notebook 路径用本地临时 Jupyter Server 做过真实 kernel 集成：表达式输出、除零 traceback 捕获、复用会话/kernel 后执行计数递增；过程中处理了 `X-XSRFToken` 与重复 Origin 问题。
- 真实平台账号上做过只读发现、报告上传/进度回读和 Dolphin 终端层测试；开发时一次完整扫描为 54/57 个实验有进度，其余为平台返回不可用，未绕过。
- 终端层验证过真实命令输出、`exit 7` 回传、`sleep 20` 在 5 秒时超时返回 124 且同会话可继续执行，以及 UTF-8 输出。另以本地假 OpenAI-compatible 端点验证“真实失败 → 反馈给模型 → 修复 → 实际提交”的链路；这验证的是链路，不代表任意真实模型都能答对在线题目。
- 维护时测试账号的考试/作业列表为空，选择题自动作答只用本地假 HTTP 服务验证过请求字段与提交，未宣称取得真实在线考试成绩。
- 开发和验证环境为 Windows + DSH Desktop；未在 macOS/Linux 实机验证。不同部署/账号的课程、接口权限和实验可用性可能不同。

运行测试（需要能解析 DSH 提供的可选 peer 依赖）：

```sh
npm test
```

## 许可

[MIT](LICENSE)
