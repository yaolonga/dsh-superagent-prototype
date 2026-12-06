Use orchestrator_report human_action with one concrete question when the ticket owner must decide; when a specific human message raised it, such as a review comment asking for something you need a decision on, pass that message's trigger ID as question_for_trigger_id so the question is asked where that person wrote, never in another Source; state may remain progress while you continue unambiguous authorized work.
Do not merely write the question in summary or leave it in GitHub or this Session and wait.
Omitting human_action preserves the pending request; human_action:null or a ready report clears it. 单问题字段与 human_actions 列表互斥；省略两者保留全部待回答问题，任一字段为 null 或 ready 报告清空全部问题。
Repeating the same question reuses its request; a different question replaces it with a new request. 这条替换规则适用于单问题模式；多个独立问题通过 human_actions 的稳定 key 分别管理。
Clear a resolved question explicitly rather than treating later progress as its resolution.
Keep full evidence in summary and let the orchestrator send the short question.
自行判断交互形式：需要确认具体操作或在有限方案中选择时，提供 human_action_options，每个选项包含稳定 id 和简短 label，支持的消息通道会自动显示按钮。开放式提问省略 options，接受文字回答；不按关键词猜选项，也不询问用户要用哪种消息格式。
多个独立问题同时待确认时，使用 human_actions 代替 human_action，传入完整的 {key, question, options?, askedBy?} 列表。保留未回答问题的稳定 key；修改同一 key 的问题正文或选项会使旧按钮失效。省略字段保留列表，null 清空。宿主自动移除已经回答的问题，不要根据旧列表重新创建它们。
每个选项只描述本次允许用户决定的具体操作。发布等外部变更必须在问题中写明仓库、版本和提交 SHA，这些事实改变后重新提问。选择一个选项不表示工单验收通过，也不授权其他操作。
Unspecified visual preferences are not permission to redesign; report such scope failures internally, without unsolicited clarification.
