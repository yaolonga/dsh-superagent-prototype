# 钉钉自动互动确认

SuperAgent 根据问题语义选择交互形式。确认、批准、取消、方案选择等有限选项使用结构化选项；钉钉插件在具备卡片能力时自动发送按钮卡片。开放问题、普通说明和结果仍使用文本。用户无需为每条消息选择格式。

## 一次性配置

模板 ID 是钉钉卡片平台分配给模板的标识。首次配置时，从平台完整复制模板 ID，粘贴到 `cardTemplateId`；不要填应用的 Client ID、机器人编码、卡片实例的 `outTrackId` 或平台网址。Manager 中入口为“项目 → 配置 → 消息来源 → 钉钉 → 互动卡片模板 ID”。旧插件没有该字段时，Manager 会提示先更新插件。

1. 打开官方[开发者后台 → 卡片平台](https://open-dev.dingtalk.com/fe/card)，进入正确的企业。需要先具备该企业的钉钉开发者权限。
2. 进入“新建模板”，填写模板名称，卡片类型选择适用于群聊、单聊消息的“消息卡片”。按需关联当前机器人所属应用。官方创建流程将“关联应用”列为可选项，不能把关联应用误当作卡片 API 权限授权。
3. 点击“创建”。官方说明创建后即可查看该模板的模板 ID；在“模板列表”找到对应模板，点击“编辑”进入搭建器。
4. 在搭建器的数据源面板中定义下面的普通变量，再在组件属性设置面板中选择“绑定变量”。添加标题、问题正文、状态结果文本和五个按钮，按下表绑定。按钮的点击事件类型选择“回传请求”。
5. 在预览中检查有两个选项、五个选项和已回答三种状态，再点击“发布”。官方说明模板发布后才可创建和投放卡片，发布成功后无法再次修改；需要调整已发布模板时，应准备新模板并重新复制 ID。
6. 在当前机器人所属应用的权限管理中搜索并开通“互动卡片实例写权限”（`Card.Instance.Write`）。插件使用的“创建并投放卡片”“投放卡片”“更新卡片”三个接口均要求这一权限。
7. 将完整模板 ID 填回 Manager 并保存钉钉来源配置。模板来源、机器人应用及其授权应属于本次配置对应的企业。

卡片回调复用插件已有的 Stream 长连接，由插件订阅 `/v1.0/card/instances/callback`，创建时传入 `callbackType: STREAM`。此流程无需填写公网 HTTP 回调 URL，也无需调用“注册卡片回调地址”接口。`STREAM` 是插件创建卡片时的 API 参数，不是模板变量。

上述入口和步骤依据官方[普通卡片模板](https://open.dingtalk.com/document/development/card-template-building-and-publishing)、[卡片类型](https://open.dingtalk.com/document/development/overview-card#1974be25aao20)、[绑定变量](https://open.dingtalk.com/document/development/binding-variables)及[事件回调](https://open.dingtalk.com/document/development/event-callback-card)文档核实。

## 模板变量与按钮绑定

模板公开变量通过 `cardData.cardParamMap` 传入，值按钉钉 API 要求以字符串承载；布尔、数组应在模板设计器声明相应类型。

| 变量 | 类型 | 用途 |
| --- | --- | --- |
| `title` | 字符串 | 卡片标题 |
| `text` | Markdown 或字符串 | 本次问题的简短说明 |
| `status` | 字符串 | `pending`、`answered`、`expired` |
| `response` | 字符串 | 已选择的选项、操作者或失效说明 |
| `options` | 对象数组 | 原始 `{id, label}` 选项，用于需要展示完整列表的模板 |
| `choice1Label` … `choice5Label` | 字符串 | 五个固定按钮位的文案 |
| `choice1Visible` … `choice5Visible` | 布尔 | 按钮是否显示；非待确认状态全部为 false |

本插件模板使用五个固定按钮位。第一个按钮的 ID 设置为 `choice_1`，文案绑定 `choice1Label`，条件渲染设置为 `choice1Visible` 为 true 时显示；其余四个依次设置为 `choice_2` 到 `choice_5`，并绑定对应序号的变量。官方[交互方式](https://open.dingtalk.com/document/development/interactive-mode)说明，回调的 `cardPrivateData.actionIds` 表示被点击按钮的 ID；应配置按钮本身的 ID，不能只在自定义回传参数中写一个同名值。

按钮选择“回传请求”，不需要通过自定义参数传递工单、命令或选项正文。插件依据持久化的卡片记录，将固定按钮位映射到该问题的真实选项 ID。

将 `response` 绑定到状态文本；`status` 非 `pending` 时隐藏或禁用按钮。按钮可见性只改善体验，服务端仍会验证问题是否有效。

预览时可将 `title` 设为“部署方案确认”，`text` 设为“本次使用哪种部署方案？”，`status` 设为 `pending`，前两个按钮文案设为“蓝绿部署”“滚动部署”，其可见性设为 true，其余设为 false。随后将 `status` 改为 `answered`、`response` 改为“已选择：蓝绿部署”、五个可见性均设为 false，检查结果文本和按钮显隐。预览只验证模板布局；真实发送与按钮回传还需要在对应企业的机器人会话中联调。

本文提供变量及交互绑定契约，不将未经核实的设计器 JSON 当作可导入模板。模板发布、应用授权与真实钉钉消息联调需要在对应企业的开放平台完成。

## 下拉框与模板列表的边界

Manager 的模板下拉用于选择当前浏览器为当前 profile、钉钉身份保存过的模板 ID。首次使用仍需从卡片平台复制并填写；本地记住的 ID 不代表平台已授权、模板已发布或变量绑定正确，也不代表已经同步了企业云端的模板列表。

截至 2026 年 12 月 6 日，已核对阿里云官方 SDK `@alicloud/dingtalk@2.2.58` 的卡片模块：

| SDK 方法 | 请求 | 已核实的能力 |
| --- | --- | --- |
| `getTemplate` | `GET /v1.0/card/templates`，传入 `templateId` | 读取一个已知模板 |
| `listTemplate` | `POST /v1.0/card/templates/lists/query`，传入必填的 `templateIds` 字符串 | 读取一组已知模板；请求模型没有按企业或应用枚举模板的参数，也没有分页参数 |

`listTemplate` 接口确实存在，不能声称“官方没有模板列表接口”；但它需要已知的模板 ID，不能据此实现“发现当前企业应用所有可用模板”。本次没有核实到可供 Manager 使用的公开全量枚举契约，也没有用真实凭据验证这两个模板查询接口的企业开放范围和权限。相关事实可在固定版本的[官方 SDK 源码](https://unpkg.com/@alicloud/dingtalk@2.2.58/src/card_1_0/client.ts)中查看 `GetTemplateRequest`、`ListTemplateRequest` 及对应方法。

## 自动判断与工具契约

单个问题沿用 `orchestrator_report.human_action`，并可增加 `human_action_options`：

```json
{
  "state": "progress",
  "summary": "两种部署方案均已准备，等待项目负责人选择。",
  "human_action": "示例项目的本次部署使用哪种方案？",
  "human_action_options": [
    { "id": "blue_green", "label": "蓝绿部署" },
    { "id": "rolling", "label": "滚动部署" },
    { "id": "cancel", "label": "取消本次部署" }
  ]
}
```

Agent 自行决定是否存在有限选项，不按“是否”“确认”等关键词猜测，也不询问用户消息格式。自由描述问题省略选项。每个问题最多五项，每项文案最多 40 字符；IM 正文与文本兼容选项合计仍受现有 100 词限制，超限在工具调用时拒绝，便于模型缩短文案。

同一工单有多个独立问题时使用 `human_actions` 完整列表，每项为 `{key, question, options?, askedBy?}`，最多十项。保留稳定 `key` 和未回答问题，省略整个字段表示保留，`null` 表示清空。回答只移除对应问题，不确认其它项目；变更正文、选项、执行轮次或策略版本时生成新问题 ID。旧 `human_action` 字符串和历史工单继续可读。

总管读取 `ticket.attentions`，按每项的 ID 使用 `orchestrator_reply`、`purpose: attention` 和 `attention_id` 发送，逐项保留问题归属。无需模型选择具体钉钉卡片 API。

## 点击后的行为

点击结果经认证的 Stream 回调进入专用领域入口。插件根据卡片记录选择工单、问题、执行轮次、企业、应用和接收会话，忽略回调自定义参数中的目标或指令。当前确认人必须仍在来源允许名单中，并是该问题的原提问人；未单独指定提问人时使用工单请求人。授权范围、冻结仓库身份和当前策略也必须匹配。

选择作为一条有明确问答上下文的人类输入，仅投递给原工单；不会广播给其它订阅工单、新建任务或替代总管对 Worker 结果的验收。问题消费、输入与卡片终态原子保存。重复点击和回调重试不会重复投递；卡片更新失败只重试更新，不重放确认操作。

按钮有效期为 24 小时。问题被替换、执行轮次变化、工单结束、策略改变、机器人账号或项目仓库变化时，旧按钮拒绝推进任务。发布请求应在问题中明确仓库、版本与提交 SHA；这些事实改变后重新发起确认。

## 文本兼容与失败恢复

未配置模板、旧宿主无交互能力、历史消息缺少可信企业或机器人归属时，插件自动发送包含选项的文本。用户仍可通过普通文字回复，由原任务按既有规则处理。其它不支持卡片的消息来源也会保留文本选项。

卡片创建与投放使用确定性的 `outTrackId`。网络超时、服务端错误和结果不明时，保持同一卡片标识重试；不会立即改发另一张可批准同一操作的卡片。已消费的选择与卡片待更新状态持久化，进程重启后可以恢复刷新。

官方参考：[卡片事件回调](https://open.dingtalk.com/document/development/event-callback-card)、[创建并投放卡片](https://open.dingtalk.com/document/development/create-and-deliver-cards)、[更新互动卡片](https://open.dingtalk.com/document/development/interactive-card-update-interface)。
