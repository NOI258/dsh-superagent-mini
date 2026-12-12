# dsh-superagent-mini

> 最后更新：2026-12-12 · 版本 v0.1.0（tag 在 `a63878d`）；之后有未打 tag 的可靠性修复、跨进程锁、只读 Bridge、打包校验与损坏 store 诊断

想要的效果：丢一个请求进来，agent 自己开个子会话去干，干完回来说一声。DSH 自带的 `subagent` 是一次性的，回来就结束，没法「同一件事接着聊」。所以写了这个。

设计上参考了 [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT）的分层模型——Trigger / Ticket / Mandate 那套术语，和几条不可变规则。

代码是自己写的，压成了一个文件，另外加了长期记忆和落盘并发锁。借鉴过来的代码片段在 LICENSE 里注明了。

**一句话**：给 DSH 加一个「请求 → 票据 → 执行器」的常驻循环。任务开票，执行器在独立会话里干，干完回来说一声；同一张票可以跨会话接着聊，票比执行器活得久。

**一分钟版本**：`dsh plugin --profile web add github:NOI258/dsh-superagent-mini`，重启 DSH，然后 `superagent_request "随便一个任务"`。细节见下面《装》。

---

## 用起来是这样

```
superagent_request { text: "把这个仓库的 README 翻译成英文", sender: "me" }
→ t-3f2a91c  开了一张票，派了执行器

superagent_ticket { action: "show", ticket_id: "t-3f2a91c" }
→ 看它做到哪一步了

superagent_ticket { action: "reply", ticket_id: "t-3f2a91c", text: "顺便把 LICENSE 也翻了" }
→ 消息进同一张票，执行器下次醒来会看到

superagent_ticket { action: "cancel", ticket_id: "t-3f2a91c", reason: "不做了" }
→ 不做了
```

票和执行器是两回事。执行器崩了，票还在；重试是票的事，不是会话的事。

## 四个工具

**`superagent_request`** — 开票。一张票 = 一件被授权的工作。

**`superagent_ticket`** — 六个 action：`list`（按状态/线程列）、`show`（一张票的全部）、`journal`（执行器做过什么、人加了什么）、`reply`（追加消息，已结束的票以同一 mandate 重开）、`cancel`（撤回，唯一能撤销授权的方式）、`team`（看板：线程、谁提的、谁在跑）。

**`superagent_memory`** — 三个 action：`remember` / `recall` / `forget`。长期记忆，活得比票久。

**`superagent_health`** — 循环和存储的快照。

**为什么不是十一个。** 工具 schema 每轮都进 prompt，同存储的动词合并成一个 `action` 枚举比拆成独立工具省。11 个工具的 `description + parameters` 合计 5974 字节，合并后 4347 字节——约 1.9K token 降到 1.4K。这是设计取舍不是省事：合并之后每个 action 能用哪些字段要靠 description 说清，读错就会传错参数。

## 数据在哪

```
$DSH_SUPERAGENT_MINI_DIR          显式指定优先
$DSH_PROFILE_DIR/superagent-mini  否则跟着 profile
~/.dsh/superagent-mini            兜底
```

`tickets.json` 存票和 journal，`memory.json` 存长期记忆。

这两个文件损坏时的处理不一样，是有意的：

- **`memory.json` 坏了**：备份成 `memory.json.corrupt-<时间>`，按空记忆继续。记忆丢了不会让任务停摆。
- **`tickets.json` 坏了**：直接失败，并报出文件路径和字节数（如 `store 不是合法 JSON（/path/tickets.json，27 字节）：…`）。**不静默重建**——把票清空等于撤销掉还在生效的授权。

所以看到那句 `store 不是合法 JSON` 时，别急着删文件：先看字节数判断是截断还是写坏，再决定恢复还是重建。

**分开是有意的。** 票的 journal 随任务结束就没人看了，值得留下的教训要活过每一张产生它的票。

## 四个照抄来的规则

`Trigger` 幂等——同一个请求提两次，只产生一张票。

`Ticket` 的状态自己定义，不镜像执行器的会话状态。

`Mandate` 不可变——想扩大范围就开新票，不在旧的上面改。

准入是矩阵不是布尔值：

```
名单内、没点名   → inferred  推断要不要接
名单外、点了名   → ignore    忽略
都没有           → ignore    忽略
```

## 边界

- journal 最多 200 条，trigger 最多 5000 个
- 执行器默认 30 分钟超时，失败重试 1 次
- 写盘 temp + rename，进程崩在写入中途不会坏文件
- read-modify-write 走进程内互斥锁，防两个调用互相覆盖

## 和上游比，少了什么

上游有独立的 Source / Eval / Assignment 分层，支持多种来源和更细的准入策略。这里全压平了：一个工具入口、一个矩阵、一个子会话执行器。

并发做过压测：`maxConcurrent=8` 时峰值就是 8，闸门没有失效。但**写放大没修**，见下面《不足》第 1 条和《压测》。

这是能用的实验品，不是生产级组件。

## 装

用 DSH 自己的插件机制装，不经过 npm：

```bash
dsh plugin --profile web add github:NOI258/dsh-superagent-mini
```

装完重启，四个 `superagent_*` 工具出现在工具列表里。

`package.json` 里的 `dsh.bundle.patch` 指向 `cordis.patch.yml`，DSH 靠这个把插件挂进
composition。要改配置或换挂载方式，动那个文件，不用关心 npm。

## 不足

按影响排序。都是量过或有明确触发条件的，不是「可能有问题」。

**1. 写放大：每条 Ticket 70–90ms，吞吐约 11 条/秒**
每次状态变更都重写整份 `tickets.json`，所以端到端耗时和 Executor 快慢基本无关。推导和实测都在《压测》里。修法有得选（写去抖、完成时只追加 journal、归档已结束的 ticket），但都会动存储层的正确性，没有小改动方案。

**2. 跨进程锁靠文件，不是数据库锁**
`store.lock` / `memory.lock` 用 `O_EXCL` 创建，多个 DSH 进程指向同一 store 目录时串行化读-写。锁文件超过 15s 视为崩溃残留并清理，等待超过 5s 抛错。没有实现租约续期，超过 15s 的长写会被误判为 stale；当前的写都是毫秒级，暂时够用。

**3. `STORE_DIR` / `STORE_FILE` 是模块级常量**
`import` 时读一次环境变量，之后换 `DSH_SUPERAGENT_MINI_DIR` 不生效。同一进程里没法起两个独立实例，测试必须隔离到子进程。

**4. trigger 修剪是软上限**
超过 5000 个 key 时启动恢复会修剪，但 open 票的 key 不受影响——否则同一请求会重复开票。上限只对已结束的工作生效。

**5. 残余竞态窗口**
`reply` 落在「prompt 已生成、assignment 还没写 running」之间时，消息会记录进 journal，但本次执行器看不到它。窗口很窄，没有完全原子化。

**6. recall 会重写 memory.json**
`used` 现在按命中的条目累加，代价是每次有命中都要重写整份文件。记忆操作低频，暂时可接受。

## Bridge（只读）

```bash
node bridge.mjs --port=7788 [--token=<secret>]
```

读同一份 `tickets.json`，通过 loopback HTTP 暴露 Mission 状态与增量事件：

```
GET /health
GET /missions[?status=open|ended]
GET /missions/:id
GET /missions/:id/events?after=<event_id>
```

只读，没有写接口——Ticket store 的唯一写者仍是插件（跨进程探针证明多写者会丢更新）。`event_id` 用 journal 下标，客户端缓存 `after` 做断线恢复。有 token 时要求 `Authorization: Bearer <token>`；只监听 `127.0.0.1` 并校验 Host。

`bridge.mjs` 在 `package.json` 的 `files` 里——从 npm 装下来也能直接跑这条命令。`test/packaging.mjs` 会盯着这一点：`files` 漏了哪个文件、或者文档里调用了没随包发布的脚本，它都会失败。

## 测试

```bash
./test-all.sh                     # 全部功能测试（不含 stress）
./test-all.sh --stress            # 再加上 S1–S9 压测，约 3 分钟
node test/stress.mjs S2 S7        # 只跑指定压测场景
```

功能测试都是独立进程、临时 store，不碰真实数据。`config` 跑配置边界（NaN/Infinity/负数/小数/字符串/null/极大值），`retry-consistency` 跑重开预算与取消打断 backoff，`memory` 跑损坏容错/去重/上限/`used` 计数，`multiprocess` 用两个真实进程验证跨进程锁，`bridge` 起真实子进程验证只读接口，`trigger-prune` 验证 open 票的 trigger 不被修剪，`packaging` 校验 `package.json.files` 与文档里直接调用的脚本一致（防止再次出现 `bridge.mjs` 未随包发布的情况）。`stress` 是负载测试。

新写用例时注意：断言要能描述「修好之后应该成立」的那一侧，然后拿旧代码跑一遍确认它会 FAIL。只验证「全绿」等于没验证——2026-11-27 那轮 7 处修复，旧代码下正好 7 个断言失败，恢复后全绿，这才说明测试真的在测东西。

## 压测

`node test/stress.mjs` 九个场景：洪峰 400 条、慢执行器、永不完成 + 超时、dispatch/cancel 交错、执行器全抛错、混合负载，以及三个规模的吞吐基线（S7–S9 按实际收敛状态和落盘条数判定，不是只看跑完）。每个场景一个**子进程**——`STORE_FILE` 是模块级常量，同一进程里换 `DSH_SUPERAGENT_MINI_DIR` 不生效，不隔离就全写进同一个 store。

实测（2026-11-27，进程内锁版本；骁龙 4 Gen 2 + proot Ubuntu，Node v24）：

| 规模 | 总耗时 | 单条 | store |
|---|---|---|---|
| 50 条 | 3.6 s | 71.7 ms | 48 KB |
| 150 条 | 13.2 s | 87.9 ms | 145 KB |
| 300 条 | 27.0 s | 90.0 ms | 290 KB |

2026-12-04 加上跨进程文件锁后重跑全套：S1–S9 约 214 s、0 场景失败。写密集场景单条耗时略有上升（每次读-改-写多一次锁文件开/关），量级不变。

**每条 Ticket 的完整生命周期约 70–90 ms，和 Executor 快慢基本无关。** 一个 20 ms 就能跑完的执行器，端到端也要 30 ms 以上（2026-12-04 实测：S2 160 条 / 并发 8 / executor 20 ms → 5.4 s）。原因是每个状态变更都在**重写整份 `tickets.json`**：一次 dispatch 一次完成，两次全量写。300 条时平均文件 145 KB，600 次写 ≈ 87 MB IO，这是耗时的主体。

S2 现在把 executor 设成 200 ms：dispatch 之间的间隔只有 10–30 ms，executor 太短时执行窗口来不及重叠，峰值只到 2–3，那条 `峰值 ≥ 4` 的断言测到的就是设备速度而不是并发闸门。拉长窗口后峰值稳定打满 8（2026-12-12 实测三次，峰值均为 8）。

所以吞吐上限约 **11 条/秒**，与执行器无关。对小批量请求（一次丢几条进来让它自己跑）完全够用；一次性灌几百条会明显排队。

并发的部分没问题：`maxConcurrent=8` 时峰值就是 8，闸门没有失效。

**这个写放大没修**：修法有得选（写去抖、完成时只追加 journal、归档已结束的 ticket），但没有一个是小改动，会动存储层的正确性。当前优先级下先量出来记在这里。

## 运行环境

宿主是一台 **vivo Y300i**（型号 V2444A，平台 PD2444），Android 15、骁龙 4 Gen 2（4nm）、6500mAh 电池、12 GB 内存 / 256 GB 存储，没有电脑。DeepSeek Harness 跑在 Termux + proot 的 Ubuntu 24.04 LTS（aarch64）容器里，本插件以 `web` profile 加载。

容器内能查到的（实测）：

- Ubuntu 24.04.5 LTS，aarch64，内核 5.10-gki
- 8 个核；`/proc/self/status` 的 `TracerPid` 非 0，proot 在跟踪
- 可见内存 11.1 GiB，根分区 224 GiB（已用 90%）
- Node v24.22.1、npm 11.19.1

容器里没有 `getprop`，所以上面这些是机主说明 + 手机端实测补的（2026-11-27）：`ro.product.model=V2444A`、`ro.product.device=PD2444`、`ro.build.version.release=15`、`ro.board.platform=parrot`。

十二个测试文件只依赖 Node 标准库（`node:child_process`、`node:fs`、`node:os`），每个场景跑在独立子进程和临时 store 里，不碰真实数据。只有这套环境是实测过的。

## License

MIT，© 2026 NOI258。部分代码来自 [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)，版权归 DeepSeek Harness Team，同样 MIT。完整声明见 LICENSE。
