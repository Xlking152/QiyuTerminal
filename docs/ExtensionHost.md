# 扩展与助手契约 · Host 1

本文说明内部受管接口及兼容用例。栖羽终端 2.1.1 用户请使用[外部扩展声明](插件接入规范.md)和[本机扩展示例](CleanTerminal.md#外部扩展示例)。两种声明格式的命名空间和权限要求不同。

## 信任边界

Connector 管理外部渠道，Activity 管理持续会话，Capability 提供受管工具或资源。三者使用 src/extension-host.mjs 的同一 Host，注册表属于 Bridge。Agent 是可被绑定的身份，适配器是随程序装配的受管实现。二者都不增加插件类型。

下方 JSON 是 Host 1 内部声明测试样例。当前「扩展与服务」导入时应使用前述外部扩展格式。

```json
{
 "id":"local.example","type":"Activity","entry":"managed","host":1,
 "version":"1.0.0","dependencies":[],"permissions":[],"capabilities":[],"slots":[]
}
```

仅接受 local. 命名空间，依赖也限本地声明。版本为三段整数，更新保持类型且升级版本。空权限和空能力必需。声明不加载网页、脚本或任意进程。槽位只传标识，管理界面由宿主提供。声明启用不等于外部接入成功。

- Host.install、enable、stop(id, uninstall) 管理版本与生命周期。受管实现由装配层提供 manifest、allowed、start、stop 和 actions。宿主按登记声明和权限复核，扩展存储按 ID 分区。调用经 call/control 受超时、取消和并发控制。旧实例信号失效后不得继续发送。
- 内置 QQ Connector 由 terminal-bridge.mjs 通过 plugin-center.mjs 管理。仅本机可修改账号和分群策略，卸载撤销绑定并保留归档。停用关闭全部连接，重新启用需手动连接。
- 事件使用 event(id,kind,ref,key) 与受管引用。支持 text、image、audio、video、structured。引用不授予文件或媒体访问权。工具优先使用宿主已验证的 MCP 实现，未登记的网络地址、脚本和命令不可调用。
- 活动用 session(id,roles,policy,scope,budget) 建立范围。turn 依据 key、scope、target 和 trigger 校验。mention、free、turn、event、observe、silent 分别用于点名、自由、轮流、事件、低频和静默。初始预算默认零。每次重新核验启用状态、已验证 activity 能力和受管 present 回答。pause 接管，checkpoint 记录引用，resume 要求同一会话、范围、凭证与显式确认。没有自动运行的娱乐玩法。

## 助手管理

[terminal-bridge.mjs](../src/desktop/terminal-bridge.mjs) 装配 [agent-catalog.mjs](../src/desktop/agent-catalog.mjs)。AgentAdapters.register 接收唯一点分 ID、host=1、label、protocol、requirements、capabilities、可选 nativeMemory 和 create 工厂。protocol 可声明 api、cli、mcp、http、ws、managed。缺少实现标记待适配。register 仅限受信代码。禁止从声明导入函数。

```js
// 在受控夹具中注入 adapters，不能由网页或 JSON 注册。
adapters.register({
 id:'fixture.echo',host:1,label:'本机回声',protocol:'mcp',
 requirements:[],capabilities:['probe','echo'],
 create:({profileId,binding})=>({
   probe:async()=>({ok:true,capabilities:['echo']}),
   close:async()=>{}
 }),
 invoke:async(client,{payload,signal})=>{signal.throwIfAborted();return payload}
})
```

AgentProfile.id 永久不随改名、换模型或解绑变化。用户命名优先，其次采用模型、适配器名称或本地档案标识。原 codex、dsh 保留本机身份和既有会话。gemini 是原展示档案标识，没有运行和私人记忆入口。新助手采用 UUID。

RuntimeBinding 含独立 id、adapterId、环境别名、模型标识。环境别名不当作路径。账号授权由对应受管环境解析，界面不能传入凭据。原渠道 ChannelBinding 由 catalog 中的助手映射、原有环境标志和原配置的账号共同决定。新建绑定不接管已有渠道。解绑保留存储，恢复原有环境只支持原角色对应的适配器。

```js
const manage = request => window.qqTerminal.manageData({action:'agents', ...request})
const {profiles,adapters} = await manage({operation:'list'})
const draft = await manage({operation:'create',name:'示例'})
const active = await manage({operation:'enable',id:draft.id,revision:draft.revision})
```

- edit(name,bio)、enable、disable、probe、bind(adapterId,model,environment)、select(bindingId)、unbind(bindingId) 要求当前 id 和 revision。变更后读取新版本。legacy 的名称走原身份资料编辑。恢复原环境使用 bind 加 restore=true。
- probe 只核验程序及授权，暴露结果与声明的能力交集，不返回账号原文。新环境可能尚未授权。实际可用能力按适配器和当前授权决定。QQ 独立渠道的工作、绘画与工具授权见[操作指南](CleanTerminal.md)。不存在通用任意模型执行 IPC。额外厂商、自动授权和通用新助手的在线聊天未验收。
- 内部 invoke(id,{operation,source,capability,payload,signal,timeout}) 对非探测调用要求已核验能力、唯一来源和受管实现。每助手串行，变更绑定撤销旧检查、取消运行并拦截旧排队请求。去重窗口为进程内最近 2048 条，不作为跨重启事务凭据。
- 新档案补充记忆通过 notes(offset)、memory(content,confirm)、withdraw(noteId,version,confirm) 调用。仅主人本机入口可用。私库不交给扩展。原生记忆默认未核验，不抓取历史，不自动同步。
- inbox 用 sender、recipient 与 operation。preview 传 summary 和 kind 或已获准 sourceRef。confirm 核对预览 id 与 confirm=true。list、decide、revoke 使用原方向。候选不等于正式记忆。知识版本失效时撤回相关投递。兼容双助手旧存储键。

可复验样例见 test/agent-registry.test.mjs、test/extension-contracts.test.mjs、test/host20.test.mjs、test/local-exchange.test.mjs。测试不需要真实模型。
