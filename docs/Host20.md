# 栖羽终端 2.1.1 架构与维护

[使用指南](CleanTerminal.md)　·　[外部扩展声明](插件接入规范.md)　·　[更新记录](../CHANGELOG.md)

## 进程和职责

| 组件 | 入口 | 主要职责 |
| --- | --- | --- |
| Electron 主进程 | [main.mjs](../src/desktop/main.mjs) | 窗口、托盘、系统对话框和受信操作确认 |
| 桌面界面 | [terminal.html](../src/desktop/ui/terminal.html)、[terminal.mjs](../src/desktop/ui/terminal.mjs) | 导航、会话、任务详情、插件和表单 |
| 预加载 | [clean-preload.cjs](../src/desktop/clean-preload.cjs) | 在 `window.qiyu` 下提供快照、受管操作和事件订阅 |
| 连接控制 | [controller.mjs](../src/desktop/controller.mjs)、[wire.mjs](../src/desktop/wire.mjs) | 在受管进程与桌面之间传递请求和状态 |
| Bridge | [terminal-bridge.mjs](../src/desktop/terminal-bridge.mjs) | 注册助手、工作、私聊与群聊、资料、扩展和跑团能力 |
| 扩展 | [plugin-center.mjs](../src/desktop/plugin-center.mjs)、[external-packages.mjs](../src/external-packages.mjs) | 管理内置渠道和外部声明，独立处理启停与权限 |

开发环境使用 `npm start`。安装版从开始菜单启动。Electron 主进程加载随包发布的本地页面，渲染进程通过 `getState` 和 `manageData` 获取快照、提交受管操作，通过 `onLounge`、`onWork` 和 `onHandoff` 订阅事件。

## 蜂巢进度从哪里来

[本机工作服务](../src/local-work.mjs)保存批次、总控、执行者、复核者和子任务状态。[概览](../src/work-overview.mjs)提取展示所需字段，[界面状态](../src/desktop/ui/hive-state.mjs)合并任务快照与更新通知。[蜂巢面板](../src/desktop/ui/hive-panel.mjs)用于顶栏、成员分工和任务详情。没有时间记录的旧步骤不会补造时间。

外部投递只有在被接管为本机任务后才进入统计。会话关联按房间编号筛选。调整执行人或跳过子任务需要重新核对计划，查看进度不会批准执行。计划批准、额外操作审批和目标验收分别记录。

## 扩展与数据

- 助手的显示名称、头像和立绘与运行绑定分开。内部身份由档案 ID 和绑定识别，名称不授予额外权限。
- 外部服务需单独启动并获准连接，具体格式见[外部声明](插件接入规范.md)。[Host 1 说明](ExtensionHost.md)供维护受管接口和旧兼容用例时参考。
- [跑团宿主](../src/desktop/rpg-host-api.mjs)单独管理跑团状态和连接。实验性的[大厅动态调用](RPGmap-MCP动态接入知识库.md)要求匹配连接、频道、团和已选工具。
- 程序文件和用户数据分开。安装包只收录构建入口所需的程序与运行时。档案、历史、工作区、可选服务及其授权应由使用者另行保管。

## 维护

在[构建与验证](CleanTerminal.md#构建与验证)中查看依赖、离线测试、文件审计和安装验证命令。发布时让 `package.json`、锁文件、[版本模块](../src/version.mjs)和页面标题保持一致。协议版本、扩展兼容范围及各插件版本遵循各自契约。

更新或切换版本前先选择「停止并退出」。详见[升级与恢复](CleanTerminal.md#升级与恢复)。
