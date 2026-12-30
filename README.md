# cf-kg · 酷狗自动签到 + 金币任务 + 网易云免费听歌

一个跑在 **Cloudflare Workers** 上的个人自动化集合：酷狗概念版 VIP、酷狗音乐豪华 VIP、Worker 侧金币任务、网易云会员中心签到（成长值）+「免费听歌」云贝任务；另有一份独立的 **Python 金币脚本** 可跑在 GitHub Actions / 本地 / 青龙面板。

| 任务线 | 做什么 | 跑在哪 | 账号池（KV / Secret） | 自动执行（北京时间） |
|---|---|---|---|---|
| 概念版 VIP | 听歌领 1 天 + 广告领 8×30s，每天净得 **2 天** | Workers | `userinfo` / `state` | 01:10 起 |
| 豪华 VIP（酷狗音乐） | 5 档任务攒 5000 币换 **1 天** | Workers | `userinfo_std` / `state_std`（空则回退概念版池） | 01:20 起 |
| 金币任务（Worker 版） | 宝箱 / 餐补 / 刷币 / 金币兑豪华 VIP | Workers | `coin_state` / `coin_state_std` | 01:20 起（批次 A）、02:40 起（批次 B） |
| 网易云（会员签到 + 免费听歌） | 会员中心每日乐签领成长值（非会员跳过）→ 云贝中心看广告赚云贝 → 云贝够 4500 兑换 1 天 | Workers | `netease_users` / `netease_state` | 00:10 起 |
| 每日金币脚本 | 金币签到、任务、1105 挂机、翻倍链…（`--target` 档位） | GitHub Actions / 本地 / 青龙 | 仓库 Secret `KGGNB` | 每天 00:05 |

> Worker 侧全部流程由**队列调度器**推进：只保留 **1 条 cron**（每 5 分钟一次），每次最多 **24 个子请求**；每日计划由 tick 按北京时间判断到期后入队，进度全部落 KV，可跨 tick 续跑。
>
> 网易云任务每天先走会员中心（EAPI）：查成长值 → 黑胶乐签任务列表 → 每日签到 → 一键领取成长值（非会员自动跳过）；再走云贝中心「免费续会员」：`home/core` 读余额/商品 → 仅当商品是「黑胶VIP天卡（core_vip）」时，云贝不足走「赚云贝」激励视频（一条广告约 19 秒，+600~1400 云贝）→ 余额够当前价才下单兑换 1 天；非会员（免费听歌）只攒云贝不兑换，黑胶SVIP升级天卡（已下架）直接跳过。兑换中心一日卡已删除，不再查询/下单。云贝链路走 **XEAPI**（X25519 + HKDF + AES-GCM 动态密钥，纯 WebCrypto 复刻 `libAegisSDK.so` 9.6.48），会员中心走 **EAPI**（纯 WebCrypto AES-ECB）。

移植自 [develop202/kgcheckin](https://github.com/develop202/kgcheckin)（Actions 版），API 层参考 [MakcRe/KuGouMusicApi](https://github.com/MakcRe/KuGouMusicApi)。

---

## 目录

- [一、功能一览](#一功能一览)
- [二、部署（Cloudflare Workers）](#二部署cloudflare-workers)
- [三、使用](#三使用)
- [四、功能详解](#四功能详解)
  - [5. 企业微信推送（可选）](#5-企业微信推送可选)
  - [6. 自动补 token（可选）](#6-自动补-token可选)
- [五、每日金币脚本（Actions / 本地 / 青龙）](#五每日金币脚本actions--本地--青龙)
- [六、扫码添加账号](#六扫码添加账号)

---

## 一、功能一览

### 1. 概念版 VIP（酷狗概念版）

| | 概念版 VIP |
|---|---|
| 每天做什么 | 听歌领 1 天 + 广告领 8 次（每次间隔 30 秒），净得 **2 天** |
| 接口 | `/youth/*`（appid 1005 / clientver 20489） |
| 扫码客户端 | 酷狗概念版 APP |
| 账号池（KV） | `userinfo` / `state` |
| 自动执行 | 北京时间 **01:10** 起 |

### 2. 豪华 VIP（酷狗音乐）

| | 豪华 VIP |
|---|---|
| 每天做什么 | 做 5 档任务，每档 1000 币，攒 **5000 币** 换 **1 天** |
| 接口 | `/mstc/musicsymbol/v1`（taskid 2238 / gift 3518） |
| 扫码客户端 | 酷狗音乐 APP（不扫则回退概念版账号池） |
| 账号池（KV） | `userinfo_std` / `state_std` |
| 自动执行 | 北京时间 **01:20** 起 |

### 3. 金币任务（Worker 版）

| | 金币任务 |
|---|---|
| 每天做什么 | 金币签到、看视频/推广任务、宝箱 1105、餐补 1108、金币兑换豪华 VIP |
| 接口 | 与豪华 VIP 共用网关与签名（`/task/*`、`/user/info`、`/lottery/exchange`、`/gift/excharge`） |
| 自动执行 | 01:20 起批次 A、02:40 起批次 B（每步 1 个请求，跨 tick 续跑） |
| 说明 | 兑换阶梯 3518 → 3422 → 3458 → 3408，每天最多兑 2 天 |

### 4. 网易云（会员中心签到 +「免费听歌」云贝中心）

| | 会员签到 + 免费听歌 |
|---|---|
| 每天做什么 | ① 会员中心查成长值 → 黑胶乐签任务 → 每日签到 → 一键领取成长值（非会员跳过）；② `home/core` 读余额/商品/广告入口 → 仅「黑胶VIP天卡（core_vip，免费续会员）」参与：云贝不足看「赚云贝」激励视频 → 余额 ≥ 当前价（如 4500）下单兑换 1 天 → 下一档（8000…）继续，最多 6 轮；免费听歌仅攒云贝不兑换，黑胶SVIP升级天卡（已下架）直接跳过 |
| 接口 | 会员中心 EAPI：`vipnewcenter/app/level/growhpoint/basic`、`vip-center-bff/task/list`、`vip-center-bff/task/sign`、`vipnewcenter/app/level/task/reward/getall`（失败回退同路径 WEAPI）；云贝全链路 XEAPI（`src/netease/xeapi.js`）：`pointmall/point/home/core`、`ad/get`、`ad/start/info/upload`、`ad/monitor/click`、`ad/monitor/incentive/video`、`ad/listening/rights/gain`；下单 `POST /api/ordering/web/digital`（明文表单 + `X-antiCheatToken` 头） |
| 扫码客户端 | 网易云音乐 APP |
| 账号池（KV） | `netease_users` / `netease_state` |
| 自动执行 | 北京时间 **00:10** 起，快进模式一条广告 1 个 tick（约 19 秒） |
| 已知限制 | 下单需要 App 风控 `checkToken`（易盾 WatchMan SDK 下发，约 170~174 位 hex，一次有效），缺失返回 `407 需重新验证身份`；纯 JS 复刻 native 已被服务端风控证伪。支持 KV `netease_check_token`（单枚）/ `netease_check_tokens`（token 池，由 GitHub Actions 定时预铸写入），或配置 `mint_endpoint` 指向 `mint-server/`（unidbg 纯云端铸造）实现下单前即时铸造，详见[自动补 token](#6-自动补-token可选) |

### 5. 每日金币脚本（独立，不占 CF 额度）

`scripts/kgcoin.py`：金币签到、任务收割、1105 挂机、翻倍链、翻牌、盲盒、福利中心；跑在 GitHub Actions / 本地 / 青龙面板（Python 3.7+，仅标准库）。详见[五、每日金币脚本](#五每日金币脚本actions--本地--青龙)。

---

## 二、部署（Cloudflare Workers）

三种方式效果一样：代码在 Cloudflare 跑、每 5 分钟一次 cron、token 存自己的 KV。部署 Worker 本身**只需要一个免费 Cloudflare 账号**，不需要 GitHub Token / CLI。网易云 `checkToken` 的可选自动补货使用仓库内置的 GitHub Actions（见[自动补 token](#6-自动补-token可选)，仅方式 A / C 的 GitHub 仓库可用）；不启用也不影响其它任务。

> ⚠️ 大陆网络下 `workers.dev` 域名可能打不开（DNS 污染 / 连接重置）。这不影响 Worker 运行和定时任务，只是网页打不开；绑定**自定义域名**即可解决。

### 方式 A：Fork + 网页导入（推荐，全程零命令行）

适合 fork 本仓库的人，上游更新点一下 **Sync fork** 即自动重新部署。

1. **创建 KV**：[Workers & Pages → KV](https://dash.cloudflare.com/?to=/:account/workers/kv) → Create namespace → 名字随意（建议 `KG_KV`）→ 记下它。
2. **Fork 本仓库**：GitHub 页面右上角 **Fork** → Create fork。
3. **填 KV id**：打开你 fork 的仓库 → `wrangler.jsonc` → 编辑，把

   ```jsonc
   "id": "REPLACE_WITH_KV_NAMESPACE_ID"   // 换成第 1 步创建的 KV id（32 位字符串）
   ```

   → **Commit changes**。必须做，否则构建失败。
4. **导入部署**：[Workers & Pages → Create → Import a repository](https://dash.cloudflare.com/?to=/:account/workers-and-pages/create/import) → 授权并选你 fork 的仓库 → 构建配置保持默认（识别 `wrangler.jsonc`）→ Deploy。cron 写在 `wrangler.jsonc` 里，随部署自动生效（已不需要 `nodejs_compat`）。
5. **完成**：访问 `https://<你的子域>.workers.dev` → `/login` 扫码添加账号。

### 方式 B：单文件粘贴（不用 fork、不用命令行）

代码已打包成自包含单文件：[`standalone/index.js`](standalone/index.js)（含全部源码 + `qrcode` 依赖，无任何密钥/ID）。

1. **创建 KV**：同方式 A 第 1 步。
2. **建 Worker**：[Workers & Pages → Create → Start with Hello World](https://dash.cloudflare.com/?to=/:account/workers-and-pages/create) → **Edit code** → 全选删除默认代码 → 粘贴 `standalone/index.js` 全部内容 → Deploy。
3. **补 2 项平台配置**（代码写不了，必须面板点）：

   | 位置 | 操作 |
   |---|---|
   | Settings → **Bindings & Variables** → Add | KV Namespace，变量名必须是 `KG_KV`，选第 1 步的 namespace |
   | Settings → **Triggers** → Cron Triggers | 添加 1 条并 Deploy：`1,6,11,16,21,26,31,36,41,46,51,56 * * * *` |

4. **完成**：打开 `/login` 扫码。

> 缺任一项的表现：缺 KV → 页面 500 / 任务不存数据；缺 cron → 不会自动跑（只加这一条即可，它同时负责推进队列和判断每日计划到期）。缺点：上游更新后需重新复制粘贴。

### 方式 C：本地 wrangler

前置：Node.js 20+、Cloudflare 账号。

```bash
git clone https://github.com/<你的用户名>/cf-kg.git && cd cf-kg
npm install

# 1. 创建 KV namespace，把返回的 id 填进 wrangler.jsonc 的 kv_namespaces[0].id
npx wrangler kv namespace create KG_KV

# 2. 登录
npx wrangler login

# 3. 部署（cron 随配置一起生效）
npm run deploy
```

改动源码后重新 `npm run deploy`。重新生成方案 B 的单文件：`npm run build:standalone`（等价于 `wrangler deploy --dry-run --outdir standalone --minify`）。

### 定时与执行时间

```jsonc
// wrangler.jsonc
"crons": ["1,6,11,16,21,26,31,36,41,46,51,56 * * * *"]
// 每 5 分钟（:01/:06/.../:56）触发一次 → 推进队列，每次 ≤24 子请求
// 每日计划在 tick 内按北京时间判断到期后入队：
//   ≥ 00:10 → 网易云：会员中心乐签/成长值领取（非会员跳过）→ 免费听歌：home/core → 赚云贝广告 → 余额够则下单兑换 1 天
//   ≥ 01:10 → 概念版签到
//   ≥ 01:20 → 豪华 VIP 5 档 + 金币批次 A
//   ≥ 02:40 → 金币批次 B + 再尝试一轮兑换
```

- 只保留 1 条 cron：免费版每账号只有 5 条 cron 额度；每日计划合并进 tick 的到期判断，错过某个 tick 下一个 tick 会补上。
- 实际完成时间取决于队列长度：单账号约上午跑完；账号越多越慢（子请求日上限 144 tick × 24）。

---

## 三、使用

1. 打开 `/login`，页面有**三张二维码卡片**：概念版卡片用**酷狗概念版 APP** 扫，酷狗音乐卡片用**酷狗音乐 APP** 扫，网易云卡片用**网易云音乐 APP** 扫；二维码 2 分钟有效，扫错卡片会提示「类型不匹配」。
2. 扫码成功后 token 自动存入对应账号池，跳到状态页。
3. 状态页分「概念版」「豪华 VIP」「网易云音乐 · 免费听歌」三个板块；**手动按钮**会把对应任务加入队列并立刻推进（流式返回日志），剩余步骤由每 5 分钟一次的 tick 自动续跑。
4. 状态页「金币任务」面板展示今日收益、账户余额、今日兑换天数、宝箱/餐补次数。
5. 「账号管理」按板块分开展示（昵称脱敏），删除后登录态立即从对应 KV 移除。

**免费计划限制（已按此设计）**：每次调用 10ms CPU、50 个子请求，KV 每天 1000 次写。旧实现一条 cron 跑完整条流程（几十个子请求、20~60ms CPU）有超限风险；现在是**持久化队列 + 小步推进**：

- 1 条 cron、每 5 分钟、每次 ≤24 子请求
- 每日定点计划（00:10 网易云 / 01:10 概念版 / 01:20 豪华 VIP + 金币 A / 02:40 金币 B）按北京时间入队，每天只入队一次
- 网易云任务**快进模式**：一次调用内连续跑完一条广告的完整链路（含 9s/8s 等待），约 19 秒 / 条
- cron 用量 1/5（免费版每账号共 5 条）

---

## 四、功能详解

### 1. 概念版 VIP 签到

状态机：`detail → refresh(仅周日) → listen → ad×8 → vipdetail`，每步 1 个请求，进度存 `queue.jobs[].cur`。

- `130012` = 今日已领取（听歌）；`30002` = 今日广告次数用光；`11002` = 未登录（token 失效或平台参数错）；`20006` = 签名错误
- 周日刷新 token 后写回 KV

### 2. 豪华 VIP（`src/kugou/svip.js`）

接口在 `https://gateway.kugou.com/mstc/musicsymbol/v1`：

| 接口 | 作用 | 签名 |
|---|---|---|
| `GET /task/info?taskid=2238&source=5` | 今日进度、单档金币、礼品 id、兑换状态 | web 盐，`clienttime` 毫秒 |
| `GET /gift/detail?gift_id=3518` | 需要多少币、周/日/账号上限、兑换间隔 | android 盐，`clienttime` 秒 |
| `POST /task/submit` | 完成一档，`show_coins=1000`，带 `ticket` | android 盐 |
| `POST /gift/excharge` | 用攒够的币兑换 1 天豪华 VIP | web 盐 |

- 5 档 × 1000 币 = 5000 币换 1 天；每步 1 个请求，跨 tick 续跑
- 设备参数：`uuid=userid`、`mid=十进制(md5(userid))`、`dfid=-`；`task/submit` 的 `ticket = md5(userid + 2238 + 秒 + "t6us8yan^mEtWj7P")`
- `61016` = 今日已领（按已领取处理）；`11005` = 无领取资格；`11002` = token 失效，自动 `/v5/login_by_token` 刷新一次并写回 KV

### 3. 金币任务（Worker 版，`src/kugou/coin.js` + `src/coin.js`）

| 接口 | 作用 |
|---|---|
| `POST /task/submit` | 领任务奖励（完整 body + `ticket`） |
| `POST /task/signon` | 金币签到，body `{"code":"YYYYMMDD"}`，7 日阶梯 100→450 |
| `GET /task/info?taskid=` | 单任务进度：宝箱冷却、餐补时段、已领次数 |
| `GET /user/info` | 金币余额 / 总收益 |
| `POST /lottery/exchange` | 看广告换 1 次抽奖（`{"way":"ad"}`） |
| `POST /gift/excharge` | 兑换豪华 VIP |

- `task/submit` 完整 body：`{taskid,show_coins,show_miles,user_label,is_vip,extra,framework,appver:1069,ticket}`；只传 `taskid` 返回 `50054`
- `ticket = md5(userid + taskid + 秒级时间 + "t6us8yan^mEtWj7P")`
- 餐补 1108 额外传 `meal_id`（早 1 / 午 2 / 晚 3 / 宵夜 4），服务端 `state=0` 即可领
- 自动任务：签到、看视频 9（≤24 次）、应用推广 45、新人 1109、抽奖 1107、宝箱 1105（每 10 分钟）、餐补 1108、浏览类各 1 次
- `50003 / 50053 / 50048 / 50054 / 11005` 视为当日上限并停手；其它异常只停本轮，下一轮重试
- 兑换阶梯：`3518`（5000 币/天）→ `3422`（10000）→ `3458`（10000）→ `3408`（10000），每天兑满 2 天即止，`61016` 顺延下一个礼品
- 进度存 KV `coin_state` / `coin_state_std`，跨天自动重置

### 4. 网易云（`src/netease/eapi.js` + `vip.js` + `xeapi.js` + `yunbei.js` + `task.js`）

状态机（每步 1 个请求，快进模式一次调用可连跑多步）：

```text
vipSign(会员中心：growhpoint 查资格/成长值 → task/list 找「黑胶乐签」→ task/sign 签到
        → reward/getall 一键领取成长值（EAPI 失败回退 WEAPI）→ growhpoint 复核成长值；
        已打卡则跳过签到；非会员 latestVipStatus!==1 直接跳过并记「非会员，跳过会员中心签到」)
  → listen(home/core：余额 / 商品 price、skuId、eSource / 广告入口 yunbeiAdInfo)
  → adGain(赚云贝：ad/get → start → click×2 → incentive/video → rights/gain → home/core 复核到账)
  → exchange(余额 ≥ price：POST /api/ordering/web/digital → home/core 复核价格/余额)
  → 下一阶段（价格变 8000…，最多 MAX_EXCHANGE_ROUNDS=6 轮）→ done
```

- **会员中心签到 / 成长值（`vip.js`，2026-12-30 真实账号实测）**：
  - `POST /eapi/vipnewcenter/app/level/growhpoint/basic` → `data.userLevel.{latestVipStatus, growthPoint, levelName}`，`extJson` 含 `todayScore/currentDay/monthTaskTotalScore`；`latestVipStatus === 1` 表示黑胶会员有效，非会员不调任务/签到接口；
  - `POST /eapi/vip-center-bff/task/list` → `missionId=-500` 或标题含「乐签」即每日乐签；`status=100` / 按钮「已打卡/已完成」表示今日已签；
  - `POST /eapi/vip-center-bff/task/sign`（`{header:{}, isNew:"1", e_r:true}`）→ `code=200 && data=true`；重复签到同样返回 `data=true`，因此必须先查任务状态再决定是否签到（实测账号 1497142639：签到后成长值 37350→37353 `+3`，`task.status` 10→100）；
  - `POST /eapi/vipnewcenter/app/level/task/reward/getall` → `data.result=true`，失败回退 WEAPI `/weapi/vipnewcenter/app/level/task/reward/getall`；
  - 旧接口 `/eapi/vipnewcenter/app/user/sign/info` 当天返回 `recordId=0`，不能用来判定今日是否已签，仅作参考；
  - 结果写入 `netease_state.results[]`：`vipSignText/vipSigned/vipSignedNow/vipGrowthPoint/vipGrowthDelta`，汇总字段 `vipSigned/vipSignedNow/vipGrowthDelta`；
  - EAPI 响应处理修复：服务端加密响应首字节可能恰为 `0x7b`/`0x5b`（`{`/`[`），`eapi.js` 先尝试明文 JSON，失败后若长度为 16 的倍数再 AES-ECB 解密，避免未登录密文包被误判为非 JSON。

- **查状态**：`POST /xeapi/pointmall/point/home/core` → `data.yunbeiBalance`、`data.products[0].product.{price,skuId,name}`、`data.products[0].esource`、`data.yunbeiAdInfo.{amount, baseSource:515, actionUrl(含 preExtraInfo), limit}`。余额 ≥ `price` 进兑换；否则看广告；`limit=true` 或没有 `actionUrl` 即「今日广告已达上限」收尾。
- **赚云贝**（`source=515`，一条广告约 +600~1400 云贝，完整链路约 19 秒）：
  1. `POST /xeapi/ad/get?type_ids=["400002_0"]`，`adextjson` 带 `source`、`preExtraInfo`（来自 `actionUrl` 的 `ext`）和真机设备档案 → 广告对象（`extJson.contextInfo`、`generalRightsInfo`、`adSponsor`、`extMonitor`、`extMonitorInfo` 等）；
  2. `POST /xeapi/ad/start/info/upload`（`dev_info` + `incentive_video{stageType:1}` + `ad_data`）；
  3. 等 ≥9s（服务端 `clickStayTime=8`）后 `POST /xeapi/ad/monitor/click`（`action_id=10` 与 `12`，`channel=music`）；
  4. 等 ≥8s 后 `POST /xeapi/ad/monitor/incentive/video`（`stageType:2`）；
  5. `POST /xeapi/ad/listening/rights/gain`：`reqParam` 是 24 个字段的大对象（`reqUid=contextInfo.req_id`、`contextInfo`、`generalRightsInfo`、`appInfo`、`preExtraInfo`、`rightsExtJson`、`ext`、`exposureTime`/`clickTime`、`adPosition=400002`、`creativeType=2`、`rightsGainMethod=4`…），`code=200 && data.gainFlag=true` 才算成功；再查一次 `home/core` 确认余额增加。
- **下单兑换**：`POST /api/ordering/web/digital`（**明文表单**，不是 xeapi/eapi；2026-12-28 真机 Frida 抓包确认），请求头带 `X-antiCheatToken: <token>`、`X-MUSIC-LOC-SITE: 300_rn-cloudshell-center@index`、`cm_no_encrypt_native_tag_20220105: false`，表单里再带一份同值 `checkToken`：

  ```text
  business=YunBei
  paymentMethod=4
  digitalResources=[{"business":"YunBei","quantity":1,"skuID":<product.skuId>}]
  ext={"sceneCode":"YB00102","eSource":<products[0].esource>,"price":<当前价>}
  from=h5
  checkToken=<风控 token>
  ```

  - `skuId/eSource/price` 必须取 `home/core` 当前值（不同账号可能是「黑胶VIP天卡 684240500 / core_vip」、「黑胶SVIP升级天卡 684118651 / core_vip_svip」或「免费听歌时长24小时 688166012 / core_normal」）。
  - **每天只兑换「免费续会员」这一项**（判断见 `isFreeRenewalProduct()`）：仅 `eSource=core_vip` / 商品「黑胶VIP天卡」会走广告攒云贝并下单兑换；`core_normal`「免费听歌时长24小时」仅继续攒云贝、不兑换；`core_vip_svip`「黑胶SVIP升级天卡」已下架，直接跳过（不兑换、不刷广告、不报错）。原兑换中心一日卡（`pointmall/product/search/list` → `product/detail`，6000 云贝）链路已整体删除。
- **`checkToken` 风控**：`checkToken` 缺失或已用返回 `407 为保障交易安全，需重新验证您的身份信息`；它由易盾 WatchMan SDK 向 `https://ac.dun.163.com/v2/m/b` 申请下发（真机抓取约 174 位 hex、unidbg 铸造 170 位 hex，均一次有效，重放被拒 `430 replay attack`），可从 App 任意带 token 的请求里抓取，或在 root 手机上 Frida 调 `WatchMan.getToken(9876)` 现取（返回值字段 `c`）。
  - **单枚注入**：Worker 读 KV `netease_check_token` → `user.checkToken` → `exchangeListen`，实测注入后接口通过风控并成功兑换。
  - **预铸池（当前方案）**：KV `netease_check_tokens` 为 JSON 数组；`scheduler.js` 下单时调用 `takeCheckToken()` 弹出一枚并写回剩余 token，一枚仅用于一次兑换尝试。日常由 GitHub Actions 定时批量铸造并写入，详见[自动补 token](#6-自动补-token可选)。
  - **root 手机手工补货**：`.capture/mint_token.py <数量> [间隔秒]` 批量预铸（写 `tokens_pool.json`），再把 JSON 数组写入 KV `netease_check_tokens`。
- **Cookie 注意**：KV 里扫码存的 Cookie 带 `os=pc`，走 XEAPI 服务端会返回空包；`normalizeXeapiCookie()` 归一化成 `os=android; appver=9.6.48`（KV 原值不改）。
- **快进模式**：`stepNetease` 一次调用内最多连续推进 `MAX_STEPS_PER_CALL=8` 步（含 9s/8s `sleep`）；`AD_GAIN_MIN_INTERVAL_MS=30s` 只防同 tick 连点。
- 任意阶段 `code=301` 判「Cookie 失效」并终止；其余异常记 warning 并降级；结果写入 KV `netease_state`（字段：`vipSignText/vipSigned/vipSignedNow/vipGrowthPoint/vipGrowthDelta`、`adGainCount/adGainAmount/dayVipCost/dayVipCoins/dayVipText/exchanged/exchangeCount/exchangeText` 等）。

### 5. 企业微信推送（可选）

`src/notify.js`：任务完成时向企业微信群机器人推送 markdown 播报，覆盖 **网易云会员签到/成长值/云贝兑换、酷狗概念版、酷狗音乐（豪华 VIP）** 成功/失败结果；从 `netease_check_tokens` 池取 token 后剩余 **5 枚** 或 **0 枚** 时额外推送续 token 提醒。推送失败只记日志，不影响主流程。

配置（任选其一，支持完整 URL 或 `key=` 后面的字符串）：

```bash
# KV（推荐，可随时改）
npx wrangler kv key put wecom_webhook '<企业微信群机器人 key 或完整 URL>' --binding KG_KV --remote
# 或 Worker Secret
npx wrangler secret put WECOM_WEBHOOK
```

优先级：KV `wecom_webhook` > 环境变量 `WECOM_WEBHOOK`；未配置则不推送。

### 6. 自动补 token（可选）

Worker 是 V8 隔离环境，无法直接运行 Frida / 访问 Android 设备。`scheduler.js` 下单兑换前取 `checkToken` 的顺序：

1. 配置了 KV `mint_endpoint` 时，先向铸造服务**即时请求 1 枚新鲜 token**（失败则回退第 2 步）；
2. 从 KV 预铸池 `netease_check_tokens`（JSON 数组）取出排在前面的一枚（新 token 在数组最前），并把剩余数组写回 KV；
3. 兑换接口返回 `407 / 420 / 430` 时，自动再从池中换下一枚重试，**最多重试 3 次**（固定注入的 `netease_check_token` 不重试）；
4. 池子剩 **5 枚** 或 **0 枚** 时：配置了 `mint_endpoint` 会尝试批量补货，未配置则发企业微信续 token 提醒。

池规则：合并写入时新 token 排在数组最前、去重、只接受 `/^[0-9a-f]{100,}$/i`，上限 **120 枚**。

#### 方案 A（当前采用，零服务器免卡）：GitHub Actions 预铸 → Worker KV

`.github/workflows/mint-tokens.yml` 在 GitHub Actions 的 Windows runner 上构建并启动 `mint-server`（unidbg），一次铸造一批 checkToken，再通过 Worker 的 `POST /api/mint/pool` 写入 KV `netease_check_tokens`。**不需要任何常驻服务器、容器或信用卡。**

| 项 | 说明 |
|---|---|
| Runner | `windows-latest`（`unicorn:1.0.15` 的 `natives/linux_64/libunicorn_java.so` 在 Linux 上 dlopen 报 `undefined symbol: helper_div_i32`，Linux runner 不可用；Windows 原生库实测正常） |
| 流程 | `mvn -q -B -DskipTests package` → 启动 `mint-server`（随机 `MINT_SECRET`、`PORT=18787`）→ 轮询 `/health` → `POST /mint` → 校验 hex → `POST {MINT_PUSH_URL}` |
| 每次数量 | 默认 **20 枚**（`workflow_dispatch` 的 `need` 可填 1~50；单次 `/mint` 上限 50） |
| 定时 | `*/10 15-16 * * *`（北京 23:00~00:59 每 10 分钟一批，覆盖 00:10 兑换窗口）+ `17 */2 * * *`（其余时段每 2 小时一批）；GitHub 定时可能延迟 5~15 分钟 |
| 手动补货 | Actions → **预铸网易云 checkToken** → Run workflow，`need` 默认 `20` |
| 写入接口 | Worker `POST /api/mint/pool`，请求头 `x-mint-secret` 与 KV `mint_push_secret` 比对（未配置该 KV 时接口返回 503） |
| 安全 | 仓库 Secret `MINT_PUSH_SECRET`（与 KV `mint_push_secret` 相同）；Variable `MINT_PUSH_URL`（可选，默认 `https://<你的 Worker 域名>/api/mint/pool`）；日志与响应不打印完整 token |

首次在自己的 fork 中启用：

1. 生成随机密钥并写入 Worker KV：

   ```bash
   npx wrangler kv key put mint_push_secret '<随机密钥>' --binding KG_KV --remote
   ```

2. GitHub 仓库 → **Settings → Secrets and variables → Actions**：
   - **Secrets**：`MINT_PUSH_SECRET` = 上面的 `<随机密钥>`；
   - **Variables**（可选）：`MINT_PUSH_URL` = `https://<你的 Worker 域名>/api/mint/pool`。
3. 去 Actions → **预铸网易云 checkToken** → **Run workflow** 手动跑一次，确认日志出现 `已写入 KV token 池`。

**已验证（2026-12-28 实测）**

- Actions run 全步骤成功（`windows-latest`），单次铸造 20 枚 170 位 hex token；推送后 KV 池 40 枚（20 枚新 token 在前 + 20 枚旧池 token 在后）；
- 取 KV 池首枚新 token 对测试账号 `1414155062` 下单：返回 `400 云贝余额不足`（而非 `407 需重新验证身份`），风控通过（该枚已消耗并从池中移除）；
- token 有效期探测（同一账号逐枚试单）：铸造后 **+5 / +10 / +15 / +20 分钟** 仍通过风控（均 `400 云贝余额不足`），更长间隔探测持续进行；
- 说明：非实时铸造，token 在 Actions 运行完成时生成并写入 KV；若 Actions 延迟严重或前端 token 失效，兑换重试逻辑会继续消耗池内后续 token；池耗尽才返回 `407`。公开仓库 Actions 分钟数免费；仓库 60 天无提交会暂停定时任务。

#### 方案 A2（可选，实时铸造，需绑卡）：`mint-server/` + Render 免费容器

用 `unidbg` 直接模拟执行 `libnetmobsec-4.4.7.so` 的 JNI 入口（`w238jfd9349jdj394` 生成 `/v2/m/d` 请求体 → 服务端下发 `dt` → SDK `q.b` 编码 `{r:5,d:dt,b:seed}` 得到 170 位 hex checkToken），不依赖 root 手机、Frida 或 Android 设备。Cloudflare Workers 是 V8 隔离环境无法直接跑 JVM/native，但可把 `mint-server` 部署在 **Render** 免费 Web Service（Docker，512MB 内存 / 0.1 CPU / 750 小时/月；**实测 2026-12-28 创建服务时平台强制要求绑卡做 $1 临时预授权，不可跳过**；15 分钟无请求会睡眠，冷启动约 1 分钟）：

1. Fork 本仓库到 GitHub；
2. Render 控制台 → **New → Blueprint** → 选择本仓库（自动读取根目录 `render.yaml`，`rootDir: mint-server`）；或手动 **New → Web Service** → 选仓库 → Root Directory 填 `mint-server` → Runtime 选 Docker → Instance Type 选 Free；
3. 环境变量 `MINT_SECRET` 填自定义密钥，等待构建完成，得到 `https://xxx.onrender.com`；
4. 写入 KV：

   ```bash
   npx wrangler kv key put mint_endpoint 'https://xxx.onrender.com/mint' --binding KG_KV --remote
   npx wrangler kv key put mint_secret '自定义密钥' --binding KG_KV --remote
   ```

Worker 的 tick 每 5 分钟顺带 GET `/health` 保活（避免 Render 15 分钟空闲睡眠导致兑换时冷启动；750h/月够单实例 24×7，约 744h）。若不想保活也可删掉 `src/index.js` 里的 `warmMintEndpoint` 调用，靠 60 秒超时兜底冷启动。

其他免费/低成本容器选择：

| 平台 | 免费额度 | 说明 |
|---|---|---|
| Koyeb | 1 个免费 Web Service，512MB / 0.1 vCPU | 闲置 1 小时缩容；需绑卡（$29 预授权占位） |
| Northflank Sandbox | 2 个免费 Service，$20/月资源额度 | 不休眠；需绑卡 |
| Google Cloud Run | 每月免费额度，按请求唤醒 | 需开通 Cloud Billing（绑卡） |
| Cloudflare Containers | 无免费额度 | 需要 Workers Paid（$5/月最低）；免费版 Worker 不能跑 JVM |
| Oracle Cloud Always Free | 4 核 24GB ARM 虚拟机 | 实际是服务器；需绑卡且可能抢不到库存 |
| Back4App Containers | 256MB 内存 | 对本服务偏紧（实测 RSS 约 130MB，构建/峰值有风险）；免费实例可能约 60 分钟停止/重启 |
| Hugging Face Spaces | 新免费账号 Docker Space 可能需 PRO（$9/月） | 2026 年起不推荐作为免费首选 |

本地运行 / Docker 构建（`-Xmx256m` 与本机 `-Xmx128m` 实测均可正常铸造，RSS 约 126~130MB）：

```bash
# 构建（JDK 17 + Maven）并本地启动；Windows 下 -Dso= 必须用绝对路径
cd mint-server
mvn -q -DskipTests package
MINT_SECRET='自定义密钥' PORT=8787 java -Xmx256m -Dso=/abs/path/to/libnetmobsec-4.4.7.so -jar target/mint-server.jar
# 或 Docker
docker build -t kg-mint . && docker run -d -p 8787:8787 -e MINT_SECRET='自定义密钥' kg-mint
# 本地配置 Worker（地址需公网 HTTPS 或经反代/隧道暴露）
npx wrangler kv key put mint_endpoint 'https://你的铸造服务地址/mint' --binding KG_KV --remote
npx wrangler kv key put mint_secret '自定义密钥' --binding KG_KV --remote
```

#### 方案 B（备选）：root 手机 / 云手机上的 `.capture/mint_server.py`

Frida 调 `WatchMan.getToken(9876)` 实时铸造：

```bash
# 设备上（Termux，frida-server 已启动、网易云 App 在前台）
MINT_SECRET='自定义密钥' python mint_server.py 8080
npx wrangler kv key put mint_endpoint 'https://你的设备地址/mint' --binding KG_KV --remote
npx wrangler kv key put mint_secret '自定义密钥' --binding KG_KV --remote
```

未配置 `mint_endpoint` 时仅使用 KV 预铸池；池子见底时只发企业微信续 token 提醒，不影响现有流程。

---

## 五、每日金币脚本（Actions / 本地 / 青龙）

`scripts/kgcoin.py`：金币签到、任务收割、1105 挂机、翻倍链、翻牌、盲盒、福利中心。**不经过 Cloudflare Worker，不占任何 CF 额度**。

### 目标档位（`--target`）

| 档位 | 目标 | 请求间隔 | 翻倍链 | 任务 9/45/1105 上限 | 多账号 |
|---|---|---|---|---|---|
| `1w` 保守 | 10,000 | 2.5~5s | ≤4 档 | 5 / 2 / 8 轮 | 串行 |
| `10w` 中等（默认） | 100,000 | 1.8~3.5s | ≤8 档 | 25 / 8 / 20 轮 | 并发 ≤3 |
| `25w` 激进（原版） | 250,000 | 1.2~2.5s | ≤12 档 | 60 / 15 / 35 轮 | 并发 ≤10 |

- 自定义值（`--target 5w` / `--target 50000`）：按给定数值停止，节奏取「不小于目标的最小档」
- 达标后任务与 1105 循环立即停止；统计口径：任务提交 + 1105 循环金币
- `--serial` / `--parallel` 可强制串行/并发

### GitHub Actions

已内置 `.github/workflows/coin.yml`：每天 **UTC 16:05（北京 00:05）** 自动运行；也可 **Actions → 每日金币任务 → Run workflow** 手动触发（选档位与模式 `full` / `once` / `info`）。

| 类型 | 名称 | 值 |
|---|---|---|
| Secret（必填） | `KGGNB` | 账号串，多账号用 `&` 或换行分隔 |
| Variable（可选） | `KGGNB_TARGET` | 定时跑的默认档位，不填按 `1w` |

- 未配置 `KGGNB` 时任务直接失败报错；fork 后需 **Enable actions**；fork 60 天无提交会自动暂停定时
- 单 job 上限 6 小时：`1w` / `10w` 远在限制内；`25w` 满 35 轮可能贴边

### 本地 / 青龙面板

```bash
python scripts/kgcoin.py --target 1w            # 保守档
python scripts/kgcoin.py --target 10w --info    # 查看账号与任务状态（不跑任务）
python scripts/kgcoin.py --target 10w --once    # 只跑一轮，不挂机 1105
python scripts/kgcoin.py --test                 # 签名自检（无网络）
```

青龙：定时 `5 0 * * *`，环境变量 `KGGNB=备注#token#userid`（多账号 `&` 或换行）、`KGGNB_TARGET=1w`。

单账号格式（详见脚本头部注释）：

```text
备注#token#userid#mid#dfid#devid[#t2][#uni_verify_str]   # 标准
备注#token#userid                                        # 简写，缺的设备字段自动推导
token#userid                                             # 最简
token=xxx;userid=yyy;mid=zzz...                          # 键值对
```

### 风控建议

- 新账号或有风控迹象 → 先 `1w` 跑几天观察，再逐步升 `10w`
- `25w` 保留原版激进参数，仅建议了解风险后使用
- 金币增长异常变慢 / 接口频繁报错 = 可能被限制，降档并停跑几天

---

## 六、扫码添加账号

### Worker 网页扫码（三张卡）

打开 `/login`：

- 概念版卡片 → 用**酷狗概念版 APP** 扫
- 酷狗音乐卡片 → 用**酷狗音乐 APP** 扫
- 网易云卡片 → 用**网易云音乐 APP** 扫（`/weapi/login/qrcode/unikey` 申请、`/weapi/login/qrcode/client/login` 轮询，803 后自动提取 Cookie 并调用 `/weapi/w/nuser/account/get` 取 uid/昵称存 KV）

扫码成功 token 自动入对应账号池（支持多账号，按 uid 去重）；页面与日志只显示脱敏昵称与不透明 id，**Cookie/token 不会返回给前端、不会写入日志**。Cookie 失效（`code=301`）时提示重新扫码。

### 金币脚本扫码（Actions 内）

一次性前置：创建 classic 令牌（勾 `repo`）→ 仓库 Secret `KGGNB_PAT`。每次加账号：**Actions → 扫码登录添加账号 → Run workflow** → 打开本次运行页面 **Summary** 里的二维码图片 → 用**酷狗概念版 APP** 扫码确认 → 流水线自动 `校验账号(--info) → 写入 Secret KGGNB`。

- 账号串只写入文件并直接进 Secret，绝不打印；二维码约 2 分钟有效
- 二维码 PNG 推到独立分支 `qr-image`（单文件、每次覆盖），直链用 commit SHA 定位
- 私有仓库 fork 无法用 raw 直链，请用运行页 **Artifacts → login-qr → qr.png**

### 金币脚本扫码（本地）

```bash
pip install qrcode                      # 可选：装了才有终端字符二维码
python scripts/kglogin.py               # 出码并等待扫码，过期自动换码
python scripts/kglogin.py --remark 小号  # 自定义备注
```

终端会打印字符二维码，并把 PNG 存到 `scripts/kg_login_qr.png`；扫码成功后输出账号串，粘进 Secret `KGGNB` 即可。多账号：多次扫码后用 `&` 拼接（Actions 方式只能覆盖单个账号）。
