# 用户级沙箱带图插话联调

本改造基于 `openclaw6.6_1123`，只发布 Channel。使用沙箱现有 OpenClaw，已用 npm 发布的 `2026.6.6` 验证。安装时使用本分支的 Channel 构建产物，并按现有插件更新流程重启 Gateway。

## 路径与边界

- 同模型、同图片输入能力的插话走既有文本 steer。Channel 把图片绑定到原 dispatcher，在文字里附一个内部引用。
- `xiaoyiprovider.wrapStreamFn` 在模型请求副本里去掉引用，并把结构化图片加回对应的用户消息。该 run 的后续模型调用和重试可以复用图片，run 结束释放数据。每个 run 最多暂存 32 MiB 的 Base64 字符。OpenClaw 会话记录里保存文本引用。
- 后续插话只等图片准备和提交结果。Provider 匹配到引用后才确认带图插话，已接管的更新任务保留输出归属。
- 图片未被活跃 run 消费时，失败终态只发给图片请求。运行时退出且会话已空闲时，图片可作为普通带图请求处理。模型切换和会话重置沿用原边界。

## 验收

1. 将 `messages.queue.mode` 设为 `steer`。选择经过 `xiaoyiprovider` 的多模模型。确认 A、B、C 使用同一模型且均传 `modelInput: ["text", "image"]`。
2. A 触发一个足够长的工具调用。工具开始后，B 上传图片并提问，紧接着 C 发送纯文本。B 会记录 `Image reference queued`。C 可以在 A 工具结束前提交。
3. 确认只有一个 dispatcher 和一个 run。下一次模型 HTTP 请求包含 A 的工具结果、B 的文字及 `image_url`，然后是 C 的文本。如果 C 到达时下一次调用已开始，C 在随后的 steer 边界进入。
4. 验证 B 下载失败、活跃 run 拒绝或 run 结束仍未消费 B 时，B 收到失败终态。B 确认后无更新任务时，输出切到 B。有 C 接管时，B 收到独立终帧，回复继续走 C。

本地 `npm test -- tests/multimodal-wire.test.ts` 使用未修改的 OpenClaw Agent、文本 steer 入口和 HTTP 序列化，模型服务响应由测试模拟。
