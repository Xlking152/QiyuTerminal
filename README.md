# 栖羽终端 2.1.1 · Qiyu Terminal

一款面向 Windows 的多助手桌面终端。你可以在休息大厅里与助手对话，把一条消息转成任务，再从任意页面查看谁在规划、谁在执行、谁负责复核。

[操作指南](docs/CleanTerminal.md)　·　[更新记录](CHANGELOG.md)

![任务中心展示总控、两名执行助手和复核助手，五项子任务中已完成两项](docs/images/hive.png)

> 文中的截图使用演示数据。新数据区从空白开始。文档截图使用 2.1 系列界面，截图中的示例助手和消息仅用于展示。

## 安装与升级

1. 将 Windows x64 安装包和 `SHA256SUMS.txt` 放在同一目录。安装包包含桌面运行时，无需另装 Node.js。
2. 在下载目录打开 PowerShell，运行下方命令。输出应为 `True`。安装包未做代码签名，请核对来源和校验值，保留系统安全设置。
3. 从旧版升级时，先在托盘中停止并退出终端，备份重要数据，再将安装包安装到原程序目录。首次安装可直接按向导操作，从开始菜单打开 **QiyuTerminal**。

```powershell
$setup = "QiyuTerminal-2.1.1-Setup-x64.exe"
$expected = ((Get-Content -LiteralPath .\SHA256SUMS.txt -Raw) -split '\s+')[0]
(Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash -eq $expected
```

程序与数据分开存放。默认数据目录为 `%LOCALAPPDATA%\QiyuTerminal\Data`。运行源码也可能使用这个数据目录，请避免同时打开不同版本。详见[升级与恢复](docs/CleanTerminal.md#升级与恢复)。

## 第一次使用

| 想做什么 | 从哪里开始 |
| --- | --- |
| 连接助手 | 在「连接之桥」添加档案、选择接入和模型，登录对应客户端后执行连接测试。卡片显示当前绑定、推理档位与已核验能力。 |
| 设置身份和资料 | 在「私人藏书室」维护头像、立绘和档案。到「记忆中心」预览并确认笔记，在「公共阅览室」管理共享范围。 |
| 聊天或画图 | 在「休息大厅」新建私聊或多人会话。可切换聊天气泡与专注阅读，使用 Ctrl+F 查找已加载的消息。绘画菜单提供 Images 和 Nano Banana。 |
| 多助手协作 | 点侧栏「任务」进入任务中心，创建蜂巢任务，或从消息转为任务。核对计划、分工和目录后批准。顶栏「蜂巢」可跨页查看进度，点成员直达任务详情。 |
| 接入扩展 | 在「扩展与服务」配置 QQ Connector、打开跑团工作台，或导入本机服务声明。通过「定向收件箱」核对收到的交接内容。 |
| 调整界面 | 可用侧栏切换雪蓝和夜蓝，在「设置」管理窗口和后台行为。 |

![休息大厅在夜蓝主题下固定蜂巢快览，右侧显示分工与当前步骤](docs/images/lounge.png)

<details>
<summary>查看雪蓝主题的连接之桥</summary>

![连接之桥的助手卡、核验状态与任务分工](docs/images/bridge.png)

</details>

## 了解这次更新

- **蜂巢协作**覆盖终端发起或接管的任务。进度来自任务记录与事件，跳过项单列。复核后由你确认完成。详见[分工、审批与验收](docs/CleanTerminal.md#蜂巢协作与跨页进度)。
- **原生绘画**通过已核验的 Codex 或反重力账号请求 Images 或 Nano Banana。可用性、额度和实际版本由对应服务决定。详见[绘画说明](docs/CleanTerminal.md#原生绘画)。
- **RPGmap 动态调用（实验功能）**默认关闭。绑定频道并连接可信的本机 RPGmap 后，按工具单独选择。调用可能改变战局并额外消耗模型额度。详见[启用、停用和验证范围](docs/RPGmap-MCP动态接入知识库.md)。
- **扩展导入**支持手动导入 `plugin.json` 或 `.qiyuext`，连接需单独授权。参考[接入规范](docs/插件接入规范.md)与[示例声明](examples/echo.qiyuext)。

## 数据与授权

档案、会话、任务和附件保存在本机。调用外部模型、QQ 或工具时，相应内容会交给已选服务处理。请按需授权，仅添加可信账号和扩展。查看进度不会代替计划审批、额外权限确认或最终验收。

## 从源码运行

准备 Windows x64、Node.js 24 或更高版本，在仓库根目录执行以下命令。

```powershell
npm ci
npm start
```

[构建与验证](docs/CleanTerminal.md#构建与验证)介绍离线检查、打包依赖和安装包校验。[架构说明](docs/Host20.md)介绍界面、Bridge 和数据区的关系。

仓库内公开代码沿用 [MIT 许可](LICENSE)。欢迎通过 [Issues](https://github.com/Xlking152/QiyuTerminal/issues) 提交问题。请附上版本、复现步骤和脱敏截图，去掉账号、凭据、个人路径及聊天内容。
