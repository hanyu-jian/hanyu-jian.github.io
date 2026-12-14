# 数据抓取说明（py/fetch）

本目录是各数据源的抓取脚本。**ENTSO-E 的数据现在由服务器上的定时抓取程序 `py/poller/entsoe_poller.py` 自动更新**（取代原来 GitHub Actions 的每日更新）；
本文说明它在服务器上有哪些更新任务、多久更新一次、每次更新什么，以及怎么查看和手动操作。部署步骤见仓库根目录 `README.md` 的「服务器抓取程序」一节。

```
py/fetch/
  entsoe/     ENTSO-E 抓取脚本（本文主要内容；由服务器定时抓取程序调用）
  enappsys/   EnAppSys 日内拍卖（IDA / ID3）—— 还没迁移到服务器抓取程序
  weather/    Open-Meteo 云量预报（`fetch_cloud.py`，由 `weather` 任务调用，每 6 小时；不需要 token）
  mavir/      MAVIR 不平衡 —— 还没迁移到服务器抓取程序
```

## 1. 整体流程

```
ENTSO-E API ──抓取最近几天──▶ 服务器本地 data/entsoe/ ──只上传有变化的文件──▶ R2 桶 eu-market-data ──▶ Worker /r2/entsoe/ ──▶ 页面
```

- 程序在服务器的 Docker 容器里常驻，每 **30 秒**看一次"现在有哪些任务到点了"，到点的任务**按顺序**执行（同一时间只跑一个任务）。
- 每个周期：抓取到点的任务 → 更新 `manifest.json` 和 `wide/` 宽表缓存 → 把这个周期里改过的文件同步到 R2 → 记录状态。
- 页面**只读 R2**。R2 是唯一的对外数据源；服务器上的 `data/` 只是工作副本，丢了可以从 R2 拉回来。
- **同一时间只能有一个程序在写 R2**（搬服务器时先停旧的再起新的）。

## 2. 更新任务一览

| 任务 | 更新内容 | 频率 | 每次抓取的时间范围 | 脚本 |
|---|---|---|---|---|
| `imbalance` | 不平衡价 | 每 **15 分钟** | 最近 7 天 → 今天 | `entsoe/fetch_imbalance.py --mode incremental` |
| `gen_load` | 负荷、分技术发电、光伏、风电；并重建 15 分钟光伏/风电 | 每 **30 分钟** | 最近 7 天 → 今天 | `entsoe/fetch_entsoe.py --mode gen_load` + `build/build_15min.py` |
| `price` | 日前价 | 布鲁塞尔时间 **12:00–15:00 每 10 分钟**，其余时间**每小时** | 最近 7 天 → **明天** | `entsoe/fetch_entsoe.py --mode price_only` |
| `afrr` | aFRR 容量（up / down 的容量与价格） | 每 **小时** | 今天 −3 天 ～ 明天 | `entsoe/fetch_afrr_capacity.py --country RO/HU/DE/BG/GR` |
| `capacity` | 装机容量 | 每月 **1 号** 05:00 UTC 之后一次 | 当前年 | `entsoe/fetch_capacity.py` |
| `weather` | 云量预报（3 个模型 × day1 / hist，再生成 avg）；写 `data/weather/`，同步到 R2 的 `weather/` | 每 **6 小时** | 最近 4 天（已有数据更旧时从末尾补起）→ 今天 | `weather/fetch_cloud.py` |
| `full_sync` | 完整同步：把本地全部文件和 R2 核对，缺的补传（含很大的 15 分钟发电文件） | 每天 **03:30 UTC** 之后一次 | —— | `py/tools/sync_to_r2.py` |

说明：

- **结束日期**：抓取脚本自己的默认结束日期是"昨天"（原来每天跑一次的设定），轮询程序显式覆盖了它：不平衡价、发电、负荷抓到**今天**（当天已经发布的小时 / 15 分钟马上就会进来，当前这一小时按已有的点算均值，剩下的点发布后会被新值覆盖）；日前价每天中午发布的是**明天**的价格，所以抓到**明天**。
- **展示上限由前端控制**：数据抓到今天 / 明天，但页面（`html/entsoe-data.js`）默认只展示到昨天，只有日前价展示全部；价格和发电 / 负荷一起计算的页面把价格也截到昨天。这样当天不完整的发电不会参与 capture price 之类的计算，而日前价一发布就能在价格页面看到。
- **"最近 7 天"**：每次都把最近 7 天重抓一遍并覆盖已有数据，这样 ENTSO-E 事后修正的数值也能更新进来；服务器停机不超过 7 天就不会出现缺口。停机更久要手动补（见第 6 节）。
- **日前价**一般在布鲁塞尔时间 12:45 前后发布，所以这个时间窗口里查得最勤。
- **每个任务的节奏**可以在 `deploy/.env` 里改（第 5 节）。
- 15 分钟分技术发电文件（`generation/*/15min`，每个国家当年约 30 MB）**平时不上传**，前端也不读，只在每天的完整同步里传一次；页面用的 15 分钟光伏/风电由 `build_15min.py` 从它生成，是单独上传的。

### 各任务的细节

**`imbalance` — 不平衡价（ENTSO-E A85）**
- 只取发电侧不平衡价（`imbalance_Price.amount`，category A04）。
- 国家：DE FR ES IT GR RO HU AT PL SK RS HR BG；其中 **IT、BG** ENTSO-E 目前没有这项数据，日志里 `[WARN] 无 imbalance price 数据` 是正常的。
- 写入 `imbalance_price/<国家>/15min/` 和 `hourly/`。

**`gen_load` — 负荷与发电（ENTSO-E A65 / A75）**
- 每个国家 1 个负荷请求 + **21 种发电类型**各 1 个请求（B01–B20、B25），所以一个国家约 22 个请求，13 个国家一轮约 **286 个请求**。有的国家没有某些类型，日志里 `[API ERROR] No matching data found` 是正常的，不是故障。
- 写入 `load/`、`solar/`、`wind/`、`generation/`，各有 `15min` 和 `hourly`。
- 之后 `build_15min.py` 用 `generation/*/15min` 里的 Solar / Wind 生成 `solar/*/15min`、`wind/*/15min`，并给个别国家缺失的 15 分钟日前价用小时价展开补缺口（已有的不动）。

**`price` — 日前价（ENTSO-E A44）**
- 每个国家 1 个请求，写入 `price/<国家>/15min/` 和 `hourly/`。

**`afrr` — aFRR 容量（ENTSO-E A81 / B95，日度）**
- 国家：RO、HU、DE、BG、GR，每个国家单独一条命令；写入 `afrr/<国家>/<up|down>/<hourly|15min>/`。
- **罗马尼亚（RO）的价格是 RON**，要用 `fx/MNB.csv`（MNB 汇率）折成 EUR；本地没有这个文件时，程序会跳过 RO、其他国家照常。汇率文件最后一行是 2026-09-30，之后没有更新（HU 的不平衡价 2026-10 起已是欧元）。

**`capacity` — 装机容量（ENTSO-E A68，Year Ahead）**
- 只刷新当前年；某国家这一年抓不到时跳过，不覆盖已有记录；写入 `capacity/capacity.csv`。

## 3. 抓取速度与并行

ENTSO-E 单个请求实测要十几秒。如果一个请求接一个请求地发，一个国家的发电 + 负荷要 6~7 分钟，13 个国家约 **90 分钟**（这也是原来 GitHub Actions 每次要跑一个半小时的原因）。现在 `fetch_entsoe.py` 做了并行：

- 一个国家内部，各种发电类型同时抓 **5** 个（`ENTSOE_GEN_WORKERS`）；
- 同时抓 **2** 个国家（`ENTSOE_COUNTRY_WORKERS`）；
- 最多同时 10 个请求，换算下来约每分钟 30 个请求，远低于 ENTSO-E 每分钟 400 次的限制；
- **实测：13 个国家的发电 + 负荷一轮 10 分 25 秒**。

保存始终只在主线程里**一个国家一个国家**地做：某个国家抓完就立刻写文件，出错或任务被超时终止时，已经抓完的国家不会丢；某个国家出意外错误会记 `[FAIL]` 并继续，最后整体返回非 0，程序把这个任务记为失败。

如果日志里出现大量 `RETRY`、`599`、`503`，说明被 ENTSO-E 限流了，把上面两个并行数调小（第 5 节）。

## 4. 同步到 R2

- **周期内同步**：只上传这个周期里改过的文件（按文件修改时间，往前多看 2 分钟防误差），不含 `generation/*/15min`；上传前先比较大小和 MD5，一样的跳过。`manifest.json` 最后上传，任何文件失败就不上传它。
- **完整同步**（`full_sync`，每天一次）：核对全部文件，含 15 分钟发电。用来兜底：上传中途断网、间接改动的文件等。
- 同步失败只写日志，下个周期会再试（同步是幂等的）。
- 一次发电 + 负荷更新大约上传 150 MB（当年的文件整个重传），默认每 30 分钟一次。

## 5. 配置（服务器上的 `deploy/.env`）

| 变量 | 默认 | 含义 |
|---|---|---|
| `ENTSOE_TOKEN` | 必填 | ENTSO-E Web API token |
| `R2_ACCOUNT_ID` / `R2_MARKET_ACCESS_KEY_ID` / `R2_MARKET_SECRET_ACCESS_KEY` / `R2_MARKET_BUCKET` | 必填 | R2 访问（桶 `eu-market-data`，需要读写权限） |
| `DATA_DIR` | `/srv/entsoe-data` | 数据工作副本在宿主机上的位置 |
| `POLL_IMBALANCE_MIN` | 15 | 不平衡价的间隔（分钟） |
| `POLL_GEN_LOAD_MIN` | 30 | 发电 + 负荷的间隔 |
| `POLL_PRICE_WINDOW_MIN` | 10 | 日前价在 12:00–15:00（布鲁塞尔）窗口内的间隔 |
| `POLL_PRICE_IDLE_MIN` | 60 | 日前价在窗口外的间隔 |
| `POLL_AFRR_MIN` | 60 | aFRR 的间隔 |
| `POLL_WEATHER_MIN` | 360 | 云量预报的间隔 |
| `OPEN_METEO_API_KEY` | 空 | 有 Open-Meteo 付费 key 才填，自动改用付费主机；留空走免费接口 |
| `OM_MODEL_ICON_EU` | `dwd_icon_eu` | icon_eu 在 Open-Meteo 的模型名（旧版 2026-11-30 停用，换新名时改这里） |
| `ENTSOE_COUNTRY_WORKERS` | 2 | 同时抓几个国家 |
| `ENTSOE_GEN_WORKERS` | 5 | 一个国家内同时抓几种发电类型 |

装机容量（每月一次）和完整同步（每天一次）的时间点写在程序里，不能通过 `.env` 修改。改完 `.env` 后要重建容器才生效：

```bash
docker compose -p market-poller -f deploy/docker-compose.yml up -d --force-recreate
```

## 6. 运维

> 如果服务器上还有别的 compose 项目（例如另一个也放在名为 `deploy` 的目录里），下面所有 `docker compose` 命令都带 `-p market-poller`，把本程序隔离成独立项目。

**看是否在跑、日志**
```bash
docker compose -p market-poller -f deploy/docker-compose.yml ps
docker compose -p market-poller -f deploy/docker-compose.yml logs -f --tail 50
```
日志里每一轮会有一行 `本轮任务：imbalance gen_load …`。

**看各任务上次运行 / 成功的时间**
```bash
cat /srv/entsoe-data/poller_status.json
```
每个任务有 `last_run`（上次开始）和 `last_ok`（上次**完全成功**）；只有 `last_run` 没有 `last_ok`，或者两者差很多，说明这个任务在失败。

**看数据最新到哪一天**（时间是布鲁塞尔当地时间；某个国家停在旧日期就是没抓到）
```bash
for c in DE FR ES IT GR RO HU AT PL SK RS HR BG; do echo "$c load: $(tail -n1 /srv/entsoe-data/entsoe/load/$c/hourly/${c}_2026.csv | cut -d, -f1)"; done
```
把 `2026` 换成当年；`load` 可换成 `price`、`solar`、`wind`、`imbalance_price`，分技术发电在 `generation/<国家>/hourly/`。

**手动跑一次指定任务**（跑完退出；本地数据已经是最新时加 `--no-pull` 省掉从 R2 拉数据的几分钟）
```bash
docker compose -p market-poller -f deploy/docker-compose.yml run --rm entsoe-poller python py/poller/entsoe_poller.py --once imbalance price gen_load --no-pull
```

**补一段时间的数据**（把起止日期换成需要的；`--start/--end` 是布鲁塞尔当地日期）
```bash
docker compose -p market-poller -f deploy/docker-compose.yml run --rm entsoe-poller python py/fetch/entsoe/fetch_entsoe.py --mode gen_load --start 2026-12-07
docker compose -p market-poller -f deploy/docker-compose.yml run --rm entsoe-poller python py/poller/entsoe_poller.py --once full_sync --no-pull
```
**注意**：`fetch_entsoe.py` 的 `price_only`、`gen_load` 模式如果不带 `--start`，默认从 2024-01-01 全量拉取（2 年多的数据，要很久、请求量很大）。定时程序已经带了 `--start`，手动运行时要自己加。

**重抓全部历史**（会补回早先在冬令时回拨日丢掉的那一小时；很慢，建议在服务器不忙时做，抓完做一次完整同步）
```bash
docker compose -p market-poller -f deploy/docker-compose.yml run --rm entsoe-poller python py/fetch/entsoe/fetch_entsoe.py --mode full
docker compose -p market-poller -f deploy/docker-compose.yml run --rm entsoe-poller python py/fetch/entsoe/fetch_imbalance.py --mode full
docker compose -p market-poller -f deploy/docker-compose.yml run --rm entsoe-poller python py/poller/entsoe_poller.py --once full_sync --no-pull
```

**更新程序代码**（仓库里合并新代码后）
```bash
cd ~/market-data && git pull && docker compose -p market-poller -f deploy/docker-compose.yml build && docker compose -p market-poller -f deploy/docker-compose.yml up -d
```

## 7. 程序的行为细节

- **重启后接着上次的节奏**：启动时读取 `poller_status.json` 里每个任务的 `last_run`，没到点的任务不会马上重跑；从未跑过的任务（比如第一次启动）会立刻跑一遍。
- **启动时先从 R2 拉数据**（`entsoe` 和 `fx`）：本地已有且相同的文件跳过，不同的会被 R2 里的版本覆盖——所以手动抓的新数据如果还没同步到 R2，重启前先跑一次同步，或者依靠"每次回看 7 天"自动补回。
- **失败只写日志，不会让程序退出**；下个周期（或下次到点）自动重试。
- **单条命令上限 40 分钟**，超过会被终止（兜底，防止某个请求卡死拖住所有任务）；已经抓完并保存的国家不受影响。
- 收到停止信号（`docker stop`）会等当前这一轮做完再退出（Docker 默认 10 秒后强制结束，来不及的这一轮下次会重新抓）。
- 日志里 ENTSO-E 的请求网址会把 `securityToken` 遮成 `***`。

## 8. 其他数据源

`enappsys/`（日内拍卖 IDA / ID3）和 `mavir/`（MAVIR 不平衡）还没迁移到服务器抓取程序。迁移时沿用同样的规则：服务器写入、R2 作为唯一的对外数据源、页面只读 R2。
