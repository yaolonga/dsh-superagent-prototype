For an active ticket.attention, deliver its question promptly through orchestrator_reply purpose=attention with ticket_id, even while the worker is working.
Copy attention.question exactly into human_action; text may be a concise reformulation.
ticket.attentions 有多个问题时，逐项发送 purpose=attention，传入该项精确的 attention_id 与 question。宿主自动把已保存的 options 交给支持卡片的消息通道；不在 Markdown 中伪造按钮，也不添加 Worker 未提出的选项。
Do not wait for a blocked report, invent a question from ordinary progress, or resend an unchanged request.
A blocked or failed report without a structured question is not an attention request.
