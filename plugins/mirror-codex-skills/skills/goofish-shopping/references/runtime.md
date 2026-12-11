# 本机运行与命令

## 安装依赖和状态位置

后台浏览器运行在 WSL 或 Linux。需准备 Bash、`flock`、Python 3、支持 `node:sqlite` 的
Node.js、npm、可启动 headless 后端的 Weston，以及 Playwright Chromium。进行定时巡检时还需登录 Codex CLI。

Debian 或 Ubuntu 环境可按下列命令准备 Weston 和 Playwright。Node.js 由本机现有的安装方式管理。

```bash
sudo apt install weston
npm install --global playwright
playwright install --with-deps chromium
```

已装全局 Playwright CLI 时，入口也可使用它附带的 `playwright-core`。单独安装 Playwright 时，
可将 `GOOFISH_PLAYWRIGHT_PATH` 指向其包目录。

设置 `goofish_skill` 为当前安装的 Skill 目录。脚本由该目录加载，浏览器资料、SQLite 数据、二维码及
通知配置默认保存在 `$XDG_STATE_HOME/goofish-shopping`，未设置时使用
`~/.local/state/goofish-shopping`。可用 `GOOFISH_STATE_DIR` 指定状态目录，或通过
`--settings` 读取已有配置文件。已有配置中的 `runtime` 可指向原来的运行目录，保留浏览器登录、
价格历史和任务。若配置了 `workspace`，商品码写入其 `outputs`。其余情况写入运行目录的 `outputs`。
`runtime`、`workspace` 和 `notification_env_file` 都可使用相对于配置文件的路径。

默认通知渠道是本地通知箱。外部渠道参数按用户授权配置，凭据由本机环境变量或本机环境文件提供。

## 查询与登录

```bash
goofish_skill="/path/to/goofish-shopping"
python3 "$goofish_skill/scripts/goofish.py" doctor
python3 "$goofish_skill/scripts/goofish.py" session
python3 "$goofish_skill/scripts/goofish.py" login
python3 "$goofish_skill/scripts/goofish.py" search --include-business --keyword 'Switch OLED'
```

无卖家限制的查询使用 `--include-business`。省略它时命令使用个人闲置筛选。`--shenzhen` 按闲鱼搜索页的卖家地区筛选。手动搜索默认查到网页可核验的末页。指定 `--pages` 可限定每个词的页数，用于用户指定范围或对照测试。
`detail --item 商品ID` 查看详情，`prices --item 商品ID` 查看购买列表，`history --item 商品ID` 查询历史。`search` 可重复传 `--keyword`，`prices` 可重复传 `--item`。
`prices --with-details --item 商品ID` 在打开购买预览前保存同一次访问读取的详情，适用于补查候选或批量核价。
`item-qr --item 商品ID` 截取官方商品码，输出图片绝对路径，发送前检查完整性。

登录进程最长等待约七分钟，扫码期间保持进程。输出含截图绝对路径，后续验证同样截图交用户处理。接口成功作为登录确认依据。
每个扫码状态附当前截图路径和二维码边框。向用户展示前核对二维码完整、四周留白清楚。扫码过程中保持同一个登录进程。
统一入口的 `session` 返回 `sessionStatus`。退出码 0 为有效，20 为已失效，21 为需要验证，22 为未知。

## 搜索覆盖与示例

- 餐饮券同时用品牌、券种和门店常用名发现候选。可以从品牌、品牌加「代金券」或「双人餐」以及品牌加门店别名逐步补搜。打开候选后查券对应的门店名单、截图和有效期。门店简称按品牌和实际地址核对。
- 规格商品先用通用词覆盖用户允许的范围。例如查 DDR4 时先搜「DDR4 内存条」「16g内存ddr4」，再按台式机、笔记本、频率和品牌补词。按详情和购买列表确认单根、两根起售、整套、运费与库存。咨询价和缺货价保留状态。
- 有明确的用户搜索词时原样传入，例如 `search --include-business --keyword 'dnf点卷'`。限定只搜一个词时只传一次 `--keyword`。用词形、规格或品牌别名补搜时，保留不同词的结果来源。
- 用 `search_results.currentPage` 核对连续页序，`search_complete` 表示已验证末页或该范围无结果。用 `scope` 核对关键词、卖家和地区范围。若输出 `pagination_limit`、`pagination_stopped`、`search_interrupted` 或任务提前退出，列已确认的页和未核范围。网页覆盖和商品详情、购买规格核验分别统计。去重后保留全部相关候选及发现来源。

```bash
python3 "$goofish_skill/scripts/goofish.py" search --include-business --keyword '目标品牌'
```

## 查询限速与中断

搜索、详情与购买预览接口共用请求队列，相邻业务请求至少间隔 5 秒。换词、翻页、改变搜索筛选与切换购买规格都遵守同一间隔，本机运行目录保存跨进程的间隔和冷却状态。`search_request`、`detail_request` 和 `preview_request` 中的 `startedAt` 与 `intervalMs` 可核对实际发送间隔。

遇到 HTTP 429、`RGV587_ERROR` 或安全验证时，结束本批并保留已经读取的搜索页、商品详情和购买预览。冷却至少 10 分钟，服务端给出更长的 `Retry-After` 时按更长时间处理。中断或延迟事件中的 `retryAt` 为 UTC 时间，报告时换算为北京时间。用户要求继续核对时，待冷却结束后从未完成的商品 ID 续查。页面明确要求人工验证时，交由用户完成。5 秒和 10 分钟是客户端间隔，平台触发阈值未知。

## 对话和报价

`chat-read --item 商品ID` 读取当前会话。将用户授权文字写入 UTF-8 文件，再执行 `chat-send --item 商品ID --message-file 文字文件 --request-id 本次咨询ID`。重试沿用同一 ID。
`sent_verified` 表示刷新后确认新增消息，`send_unconfirmed` 需要复查。
`not_sent` 表示已确认在发送前中断，可沿用原 ID 重试。

`quote-save --file 报价JSON文件` 接收对象。

- `stage` 固定 `seller_quote`，`id` 为商品 ID。
- `observedAt` 为读取证据的 ISO 时间。
- `specification`、`store`、`terms` 分别为规格、具体门店及条件，`skuId` 有证据时填写。无门店条件的商品可将 `store` 留空。
- `price` 为人民币金额，`reply` 为实际回复原文。
- `question` 保存对应提问，简短的肯定答复需要保留这个上下文。
- 一条回复里有多个面额时，按规格匹配对应的「售价代面额」或「售价抵面额」。同一轮单独回复的改价条件也保存。
- `confirmed` 表示已确认报价，`applicable` 表示对应需求可用，均为布尔值。
- 卖家明确表示门店不适用时传 `confirmed: true`、`applicable: false`、`price: null`，保留原话。

`observation-save --file 观测JSON文件` 接收数组。每项含 `observedAt`、`itemId`、`source`、`price`，以及 `specification`、`skuId`、`store`、`terms`、`eligible`、`evidence`。
`source` 使用 `listing`、`specification` 或 `seller_quote`。单规格已核验购买预览可作为规格观测，依据写入 `evidence`。

价格库位于运行目录 `data/price-history.sqlite3`，任务和通知队列位于 `data/workflow/workflow.sqlite3`。
商品停售、规格售罄或从完整规格列表撤下会清除相关当前价，保留最后有效价和历史。部分响应只采纳明确观测到的价格及库存。
历史序列优先使用 SKU ID。没有 SKU 时，「100 代金券」「100 元代金券」「100 元券」这类明确同义标签可对应同一面额。没有 SKU 的拒用回复只匹配没有 SKU 的报价。不同门店、使用条件及明确不同的 SKU 保持独立。

## 定时运行

将用户筛选要求写入任务文件，再执行 `task-add --name 任务名称 --prompt-file 任务文件 --every-minutes 间隔分钟 --keyword 搜索词 --channels 渠道名称`。使用 `--item 商品ID` 可巡检指定商品，同一任务也可同时指定搜索词和商品。搜索默认一页和最多五个逐条核价候选，可通过 `--pages` 和 `--candidate-limit` 调整。
候选按任务轮查，排序依据是上次核价尝试时间，首次出现的候选用发现时间排队。每轮先检查用户明确指定的商品，再检查当前搜索结果中的到期候选。

需要读取指定商品的聊天时加 `--read-replies`。用户已授权自动询价时加 `--allow-chat --chat-approval-file 本地JSON文件`，文件为商品 ID 到确切话术的对象，每个授权商品同时通过 `--item` 指定。同一任务、商品和话术共用一次发送记录。
旧任务可通过 `task-configure --id 任务ID` 补上相同的采集参数。要更新接收方时，显式传 `--channels`，会重新绑定该任务后续通知的接收方。

`task-run --id 任务ID --dry-run` 查看交给 Codex 的命令和要求，`task-run --id 任务ID` 立即巡检。
脚本先采集证据并判断登录状态，现有 ChatGPT 登录供 Codex CLI 只读分析。模型按 `scripts/report.schema.json` 选择证据，程序核验后生成通知。原始模型输出保存在 `model-report.json`，巡检结果保存在 `report.json`。

`scheduler-start` 启动调度，`scheduler-status` 查看状态，`scheduler-stop` 请求本轮完成后退出。
`tasks` 列出任务，`task-pause --id 任务ID`、`task-resume --id 任务ID` 控制后续轮次。

任务间隔从本轮结束后起算，恢复时执行到期任务，共用浏览器锁。巡检日志和报告在 `data/workflow/runs/`。
本地调度依赖 WSL 运行，定时模型调用沿用 Codex 账号当前可用额度。`scheduler-install` 可注册 systemd 用户服务，由 WSL 用户服务启动后恢复调度。WSL 实例本身的启动由宿主机管理。

## 多渠道通知

`channels` 显示配置和凭据是否存在，`channel-add --name 渠道名称 --type 渠道类型` 保存渠道。

| 类型 | 配置参数 |
|---|---|
| local | 本地通知箱 |
| webhook | `--endpoint-env 地址变量名`，可选 `--token-env 令牌变量名` |
| wecom | `--endpoint-env 企业微信机器人地址变量名` |
| bark | `--endpoint-env Bark完整地址变量名` |
| ntfy | `--endpoint-env 主题地址变量名`，可选 `--token-env 令牌变量名` |
| telegram | `--token-env 机器人令牌变量名 --chat-env 接收会话ID变量名` |

参数传环境变量名称。已有环境文件可通过 `settings.json` 的 `notification_env_file` 指定，内容采用简单的 `NAME=value` 格式。

`notify --event-id 事件ID --title 标题 --body-file 正文文件 --channels 渠道1,渠道2` 投递已授权通知，同一事件和渠道只保留一条记录。
`notifications` 查看投递状态，`notify-flush` 重试到期失败项。异常输出只记录错误类型及 HTTP 状态。
同名渠道换接收方后，原待发通知显示为 `held`，恢复原接收方后才可重试。旧队列中缺少原接收方记录的外部通知保留待核对。

## 已验证的运行细节

闲鱼网页可能隐藏多规格控件，而购买预览数据仍包含完整规格和价格，由 `goofish-purchase-options.cjs` 读取。默认选项可能是「门店咨询」「防下架」或「改价专拍」。验货宝等专用入口返回 `unsupported_preview`。单规格购买预览优先取明确的商品金额；只能读到运费和总价时，按已确认的数量和明细核对商品金额。

聊天侧边栏可能出现其他卖家的最后一句话，回读以当前聊天的消息气泡为依据。「聊一聊」链接带有商品 ID 和对方 ID，脚本会核对后进入同一后台标签页。

详情中的可用门店可能被卖家在聊天中否认，保存回复并重新判断。以前登录约一天失效仅代表该轮观测，新登录按接口重新检查。

## 回归验证

```bash
python3 -B "$goofish_skill/tests/test_workflow.py"
```

离线回归使用临时数据库，覆盖普通商品、带库存的多规格商品和带适用条件的券。进行真实查询和购买预览的复测时，可将 `GOOFISH_PRICE_DB` 指向临时 SQLite 文件，避免把样本写进日常历史。验证定时任务时使用隔离的任务数据库与本地通知箱。
