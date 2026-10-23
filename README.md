# Claude Workbench

一个 macOS 桌面工作台，以 Codex 桌面版的项目和会话交互为参考，通过本机安装的 Claude Code CLI 执行任务。支持同时管理多个本地或 SSH 项目。

![Claude Workbench 桌面版预览](desktop-preview.jpg)

## 启动桌面版

需要 macOS 13+、Node.js 20+、已安装并完成登录的 Claude Code。安装后的应用位于 `/Applications/Claude Workbench.app`，也可以双击 `启动 Claude Workbench.command` 打开它。首次从源码构建需要 Xcode 命令行工具：

```bash
./desktop/build.sh
open "build/Claude Workbench.app"
```

桌面应用启动时会在本机随机端口运行内置后端，并在应用窗口中打开工作台。添加本地项目时可以使用原生文件夹选择器；macOS 的“文件 → 新建窗口”可以再打开一个窗口。应用退出时会停止后端及其 Claude Code 子进程。运行构建脚本会在项目的 `build/` 中生成一个开发副本。

桌面版数据保存在 `~/Library/Application Support/Claude Workbench/state.json`。如需网页版，可双击 `启动网页版.command` 或运行 `npm start`，再打开 <http://127.0.0.1:8787>；网页版数据保存在本项目的 `data/state.json`，与桌面版分开。

## 功能

- 多个本地或 SSH 项目，每个项目可创建多个独立会话；支持会话搜索、重命名和删除。
- Claude Code 流式输出、工具执行记录、会话继续、停止、模型和权限模式选择。
- 输入框支持 Enter 发送、Shift+Enter 换行；中文等输入法选词时，回车只确认当前输入，再按一次回车才发送。
- 项目文件预览、Git 分支和未提交改动预览。改动按文件列出修改类型与增删行数；点击文件打开带原行/新行号和增删配色的详细差异，可在文件间切换。
- 设置中添加 Anthropic 兼容供应商，填写 API 地址、密钥与 Haiku/Sonnet/Opus 模型映射；也可从本机 CC Switch 的 `~/.cc-switch/cc-switch.db` 导入 Claude 供应商（需系统 `sqlite3`）。导入只读，不修改 CC Switch 数据库。
- 每个本地会话可选不同供应商。参数只注入该会话的 Claude Code 子进程，不改写全局 `~/.claude/settings.json`，因此多个项目可以并行使用不同配置。
- SSH 项目通过本机 `ssh` 在远端项目目录执行远端安装的 Claude Code。支持 `~/.ssh/config`、单独指定私钥，以及保存用户名密码后自动登录；远端 Claude Code 使用远端认证与模型配置。
- 添加 SSH 项目时，点击路径旁的“浏览”使用级联下拉列表选择远程文件夹；单击目录后列表保持展开，可连续进入下一级。支持返回上级、筛选目录和切换 Windows 盘符，已读目录会缓存，也可手动刷新；确认后自动填入路径。支持 Linux/macOS 绝对路径、Windows 盘符路径和 UNC 路径；远端需要可通过 SSH 运行 `node`。

## SSH 准备

1. 首次连接前在终端执行 `ssh <主机>` 并确认主机指纹。之后可以在 SSH 主机设置中配置密钥，或填写用户名和密码自动登录。
2. 确认远端执行 `claude --version` 可以找到 Claude Code，并已在远端登录。
3. 在“设置 → SSH 主机”中添加主机并点击“测试”，再添加 SSH 项目，使用“浏览”选择远端文件夹或填写远端绝对路径。

## 数据与权限

后端仅监听 `127.0.0.1`。数据目录权限为 `0700`，状态文件权限为 `0600`。供应商密钥和 SSH 登录密码以明文保存在本机状态文件中；密码不会通过界面状态接口返回。不要将状态文件同步到共享位置。移除项目只删除工作台中的项目和会话记录，不删除项目文件。

`claude -p` 会跳过工作目录信任提示，因此只添加可信项目。默认权限模式为 Claude Code 的 `auto`；也可以在输入框旁切换为计划、接受编辑或只读。

## 验证

```bash
npm test
```

测试覆盖密钥不进入浏览器状态、SSH 参数转义、Claude Code 流式事件合并，以及本地多项目、CC Switch 导入和模拟 SSH 会话。桌面应用已在 macOS 上验证启动、原生文件夹选择和多窗口；真实 SSH 连接需在添加主机后验证。
