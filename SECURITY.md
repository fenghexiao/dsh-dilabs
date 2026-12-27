# 安全与隐私

## 不要提交到仓库

- 浏览器 Cookie、账号密码、模型 API Key，以及旧版兼容路径可能涉及的 SSH 凭据。
- `~/.dilabs/`、DSH profile 配置、`inventory.json`（可能包含账号课程名称和进度）。
- 运行时生成的学生报告、Notebook 输出、VM stdout/stderr 或包含个人信息的截图。

本插件不从仓库读取账号凭据。Cookie 存在 DSH Secret 配置或 `~/.dilabs/cookie.txt`；
模型密钥存在 DSH Secret、环境变量或 `~/.dilabs/model.json`。日志和工具返回值不得打印密钥。

## 自动化产生的实际操作

- `dilabs_solve` 会开始平台的实验/指南，可能保存/提交 Notebook、DOCX 报告和答案。
- Notebook 单元会在平台分配的 Jupyter kernel 中以你的账号权限执行模型生成的 Python。
- 配置模型且 `vmExecution=true` 时，模型生成的 shell 命令会经平台 Dolphin 浏览器终端的 WebSocket 网关，在平台隔离实验机的 bash 中执行。
  命令黑名单（拒绝明显破坏性命令、关机和密钥读取）只是降低明显风险，**不是安全沙箱**。
  平台 VM 的隔离和生命周期是最终边界。
- `dilabs_answer_quiz` 可提交正式考试/作业，可能消耗尝试次数。模型答案不保证正确。
- 只对本人有权使用的账号和课程使用。不要用它绕过平台访问控制或批量攻击其他站点。

## 报告漏洞

请通过仓库 Issue/私密安全通告联系维护者，不要附带真实 Cookie、密钥、成绩单或他人数据。
发现信息泄露时先撤销对应凭据，再提供最小脱敏复现。
