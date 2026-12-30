# European Electricity Dashboard

欧洲电力数据看板（静态页面，ECharts + Leaflet）。所有数据（ENTSO-E、云量预报、EnAppSys、MAVIR、HU 整合表）由服务器上的抓取程序更新并存进 R2 桶 `eu-market-data`，页面只读 R2（经 Worker）。
本文档记录每个页面上每张图表的数据来源、计算公式和算法，方便核对口径。

- [目录结构与数据文件](#目录结构与数据文件)
- [通用约定](#通用约定)
- [Price 价格](#price-价格)：[price-overview](#price-overviewhtml) · [capture-price](#capture-pricehtml) · [price-spread](#price-spreadhtml) · [price-intraday](#price-intradayhtml) · [imbalance](#imbalancehtml) · [balancing-afrr-capacity](#balancing-afrr-capacityhtml)
- [Load 负荷](#loadhtml)
- [Generation 发电](#generation-overviewhtml)：[generation-overview](#generation-overviewhtml) · [generation-type](#generation-typehtml)
- [Installed Capacity 装机](#capacityhtml)
- [Project 项目](#projecthtml)
- [Hungary Operations 运营数据（独立权限）](#hungary-operations-运营数据独立权限)

---

## 目录结构与数据文件

```
html/        各页面（每个页面自带全部计算逻辑，没有后端）
py/          脚本
  fetch/entsoe/     ENTSO-E 抓取（fetch_entsoe / fetch_imbalance / fetch_afrr_capacity / fetch_capacity / repair_entsoe）
  fetch/enappsys/   EnAppSys(Montel) 抓取（IDA / ID3）
  fetch/mavir/      MAVIR 不平衡数据抓取
  fetch/weather/    Open-Meteo 云量预报抓取（fetch_cloud）
  build/            由已有数据生成宽表 / 合并表（build_15min / build_hu_combined / upload_prices_to_r2）；云量：convert_open_meteo_cloud（Open-Meteo → 本地时间 CSV）、average_cloud_models（三个模型取平均）
  analysis/         tokaj_da_idc_settlement.py（Tokaj 五站「DA + IDC 滚动（超短期）」结算：日前收入 + IDC 调整收入 − 不平衡费用，读 vcom 仓库数据和 R2 的超短期视图）
                    tokaj_imbalance_price_calculation.py（旧的六次预测版本，复现工作簿；不平衡费用的符号已按工作簿修正）
  poller/           服务器上常驻的定时抓取程序（entsoe_poller.py，见下面「服务器抓取程序」）
  tools/            维护工具（sync_to_r2：本地 ↔ R2 同步；reorganize_entsoe：一次性整理目录）
  tests/            单元测试
data/          仓库里只有 enappsys、fx、mavir；entsoe/ 和 weather/ 只在服务器和 R2（桶 eu-market-data，对象键 = 下面的相对路径）
  entsoe/    ENTSO-E 数据，布局：<种类>/<国家>/<精度>/<国家>_<年>.csv（精度 = 15min | hourly）
    price/ load/ solar/ wind/ imbalance_price/   日前价 / 负荷 / 光伏 / 风电 / 不平衡价，每个国家一个目录，如 price/HU/15min/HU_2026.csv、price/HU/hourly/HU_2026.csv
    generation/<国家>/<15min|hourly>/<国家>_<年>.csv   分技术发电（长表：Date,category,value）
    afrr/<国家>/<up|down>/15min/<国家>_<年>.csv        aFRR 容量
    capacity/capacity.csv   装机容量（不是时间序列）
    wide/<种类>/<精度>/<种类>_<年>.csv   派生缓存：把各国文件按年拼成宽表（Date,AT,BG,…），前端优先读它（一年一个文件，请求少、不用在浏览器里拼表）；由各国文件自动生成（`entsoe_store.write_manifest` 每次抓取 / 构建后更新），不要手改
    manifest.json   每个种类 / 精度下有哪些国家、哪些年份（抓取脚本每次运行后重新生成，前端靠它拼文件、避免 404）
    （代码里读写这些文件一律通过 py/fetch/entsoe/entsoe_store.py，不要自己拼路径；15min 的 solar / wind 由 generation 生成，py/build/build_15min.py）
  enappsys/  Montel / EnAppSys 数据（按年份拆分，避免单文件过大）
    IDA/HU_<年>.csv   HUPX 日内拍卖 IDA1/2/3 价格、成交量，15 分钟
    ID3/HU_<年>.csv   ID3 指数，列 Date, ID3, Vol（制表符分隔，日/月/年）；由服务器抓取程序的 `enappsys` 任务（`py/fetch/enappsys/fetch_enappsys_id3.py`）接着往下更新，存在服务器 `data/enappsys/` 和 R2 `enappsys/`，页面读 `/r2/enappsys/ID3/HU_<年>.csv`
  fx/MNB.csv  匈牙利央行汇率（HUF per EUR / RON / PLN，工作日）
  weather/   云量预报（Open-Meteo，Budapest 本地时间，每小时一行）：cloud_<模型>_<day1|hist>.csv（模型 = ifs025 / arpege_europe / icon_eu / avg），models.json 列出模型、云层和日期范围；列 <层>_<west|east>
  mavir/imbalance/HU_<年>.csv  MAVIR System direction（及 10 月起的 preliminary 全部列），15 分钟；由服务器抓取程序的 `mavir` 任务更新（服务器 `data/mavir/` 和 R2 `mavir/`）；文件按天从 MAVIR 的 Liferay 目录取（`Pos_ImbalancePrice_ENG_preliminary_<数据日>_<发布日>.xlsx`），目录号会换（10 月的在 `358398864`，11 月起在 `360748237`），脚本依次试 `fetch_mavir_imbalance.py` 里 `FOLDERS` 列表里的目录（最新的在前），MAVIR 再换目录时在列表最前面加一个目录号即可
  （HU 整合表不放在本仓库：由服务器抓取程序的 `combined` 任务用 `py/build/build_hu_combined.py` 生成，写 R2 `eu-market-data` 的 `combined/HU_<年>.csv`；同事可以用只授权 `eu-market-data` 的 R2 只读令牌读取，见「服务器抓取程序」一节；也可以继续用 GitHub contents API 读私有仓库 `hu-market-data` 的 `HU_<年>.csv`（文件名不变）：`.github/workflows/publish_hu_combined.yml` 每天 10:30 UTC 把 R2 里最新的整合表原样复制过去（需要 Actions 密钥 `DATA_REPO_TOKEN` 和 `R2_*`，手动 Run workflow 可立刻更新；整合表本身仍由服务器计算，这个 workflow 不计算）。）
```

| 目录 | 内容 | 单位 |
|---|---|---|
| `entsoe/price/<国家>/` | 日前电价（ENTSO-E documentType A44） | €/MWh |
| `entsoe/load/<国家>/` | 负荷（A65） | MW |
| `entsoe/solar/<国家>/` / `wind/<国家>/` | 光伏 / 风电（风电=陆上+海上），由 generation 的 15 分钟数据生成 | MW |
| `entsoe/imbalance_price/<国家>/` | 不平衡价（A85） | HU 在 2026-09-30 及以前为福林 HUF/MWh，2026-10-01 起为 €/MWh，其他国家为 €/MWh |
| `entsoe/generation/<国家>/` | 分技术发电（A75） | MW |
| `entsoe/capacity/capacity.csv` | 分技术装机容量 | MW |

注意：Cloudflare Workers 静态资源单文件上限 25 MiB，`generation/<国家>/15min/` 的文件（ES 约 28 MiB）超限，且前端不读，所以在 `.assetsignore` 里排除、不部署（仍在仓库里，给 `build_15min.py` 用）；以后任何单个数据文件接近 25 MiB 都要拆分或排除。

每个种类 / 国家下 `15min/` 是 ENTSO-E 原始的 15 分钟数据，`hourly/` 是对应的整小时均值（页面按需选用）；每个文件只含有数据的行，按当地年份分文件。剩余负荷（负荷 − 光伏 − 风电）不再单独存，需要时现算。

**R2 备份 / 同步**：`py/tools/sync_to_r2.py` 把 `data/<子目录>/` 同步到 R2 桶 `eu-market-data`（对象键 = 相对 `data/` 的路径，如 `entsoe/price/HU/15min/HU_2026.csv`）。只上传桶里没有或内容不同的文件，`manifest.json` 最后上传，默认不删除多余对象；Actions 里手动运行 **Sync data to R2**（先勾 `dry_run` 看一眼；`subdir` 选 `entsoe`、`fx` 或 `weather`）。需要仓库 Secrets：`R2_ACCOUNT_ID`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`（都是已有的；对应的 R2 API 令牌权限设为「Object Read & Write、所有桶」，这样同时能读写 `poa-forecast` 和 `eu-market-data`），再新增 `R2_MARKET_BUCKET`（桶名）。脚本内部读 `R2_MARKET_*` 环境变量，由工作流从这几个 Secrets 映射过去。

**从 R2 读取**：页面读 ENTSO-E 数据**只走 R2，没有退回静态文件**。Worker 有只读路径 `/r2/entsoe/<路径>`、`/r2/fx/<路径>`、`/r2/weather/<路径>`，从 R2 桶 `eu-market-data` 原样转发对应的对象（绑定名 `MARKET`，见 `wrangler.jsonc`；同样受 Cloudflare Access 保护，只读，支持 ETag / 304）。`html/entsoe-data.js`、aFRR 页、装机容量页都读 `/r2/entsoe/…`，运营页的 `/ops/api/price` 由 Worker 直接读 R2 里的 HU 价格文件；Imbalance 页的汇率读 `/r2/fx/MNB.csv`。**R2 是页面的唯一数据来源**，R2 里的数据由服务器抓取程序（`py/tools/sync_to_r2.py`）同步。

### 服务器抓取程序（ENTSO-E、云量定时更新）

`py/poller/entsoe_poller.py` 跑在服务器的 Docker 里，是 ENTSO-E 数据和云量预报**唯一的写入方**。流程：抓增量 → 服务器本地 `data/entsoe/`、`data/weather/` → 只把有变化的文件同步到 R2 → 页面经 Worker 读 R2。本地数据只是工作副本，第一次启动时从 R2 拉下来（丢了也能再拉回来）。

各数据的数据源、存储位置、更新范围、频率、脚本、配置变量和运维命令（看日志、手动补数据等）见 **`py/fetch/README.md`**。

**部署（在服务器上）**
```bash
# 1. 只取程序文件（不用下载 1 GB 多的数据；私有仓库用只读 deploy key：ssh-keygen 生成，公钥加到仓库 Settings → Deploy keys，不勾写权限）
git clone --filter=blob:none --sparse https://github.com/hanyu-jian/hanyu-jian.github.io.git market-data
cd market-data && git sparse-checkout set py deploy Dockerfile .dockerignore

# 2. 配置：复制示例文件并填写 ENTSOE_TOKEN 和 R2 的几项（deploy/.env 不会被提交）
cp deploy/.env.example deploy/.env && nano deploy/.env
mkdir -p /srv/entsoe-data

# 3. 构建并启动（开机自启、崩溃自动重启）
docker compose -p market-poller -f deploy/docker-compose.yml up -d --build
docker compose -p market-poller -f deploy/docker-compose.yml logs -f
```
所有 `docker compose` 命令都带 `-p market-poller`，把本程序隔离成独立项目（服务器上可能还有别的名为 `deploy` 的 compose 项目）。
第一次启动会先从 R2 拉数据（1.3 GB），然后立刻跑一轮全部任务；之后重启会按 `poller_status.json` 里记录的上次运行时间接着原来的节奏。状态在 `/srv/entsoe-data/poller_status.json`（各任务上次运行 / 成功的时间）。

**手动补数据 / 重抓**：命令见 `py/fetch/README.md` 第 3 节。注意 `fetch_entsoe.py` 的 `price_only`、`gen_load` 模式不带 `--start` 时默认从 2024-01-01 全量拉取。重抓全部历史（会补回早先在冬令时回拨日丢掉的那一小时）用 `fetch_entsoe.py --mode full` 和 `fetch_imbalance.py --mode full`，抓完做一次 `--once full_sync --no-pull`。

#### EnAppSys / MAVIR / 整合价格表也由服务器抓取程序负责

除了 ENTSO-E，抓取程序现在还负责（已取代原来 GitHub Actions 里的 EnAppSys、MAVIR、整合表三个工作流）：

- `enappsys`：HUPX IDA1/2/3 和 ID3 价格，每 6 小时一次，写 `data/enappsys/`，同步到 R2 `eu-market-data` 的 `enappsys/`。要 `deploy/.env` 里的 `ENAPPSYS_USER` / `ENAPPSYS_PASS`。
- `mavir`：MAVIR 不平衡（系统方向），每 6 小时一次，写 `data/mavir/`，同步到 `mavir/`。MAVIR 自己晚几天才有数据，脚本只补缺的日子。
- `combined`：HU 15 分钟整合表（日前价 / ID3 / 不平衡价 / 系统方向）。**不单独定时**：`imbalance`（每 15 分钟）、`enappsys`、`mavir` 任何一个成功后紧接着重建，写 `data/combined/HU_<年>.csv`（同步到 R2 `eu-market-data` 的 `combined/`，给同事读），并把 `/ops/imbalance` 页面用的精简价格表（三列价格 + 系统方向）写到 `data/market/prices_HU_<年>.csv`，同步到同一个桶的 `market/`。**全部走 `R2_MARKET_*` 同一套凭据，不需要第二个桶的密钥**；Worker 读价格表时先读 `eu-market-data` 的 `market/`，没有再退回 `poa-forecast` 的 `market/`（旧的 `build_combined.yml` 写的）、再退回 `hu-market-data` 仓库。

#### HUPX 日内连续（QH）成交：交割前 90~60 分钟的成交量加权均价

独立的常驻容器 `hupx-poller`（`py/poller/hupx_poller.py`，和 ENTSO-E 抓取程序分开，免得被它里面几分钟的发电 / 不平衡价任务拖慢）。
每分钟用 EnAppSys 的成交下载接口（`apxdownload`，`code=hu/elec/hupx/tradeevo/download`，`start=end=<交割开始 YYYYMMDDHHMM 当地时间>`）更新**还没定稿**的产品（窗口开始 D−90 到交割开始后 2 分钟，任何时刻约 7 个），之后不再请求。

- 规则：产品开始时间 D（当地时间，如 16:00 = settlement period 65）→ 窗口 `[D−90 分钟, D−60 分钟)`，左闭右开；VWAP = Σ(价格 × 每笔量) / Σ(每笔量)。**QH VOLUME 是累计量**，每笔量 = 相邻两行之差；窗口内没有成交则 VWAP 留空。只用 QH PRICE / QH VOLUME，HR（小时产品）列丢掉。
- 输出：`data/enappsys/hupx_id/vwap/<交割日年>/<交割日>.csv`，同步到 R2 `eu-market-data` 的 `enappsys/hupx_id/`；每个产品一行，列见脚本文件头；`Final = true` 表示这个产品已定稿（交割开始后 2 分钟，逐笔成交已完整）。
- 逐笔成交：`data/enappsys/hupx_id/trades/<交割日年>/<交割日>.csv.gz`（gzip，一天约 100~300 KB，全年压缩后约 60~100 MB），列 `Delivery start, Trade time (UTC), Price [EUR/MWh], Volume [MW]`。以后要换窗口（如 135~75 分钟）直接用它重算，不用再请求接口；换窗口只需改脚本里的 `WIN_FROM` / `WIN_TO`。
- 分桶汇总：`data/enappsys/hupx_id/buckets/<交割日年>/<交割日>.csv`（每个产品交割前每 5 分钟一个桶的 Σ量 / Σ价×量，共 72 桶），随逐笔成交一起写；Worker `/ops/api/idc-price?start&end&from&to` 读它按任意窗口（5 的倍数）现算 VWAP。Imbalance 页的 IDC 价（原来是 ID3）就用它，窗口默认交割前 90~60 分钟，Strategy 里可调。历史数据一次性生成 / 补全（分桶文件，以及 VWAP 文件里的最新 / 最高 / 最低价）：`docker compose -p market-poller run --rm -T hupx-poller python py/fetch/enappsys/fetch_hupx_trades.py --rebuild-buckets`（不请求接口），再 `sync_to_r2.py --subdir enappsys/hupx_id`。
- Trading 页（ops/trading）：每个产品 DA 报量、提前 N 分钟（默认 90）的日内预测、卖 / 买量（= 日内预测与 DA 报量之差），以及日前价、IDC 加权平均价（交割前 90~60 分钟）、最新 / 最高 / 最低成交价；价格由 Worker `/ops/api/idc-market?date=` 提供（最新 / 最高 / 最低价来自 VWAP 文件的 `Last / High / Low price` 列，每分钟更新）。已有的历史 VWAP 文件没有这三列，补一次：`--rebuild-buckets`（见上）会一并补全。
- 夏令时：春季 92 个产品、秋季 100 个；秋季回拨那天 02:00~02:59 重复的一小时，接口按当地时间查询分不出是哪一遍，这 8 个产品跳过（日志里有说明）。
- 凭证用 `.env` 里已有的 `ENAPPSYS_USER` / `ENAPPSYS_PASS`；下载地址里带密码，所以日志和报错里**不输出地址**，只记异常类型。
- 启动：`docker compose -p market-poller up -d --build`（会同时起 `hupx-poller`）；补历史：`docker compose -p market-poller run --rm hupx-poller python py/fetch/enappsys/fetch_hupx_trades.py --start 2026-12-01 --end 2026-12-03`（每个产品一次请求，默认每次间隔 0.3 秒；先小范围试）。
- 容量：只存聚合结果，每个交割日 96 行（几 KB），一年几 MB；原始成交不落盘。

**给同事读整合表**：用 R2 的只读 API 令牌（对象读取权限，只授权给 `eu-market-data` 一个桶），读 `combined/HU_<年>.csv`。不要把 `poa-forecast` 桶的令牌给同事（那个桶里还有超短期等内部数据）。

**搬到新服务器**：在新机器上按上面部署、填同样的 `.env`（第一次启动会从 R2 拉全部数据），确认日志正常后，**再停掉旧服务器上的容器**——同一时间只能有一个在写 R2。

**汇率文件**：`data/fx/MNB.csv` 也在 R2 里（`fx/MNB.csv`，页面读 `/r2/fx/MNB.csv`，程序启动时会一起拉下来，罗马尼亚 aFRR 折算要用）。文件最后一行是 2026-09-30，之后没有再更新（HU 不平衡价 2026-10 起已是欧元）；需要更新时改仓库里的 `data/fx/MNB.csv`，再运行 Actions 的 **Sync data to R2**（选 `fx`）。EnAppSys / MAVIR 还在 GitHub Actions 里，没有迁移到服务器。

覆盖国家（13 个）：AT BG DE ES FR GR HR HU IT PL RO RS SK。时间轴为 CET/CEST（Europe/Brussels）当地时间，与 ENTSO-E 网站一致，各国同一条时间轴，可直接横向对比。
文件里的 `Date` 带偏移量，如 `2026-10-25T02:00+02:00`（夏令时 +02:00，冬令时 +01:00）。**冬夏令时不做任何特殊处理，数据是什么就存什么**：回拨日 02:00–02:59 出现两遍（偏移量不同），两遍都保留；跳时那天缺的那一小时没有数据，不补；小时均值按真实的整小时算。页面读到的仍是原来的 `YYYY/M/D H:MM` 标签（`html/entsoe-data.js` 只改写字符串，不做时区计算；回拨日会有两个相同标签的行），没有数据的小时页面直接跳过。
（历史上旧文件在回拨日丢过第一遍那一小时，迁移时没有改动任何数值；要补回，到有 `ENTSOE_TOKEN` 的机器上跑 `fetch_entsoe.py --mode full`、`fetch_imbalance.py --mode full` 重抓即可，新数据会按偏移量并进去。）
**展示上限**：服务器每 15~30 分钟把当天已发布的部分抓进来（日前价还会抓到明天），但当天的发电 / 负荷 / 不平衡价还不完整，拿来和价格一起算（capture price 等）会算错，所以由加载层 `html/entsoe-data.js` 控制：**价格默认全部展示**（抓到什么展示什么，含明天的日前价），**其余种类（负荷、光伏、风电、不平衡价、分技术发电）默认只展示到昨天**（布鲁塞尔当地日期）；价格和发电 / 负荷放在一起计算的页面（capture-price、generation-overview、imbalance，以及运营页 ops-capture-price）把价格也截到昨天（`ENTSOE.fetchWide('price', res, undefined, { upTo: 'yesterday' })`），这样几条序列结束在同一天。
前端读取：页面不直接拼文件路径，统一用 `html/entsoe-data.js` 的 `ENTSOE.fetchWide(kind, res)` / `fetchGeneration(cc)` / `fetchCapacity()`，它优先读 `wide/` 下按年拼好的宽表（没有再按 `manifest.json` 拼各国文件），并把时间改写回原来的 `YYYY/M/D H:MM` 标签，所以页面的解析和图表代码没有变。分技术发电（`fetchGeneration`）不改写时间，原样拼接各年文件，页面的 `parseDate` 直接认带偏移量的格式。

## 通用约定

- **均值**：所有"平均"都是对可用数据点的简单算术平均，缺失值（空、NaN）直接跳过，不补零（capture-price 的发电量缺失按 0 处理，见该页）。
- **聚合周期 freq**：`hourly`（YYYY-MM-DD HH:00）、`daily`、`weekly`（ISO 周，键为 `YYYY-Www`）、`monthly`、`quarterly`（`YYYY-Qn`）、`yearly`。
- **小时标签**：热力图的 `H01–H24` = 小时序号 0–23 加 1，即 H01 对应 00:00–01:00。
- **CSV 导出**：每个图表的 Export CSV 导出的是当前屏幕上用的那份数据。
- **地图配色**：对所选时段内各国数值做 min–max 线性归一化后着色。
- **热力图配色**：每个年份单独取 min / 中位数 / max，分段插值（蓝 → 浅蓝 → 浅黄 → 橙 → 红），中位数对应中间色。

---

## price-overview.html

数据：`entsoe/price/<国家>/hourly/`（小时价）。国家可多选，年份、月份由顶部下拉选择。

1. **Price Trends（价格走势）**
   - 对所选年份、所选国家，按 freq 分组：`均价(组) = Σ小时价 / 小时数`。
   - 每个国家一条线，固定配色。
2. **Hourly Average（月内小时均价）**
   - 所选年月内，对每个小时 h（0–23）取该月所有日的均值：`P̄(h) = mean over days of P(day, h)`。
3. **Year-over-Year（同比月均价）**
   - 单个国家，对 2024 / 2025 / 2026 每年每月取小时价均值（保留 2 位小数），三年叠在同一条 1–12 月轴上。
4. **Price Difference（价差）**
   - 先算每个国家每月的小时价均值 `M_c(月)`，从 2024-01 到当前月。
   - 最多 3 组国家对 (A, B)：`差(月) = M_A(月) − M_B(月)`，任一边缺数据则该月为空。默认 HU−DE、HU−IT。
5. **地图**
   - 所选年月各国小时价均值，白色（低）→ 红色（高）线性渐变。

## capture-price.html

数据：`entsoe/{price,solar,wind}/<国家>/15min/`（均为 15 分钟，每个点代表 0.25 小时）。
价格缺失的时刻整点跳过；发电量缺失按 0 处理。

**逐点定义**（价 `p`，发电量 `g`，MW）：

| 量 | 公式 |
|---|---|
| 限电后发电量 `g_post` | `p > 0 ? g : 0`（价格 ≤ 0 的时段视为限电） |
| 限电前收入 `rev_pre` | `g × p` |
| 限电后收入 `rev_post` | `g_post × p` |
| 负价时长 | `p < 0` 时记 0.25 h |
| 非正价时长 | `p ≤ 0` 时记 0.25 h |

**周期聚合**（对周期内所有 15 分钟点求和后再相除）：

| 指标 | 公式 |
|---|---|
| 基荷价 Baseload | `Σp / N`（所有有价格的点简单平均） |
| 捕获价（限电前）Capture Price pre | `Σ(g × p) / Σg`，即发电量加权均价 |
| 捕获价（限电后）Capture Price post | `Σ(g_post × p) / Σg_post` |
| 捕获率 Capture Ratio | `Capture Price / Baseload × 100%`，分 pre / post |
| 限电率 Curtailment | `(Σg − Σg_post) / Σg × 100%` |
| 日均非正价小时 | `非正价小时数 / 周期内天数` |

图表：

1. **Overview（概览）**：灰色柱=基荷价；橙线=光伏 Capture Price（pre）；蓝线=风电 Capture Price（pre）。切换 Ratio 模式后线改为捕获率（右轴 %）。可选 freq。
2. **Deep Dive（深入）**：选光伏 / 风电、选年份。上半部分=基荷价（柱）、Capture Price post（实线）、pre（虚线）；下半部分=非正价小时数（柱）。
   - Daily 只画所选年份；Weekly / Monthly / Quarterly / Yearly 画全部年份。
   - Daily 的小时轴固定 0–24（每天最多 24 小时）。
3. **欧洲地图（两张）**，周期可选 年 / 季度 / 月：
   - 左：所选能源的 Capture Price post（€/MWh）；Ratio 模式下为 `Capture Price post / 该国同周期基荷价 × 100%`。
   - 右：累计负价（或零价）小时数。阈值可选 `Price < 0` 或 `Price = 0`，两者都选时为 `Price ≤ 0`。数值就是满足条件的 15 分钟点数 × 0.25。
4. **汇总表 Summary Table**：选国家、光伏 / 风电，行=1–12 月、全年、自定义月份区间（起止月，若起始月大于结束月则按同一日历年内 `月 ≥ 起 或 月 ≤ 止` 处理），列按年份展示：
   - 限电率、Capture Price post / pre、基荷价、Capture Ratio post / pre、负价（或非正价）小时数。
   - 表上的阈值 `Price < 0` / `Price ≤ 0` 决定哪些点算"限电"，只影响 post 相关指标和限电率；pre 指标与阈值无关。
   - Capture Ratio 颜色：≥ 85% 绿，< 60% 红，其余默认。

## price-spread.html

数据：`entsoe/price/<国家>/hourly/`。页面包含 2024–2026 三年。

1. **价格热力图**：单国家，每年一块，行=小时（H01–H24），列=月份，格值=该年该月该小时的所有日的小时价均值。
2. **Price Spread（峰谷价差）**
   - 参数 `N peak`、`N valley`（默认 1，限制在 1–23）。
   - 每一天：把当天所有小时价从小到大排序，
     - `valley(day) = 最低 N valley 个价格的均值`
     - `peak(day) = 最高 N peak 个价格的均值`
     - 当天价格点少于 N 时（如夏令时当天有 23 小时）取 `min(N, 点数)`。
   - 周期汇总（月 / 季度 / ISO 周 / 日 / 全年 Annual）：
     - `peak = mean(日 peak)`，`valley = mean(日 valley)`，`spread = peak − valley`，即周期内日价差的平均。
   - 标签页：Monthly（12 个月 + Annual）、Quarterly（Q1–Q4 + Annual）、Weekly（ISO 周号 W01… + 日期范围 + Annual）、Daily（逐日期 + Annual）。每个周期分别列出三年的 peak / valley / spread，方便同比。
   - 折线图画各年 spread，不含 Annual 行；数据点超过 30 个时省略数据标签。

## price-intraday.html

数据：`enappsys/ID3/HU_<年>.csv`（每行 15 分钟，`ID3` 指数 €/MWh）和 `entsoe/price/HU/15min/` 的价格（日前价 DA，€/MWh），仅匈牙利，两者按时间戳对上；任一边缺值的时段跳过。ID3 数据由服务器抓取程序的 `enappsys` 任务抓取（页面读 `/r2/enappsys/ID3/`）（Montel / EnAppSys Chart API，`hu/elec/hupx/indexes/id3/version2`），接着现有表格往下写。

1. **HUPX Intraday Auctions（IDA1 / IDA2 / IDA3 价格与成交量）**，数据：`enappsys/IDA/HU_<年>.csv`（15 分钟）。选年份、频率（15min / Hourly / Daily / Weekly / Monthly，周以周一为起点；小时 = 该小时 4 个 15 分钟点的平均）。默认 15min，年份默认数据中最新的一年，图上默认显示该年最近一个月，拖动下方缩放条可看更早的数据。
   - **柱（灰色，左轴 MW）**：各 IDA 成交量；**折线（右轴 €/MWh）**：各 IDA 价格。
   - **红线（右轴）**：日前价 DA（同文件 `DA Price` 列），始终显示，不受 Threshold 按钮影响；同样按所选频率取 15 分钟点的平均。CSV 里也包含 DA 列。
   - **Threshold** 按钮：All / IDA1 / IDA2 / IDA3，选某一个时只显示该 IDA 的价格和成交量（CSV 同样只导出所选）。
   - 周期值 = 价格和成交量都有值的 15 分钟点的算术平均（量为平均功率 MW），没有数据则留空。
   - Export CSV 导出当前年份/频率下的价格、成交量及参与平均的点数。

2. **ID3 − DA 价差热力图（H01–H24）**
   - 每个 15 分钟点：`spread = ID3 − DA`。
   - 格值 = 该年该月该小时内所有 15 分钟 spread 的算术平均（每小时 4 个点，缺 ID3 或 DA 的点跳过）。
3. **Arbitrage DA vs ID3（储能套利，事后最优）**，选年份、起止月。策略固定：
   - **充电**：03:00–05:00（小时 3、4）的 DA 价。`DA_charge = 这两个小时内所有 15 分钟 DA 价的均值`。
   - **DA 放电**：17:00–21:00 四个小时（17、18、19、20），先算每小时 DA 均价，取最高的 2 个小时再平均：`DA_discharge = mean(top2(小时 DA 均价))`。
   - **ID3 放电**：同样 17:00–21:00 共 16 个 15 分钟点，取 ID3 价最高的 8 个再平均：`ID3_discharge = mean(top8(ID3))`。
   - 每日结果（€/MWh，按每 MWh 能量计）：
     - `netDA = DA_discharge − DA_charge`
     - `netID3 = ID3_discharge − DA_charge`
     - `uplift = ID3_discharge − DA_discharge`
   - 缺少充电时段或放电时段数据的日子整天剔除。
   - **月度柱图**：各月 `Σ 日 netDA`（蓝柱）与 `Σ 日 netID3`（橙色叠加部分是 `netID3 − netDA`，两者之差）。Y 轴从 0 起。
   - **KPI**（对所选月份范围内所有有效日）：
     - Total Uplift = `Σ 日 uplift`（€/MWh，每日价差累加）
     - Monthly Avg Uplift = `Total Uplift / 有数据的月份数`
     - ID3 Premium (%) = `(Σ netID3 − Σ netDA) / |Σ netDA| × 100`

## imbalance.html

数据：`entsoe/imbalance_price/<国家>/{hourly,15min}/`（小时 / 15 分钟原始不平衡价）、`entsoe/{price,solar,wind,load}/<国家>/hourly/`、`fx/MNB.csv`。

**币种换算（MNB 月均汇率）**：先对 `MNB.csv` 每个自然月取 EUR、RON 两列的算术平均（含义是 1 EUR / 1 RON 折合多少福林）。
- HU：`EUR/MWh = HUF/MWh ÷ 当月 EUR 汇率`
- RO：`EUR/MWh = RON/MWh × 当月 RON 汇率 ÷ 当月 EUR 汇率`
- 其他国家本身就是 €/MWh，不换算。
- 小时数据和 A85 15 分钟数据使用同一套换算。
- **例外**：HU 从 2026-10-01 起加入 PICASSO，ENTSO-E 上的 HU 不平衡价已经是 €/MWh，所以 2026-10-01 及以后的 HU 数据不再做汇率换算（RO 不受影响）。

**过滤器**（趋势图和对比图共用）：工作日（周一至周五）/ 周末（周六、周日）勾选，小时区间 `[起, 止]`（含两端）。按日期判断星期。

图表：

1. **A85 散点图**：所选国家的所有 15 分钟不平衡价（每天 96 个点，不做平均）。价格范围过滤只显示区间内的点，并同步限制 Y 轴。
2. **月度箱线图**：对每个国家每个月，取该月所有 15 分钟 A85 价（换算为 €/MWh）：
   - 箱体 Q1–Q3，中线=中位数；须线 = 第 5 与第 95 百分位；须线以外的点画成空心圆（离群点）。
   - 分位数用线性插值：`位置 = (n−1)·p`，在相邻两个值之间插值。
   - 价格范围过滤只改 Y 轴显示范围，不影响分位数计算。
3. **Imbalance 价格趋势**：所选国家的不平衡价，按 freq 对过滤后的小时价求均值。
   - 虚线（右轴）=可再生占比 `(Solar + Wind) / Load`：先对同一周期内三个序列各自求均值，再相除：`ratio = (mean(solar) + mean(wind)) / mean(load)`。load 缺失或为 0 时该周期为空；solar、wind 缺失按 0 处理。
   - X 轴从 2024（或数据最早年份）起补全到当前月，没数据的周期留空；背景按年份交替着色。
4. **Imbalance vs Day-Ahead**：单个国家，不平衡价与日前价（price）在同样的 freq 与过滤条件下的均值对比。

## load.html

数据：`entsoe/load/<国家>/hourly/`（MW）。

1. **7 日移动平均（7-Day Moving Average）**，单国家，按年份画线：
   - X 轴按 2024（闰年）日历，非闰年的 2 月 29 日留空，保证各年同一日期对齐。
   - 过滤：工作日 / 周末勾选、小时区间。
   - `日均(日) = 该日通过过滤的所有小时负荷的均值`。
   - `7日均(日) = 最近 7 个有效日均值的平均`（"有效"指该日有数据，所以过滤后不会断线；不满 7 个有效日时为空）。
   - 标出每年 7 日均值的最大、最小点。
   - 右侧 **Load Averages**：
     - 全年（只列已完整的年份）：`年均 = mean(日均)`，同比 `(本年 − 上年) / 上年`。
     - YTD：以最新一年最后一个有数据的日期为截止，各年都取 1 月 1 日到该日的日均均值，保证同期可比。
2. **Hourly Load Trends**：单国家，三年按月日小时逐点叠加（X 轴用 2024 年的日历）。
3. **Monthly Average Load**：单国家，各年每月所有小时负荷的均值。
4. **Hourly Average**：所选月份内，各年每个小时（0–23）负荷的均值。
5. **地图**：所选年月各国负荷均值（MW），浅黄 → 橙红渐变。

## generation-overview.html

数据：`entsoe/generation/<国家>/hourly/`、`entsoe/load/`、`entsoe/price/`（hourly）。国家可多选，`CEE` = HU + RO + RS + HR + PL + BG。起止月份可选，三个年份并排对比。

1. **Load vs Generation by Hour（全天 24 小时平均曲线）**
   - **发电**：对每个时间点先把所选国家各技术的发电量相加，再按小时 h（0–23）对所选月份区间内所有日求平均 → 每种技术一条堆叠面积。
     分类 `Load`、`Renewable share` 不计入发电。
   - **Load**（黑线）：所选国家每个时间点负荷相加，再按小时求平均。
   - **Price**（右轴，红色虚线）：每个时间点先对所选国家价格求简单平均（不加权；`CEE` 在 price 数据里没有这一列，所以按它展开后的真实国家计算），再按小时求平均。
   - 图例可开关；左轴最大值取三年中最高堆叠值与 Load 的最大值，向上取整到 1000 并留 5% 余量；右轴价格范围取三年最小、最大值再各加 `max(15%×区间, 10)`，取整到 10。
2. **Annual Generation Structure（年度发电结构，两个环形图）**
   - 每种技术：`平均小时功率 = 24 个小时均值的平均`（取全年 1–12 月），`年发电量 MWh = 平均小时功率 × 24 × 天数`。
   - 天数：2024 为 366，2025 为 365；**2026 取实际有数据的天数**（年初至今），所以是年累计而非全年预测。
   - 左图=分技术；右图按三类合并：
     - Nuclear：名称含 `nuclear`
     - Fossil：名称含 coal / gas / oil / peat / fossil / `waste non`
     - Renewable：其余（含 Hydro、Wind、Solar、Biomass、Geothermal、Waste、Other 等）
   - 中心文字为合计 TWh（MWh ÷ 10⁶）。

## generation-type.html

数据：`entsoe/generation/<国家>/hourly/`、`entsoe/load/`（hourly）。选国家和技术类型（匹配规则见下）。

- **类型匹配**：类别名转小写并把 `-`、`/` 换成空格后做子串匹配。Lignite 同时匹配 `lignite`、`brown coal`；`Other` 只匹配完全等于 `other` 的类别（不含 Other Renewable）；`Other Renewable` 匹配含 `other renewable` 的类别。
- **月发电量**：`GWh = Σ 该月所有小时的 MW 值 ÷ 1000`（发电文件是小时数据，一个小时的 MW 就等于该小时的 MWh）。负值和无效值剔除；某月没有任何数据则为空。
- **柱图**：2024 / 2025 / 2026 三年 12 个月并排，同一类型三年用深浅不同的同色系。
- **YoY 表**：`(B − A) / A × 100%`，A 为去年同月，B 为今年同月；任一月空则为空，去年为 0 则显示 N/A。表中对比 2025/2024、2026/2025。
- **Load vs Generation Summary**（受起止月份控制）：
  - `发电量 TWh = Σ 月 GWh ÷ 1000`（所选月份区间）
  - `负荷 TWh = Σ 所选月份的小时 MW ÷ 10⁶`
  - `Share = 发电量 / 负荷 × 100%`
  - Load YoY、Gen YoY = 与上一年同一月份区间相比的变化率。
  - 2026 年数据不完整，比较时请把月份区间限制在有数据的月份内。

## capacity.html

数据：`entsoe/capacity/capacity.csv`（TSO 申报的装机容量，≥ 1 MW 的机组按类型汇总）。值为 `n/e` 或空的行剔除。

1. **地图**：所选年份各国总装机 = 该年度行（月份为空的行）中所有技术装机相加，GW = MW ÷ 1000。
2. **堆叠柱图**：所选国家，起止期间内每个期间（年度或月度行）一根柱，按技术堆叠；技术按期间合计从大到小排序；顶部标注当前可见技术之和。
3. **详情面板**：区间内最后一个有数据的期间，按装机从大到小列出各技术。
4. **2030 NECP 预测表**：
   - 取区间内最后一个有数据的期间。光伏 = 含 `solar` 的类型；风电 = 陆上（含 wind 和 on）+ 海上（含 wind 和 off），两者都为 0 时退回所有含 `wind` 的类型。
   - `装机占比 = 该技术装机 / 全部技术装机之和 × 100%`。
   - 2030 年的装机（GW）和占比是写死在页面里的各国 NECP 目标值（`FORECAST_2030`），不是计算结果。

## project.html

项目清单，数据写死在页面里（`projectData`），没有从 CSV 读取。

- 国家总装机：`Σ 该国项目 capacity（MW）`。
- 汇总栏：按类型（光伏、风电等）汇总容量；运营中 / 在建分别累计容量和项目数。
- 每个项目卡片展示容量、COD、电价机制、PPA 等文字信息。

## index.html

首页，仅三个入口：Price、Load、Installed Capacity。

---

## balancing-afrr-capacity.html

aFRR 容量（Balancing 下，Imbalance Prices 后面的 aFRR Capacity 页）。HU 现在读 `entsoe/afrr/HU/<up|down>/15min/HU_<年>.csv`（只有 Daily 产品，EUR，15 分钟）：历史由 EnAppSys 的 HU CSV 拷贝而来（只取 DAILY 两列），之后由 `update_entsoe_afrr.yml` 从 ENTSOE（MAVIR）接着更新；原 EnAppSys 的 afrr 文件已删除（仍在 git 历史里）。

- 控件：Year、Direction（Up / Down）、Frequency（15min / Hourly / Daily / Weekly / Monthly，周以周一为起点）、Product（Total / Hourly / Daily / Monthly）。默认 15min，年份默认数据中最新的一年，图上默认显示该年最近一个月，拖动下方缩放条可看更早的数据。
- 图：柱 = 容量（MW，左轴），线 = 加权平均价 WAP（€/MW/h，右轴）。Product = Total 时，柱为 hourly / daily / monthly 三个产品的堆叠（顶部即 Total volume），并画三条 WAP 线；选单个产品时只画该产品的容量和 WAP。
- 热力图可切 Month / Week（Week：54 周 × 24 小时，单个年份，默认今年，Year 下拉可换）。
- 周期值 = 该周期内 15 分钟点的简单平均（价格和容量各自只对有值的点求均值）。
- Export CSV 导出当前图表所见的序列。


---

## energy-activation.html

平衡能量激活（Balancing 下第三个标签 Energy Activation，Country 可选 HU / RO）。**RO**：`enappsys/ENERGY/RO_<年>.csv`，Chart 代码 `ro/elec/balancing/nivanalysis/version2`（时区 EET，价格已是 EUR；`ENAPPSYS_ENERGY_CODE_RO` 可覆盖），罗马尼亚没有加入 PICASSO，所以一直是 Excel 那 8 列（`fetch_enappsys_energy.py --country RO`，和 HU 一起由 `energy` 任务每小时抓；补历史：`--country RO --start 2024-01-01`）。以下除特别注明外按 HU 说明。数据 `enappsys/ENERGY/HU_<年>.csv`（EnAppSys / Montel，15 分钟，时间带偏移的 ISO 文本）。只有 8 列：`MFRR/AFRR ACTIVATED PRICE (UP/DOWN) (EUR/MWh)` 和 `AFRR/MFRR (UP/DOWN) (MW)`。HU 2026-10 起加入 PICASSO，接口 `nivanalysis/version3` 只取 PICASSO 的 aFRR 四列并放进同一套列里（`CBMP UP/DOWN` → `AFRR ACTIVATED PRICE (UP/DOWN)`，`AFRR UP/DOWN (PICASSO)` → `AFRR (UP/DOWN)`，mFRR 列留空），接口的其余列一律不要；补历史（`--legacy`、`--import-csv`）只填空格、不覆盖已有值，页面读 `/r2/enappsys/ENERGY/HU_<年>.csv`。价格 0 且没有量 = 该 15 分钟没有激活；下调量在数据里是负数，页面取绝对值。

- 历史（2026-01-01 起）由 EnAppSys 导出的 Excel 一次性导入：`python py/fetch/enappsys/fetch_enappsys_energy.py --import-xlsx <文件.xlsx>`（不联网，可重复运行；秋季回拨那天两遍 02:xx 按先后区分）。导入后同步到 R2：`sync_to_r2.py --subdir enappsys`（或等每天的全量核对）。
- 也可以不用 Excel，直接用 PICASSO 之前的 Chart 代码经 API 补历史（列名同 Excel 的 8 列）：`... fetch_enappsys_energy.py --legacy --start 2026-01-01`（Chart 代码默认 `hu/elec/balancing/nivanalysis/pre`，`--code` 可覆盖；大范围会按 `--chunk-days`（默认 31 天）分段请求、每段成功就先写入，失败的段重试 `--retries` 次并在最后汇总报错）``，按列合并，不影响 PICASSO 列和每小时更新。
- 服务器的数据目录是挂载的卷，不含仓库里的 `data/`：第一次要把历史补进去——`docker compose -p market-poller -f deploy/docker-compose.yml run --rm -v "$PWD/data/enappsys/ENERGY/HU_2026.csv:/tmp/legacy.csv" entsoe-poller python py/fetch/enappsys/fetch_enappsys_energy.py --import-csv /tmp/legacy.csv`（按列合并，已有的 PICASSO 值不会被清空），再 `--once energy`（不带 `--no-pull`）同步到 R2。
- 之后的更新：`fetch_enappsys_energy.py` 由 poller 的独立任务 `energy` 每小时跑一次（和 aFRR 容量同频，`POLL_ENERGY_MIN` 可调；写入后随 `enappsys/` 一起同步到 R2）。Chart 代码 `hu/elec/balancing/nivanalysis/version3`（文件顶部 `CODE`，服务器 `.env` 里可用 `ENAPPSYS_ENERGY_CODE` 覆盖；留空则脚本只打印 skipped、不影响 IDA / ID3）。页面按列名读取，列名需和上面一致（单位括号可变）。
- 图：柱 = 激活能量（MWh，左轴），线 = 激活价（€/MWh，右轴，按激活量加权；没有量的时段取非零价的简单平均）。控件：Year、Direction（Up / Down）、Frequency（15min / Hourly / Daily / Weekly / Monthly）、Product（aFRR + mFRR / aFRR / mFRR）。
- 热力图：小时 × 月份（默认，三年并排）或小时 × 周（Week 按钮：54 周，第 1 周含 1 月 1 日、周一起算，单个年份，Year 下拉默认今年），上 = 加权激活价，下 = 平均激活量（MW），可选方向和产品；Export CSV 导出所见数据。

---

## Hungary Operations 运营数据（独立权限）

入口：`project.html` 里点 TOKAJ 卡片 → `/ops/overview`（文件 `ops/ops-overview.html`）。页面全英文，样式和主看板一致：共用 `html/nav.js` 的头部（运营会话通过 `/ops/nav.js` 取到同一份），`/ops` 页面的一级导航是单独的 TOKAJ 标签（`nav.js` 里的 `OPS_NAV_ITEMS`），二级导航是 Overview / Capture Price / Imbalance / GO / ID Curtailment；点左上角标题 “European Electricity Dashboard” 回到看板。

**Victor 页面**（`ops/ops-victor.html`，`/ops/victor`，Inarcs 1/2；`project.html` 的 VICTOR 卡片或 `/ops` 一级导航进入）：和 Tokaj 的 Overview 一样，只是去掉了没有数据的部分（DA / 超短期预测、热力图、发布时刻卡片）。剩下可发功率 / 实际功率图和按站汇总表。
- 数据接口 `/ops/api/victor-range?site=Inarcs 1|Inarcs 2&start=&end=&resolution=15min|hourly`（≤ 62 天），读 R2 的 `availablePW/`、`GenActivePW/`。
- 网址参数：`/ops/victor?site=ALL|Inarcs 1|Inarcs 2&start=&end=&res=15min|hourly`。

**Company info 弹窗**：TOKAJ 和 VICTOR 的 Overview 页 `Site` 栏有一个 `Company info` 按钮（脚本 `html/company.js`，经 `/ops/company.js` 提供），弹出项目公司信息表。数据在私有 vcom 仓库 `data/company/companies.json`（含税号、账号，**不要写进本仓库**），接口 `/ops/api/company?project=tokaj|victor` 只返回所选项目的公司。

**新增运营页面**：① 建 `ops/ops-<name>.html`（页首加 `<script src="/ops/nav.js"></script>`，并写好二级导航 `.sub-nav`）；② 把 `<name>` 加进 `gate/worker.js` 的 `OPS_PAGE_NAMES`；
③ 在每个运营页的 `.sub-nav` 里加一项（目前有 Overview、Capture Price 和 Imbalance）。对外地址是 `/ops/<name>`。

**权限**：和看板完全分开。`gate/worker.js` 里 `/ops` 开头的一切（含大小写 / 重复斜杠 / 编码变体）只认
`OPS_TOKENS`（Secret，`名字:token` 逗号分隔），登录页 `/ops/login`，Cookie `ops_token` 只在 `/ops` 路径下发送，`/ops/logout` 退出。
普通 `DASHBOARD_TOKENS` 进不去 `/ops`，运营 token 也进不去普通页面；`OPS_TOKENS` 没配置时 `/ops` 返回 404，不影响其它页面。

**数据**：页面请求 `/ops/api/production?site=&start=&end=&resolution=15min|hourly`，gate Worker 在服务端用 Secret `GITHUB_TOKEN`
（fine-grained、只授权 `vcom` 仓库、Contents 只读）直接读私有 vcom 仓库的
`data/theoretical production` 和 `data/production forecast`，按时间对齐后返回 JSON（列：`theoretical_kwh, da, ida1, ida2, ida3, id3_16_20, id3_11_15`）。
另有两个接口给 Capture Price 页用（都只认运营 Cookie）：`/ops/api/theoretical?site=&year=` 原样转发 vcom 仓库整年的 15 分钟理论发电量 CSV（不解析，省 Worker CPU，边缘自动压缩）；
`/ops/api/price` 把 R2 里的 `entsoe/price/HU/15min/HU_<年>.csv`（各年原样拼起来，只有 HU 一列）转发（运营 Cookie 只在 `/ops` 路径下发送，页面直接取 `/r2/…` 会被拦）。
token 只在服务端，不会发给浏览器；数据不会进入本仓库，也不在公开静态文件里。

**表计读数**：和理论发电量一样，Worker 用 `GITHUB_TOKEN` 读私有 vcom 仓库的 `data/meter/tokaj/<年>/15min|hourly/<场站>.csv`（Tokaj 五站），没有用到数据库。
- `/ops/api/meter?site=&start=&end=&resolution=15min|hourly`：按日期范围返回 JSON（列 `Date, metered_kwh`，布达佩斯当地时间、区间起点；空值不返回），Overview 页用。
- `/ops/api/metered?site=&year=`：原样转发整年的 15min CSV，Capture Price 页用。
- Overview 第一张图里有绿色的 “Metered (meter reading)” 实测线（含电网限电），点图例可隐藏；读不到表计数据时页面只在状态栏提示，其它功能不受影响。

**部署清单**（Cloudflare → `energy-dashboard` → Settings → Variables and secrets，类型选 Secret）
1. `OPS_TOKENS`：运营口令，`名字:token`，多个用逗号隔开。
2. `GITHUB_TOKEN`：只读 token。
3. （可选）变量 `GITHUB_REPO`，默认 `hanyu-jian/vcom`。

**Overview 页面口径**
- 蓝线 Theoretical production = VCOM POA 算出的理论发电量（含 AC 限值、不含电网限电），不是电表实测。
- Production forecast：DA 是基准预测，IDA1 → IDA2 → IDA3 → ID3(11-15h) → ID3(16-20h) 是对它的逐次修正；
  某个时段某次修正没有值，就沿用上一版。橙线 = DA 叠加到所选版本为止的所有修正（默认 Latest），灰色虚线 = DA。
  叠加顺序在 `ops-overview.html` 的 `CHAIN`，与 `py/analysis/tokaj_imbalance_price_calculation.py` 的 S/T/U/Y/Z 逻辑一致。
- 汇总表只统计「理论发电量」和对应预测同时有值的时段；Abs. error = Σ|预测 − 理论| / Σ理论。
- 以后做捕获率 / 捕获价格 / 限电率：在 `/production` 里加 `metered_kwh`，价格用 R2 里的 `entsoe/`（经 Worker）和 R2 里的 `enappsys/`，限电率 = (理论 − 实测) / 理论。

**Capture Price 页面口径**（`ops-capture-price.html`，目前只有一张图）
- Summary 里 “Theoretical Production (MWh)” 右边有一块 “Metered Production (MWh)”：表格（月 × 年）和柱状图的样式一样，数据是表计读数（`/ops/api/metered`，含电网限电）。
  Total 时五个场站在某个 15 分钟必须**全部**有读数才计入（空值不当 0），所以 Szuhakálló 1/2 的表计数据结束（目前 2026-09-30）之后，Total 的实测发电量显示为 –；单个场站不受影响。Theoretical 和 Metered 两块的纵坐标使用同一个范围，方便横向对比。上方的捕获价格图和其它面板仍只用理论发电量，Export CSV 里多一组 Metered 列。
- 图 = `html/capture-price.html` 里 “Solar Capture Price – HU” 那张 Deep Dive 图的复刻（Daily / Weekly / Monthly / Quarterly / Yearly；Daily 选年份，其余画全部年份；Price / Ratio 切换；Export CSV），没有风电。
- 顶部 All sites / 五个场站按钮。All sites = 五站理论发电量逐 15 分钟相加（某站该时段无值按 0）。
- 发电量用 vcom 的 15 分钟理论发电量（kWh），电价和基荷价用 `entsoe/price/HU/15min/` 的价格，按时间戳（布达佩斯当地时间、区间起点）对齐；公式与 capture-price 页完全一致：
  `Capture Price pre = Σ(g·p)/Σg`，`post` 把价格 ≤ 0 的时段发电量记 0，`Ratio = Capture Price / Baseload`，非正价时长 = 价格 ≤ 0 的点数 × 0.25 h，基荷价 = 价格简单平均。
- 基荷价用所选周期内全部 15 分钟价格点（含场站投运前，例如 2024 年用整年）；捕获价只用有发电量的时段（缺发电量按 0，权重为 0）。
- 下方 Summary：按钮选 五个场站 / Total（默认 Total，Total 为五站相加）和阈值（Threshold：下拉选 `<` 或 `≤`，右边输入框手动填价格，单位 €/MWh，默认 `≤ 0`；价格低于（或等于）这个值的 15 分钟算"限电"，只影响 Summary 里的 post 相关指标和限电率；输入框里不是有效数字时会标红并保留上一个有效值；选择会同步到网址的 `top` / `tp` 参数，旧链接里的 `thresh=negative|nonpositive` 仍然可用）。顶部的捕获价格图仍按 Price ≤ 0 计算。下面是两列排布的 5 个「上表下图」面板：
  Economic Curtailment Volume（MWh，经济性限电量 = 价格触发阈值的时段的理论发电量）/ Economic Curtailment Ratio（% = 限电量 / 理论发电量）、
  Solar Capture Price post（€/MWh）/ Solar Capture Ratio post（% = Capture Price / 基荷价）、Theoretical Production（MWh）。
  每个表行 = 1–12 月 + 全年（量用 Total，价格 / 比率用 Year），列 = 2024 / 2025 / 2026；图 = 横轴 Jan–Dec，每年一组柱 / 一条线。Export CSV 导出全部面板。
  图里的 post 固定按 Price ≤ 0 限电，表里阈值可切换。

**Overview 第二张卡片（一个发布时刻的 16 档预测）**：横坐标固定为当天 00:00–23:45（96 格，每 15 分钟），橙色区域 = 发布时刻 +15 到 +240 分钟（跨过午夜的画到 23:45）；发布时刻只提供当天的。

**GO 页面口径**（`ops/ops-go.html`，`/ops/go`，二级导航最后一项）
- 内容来自 GO 交易工作簿的 `summary` 表（Tokaj 五站一起交付，所以页面不分场站），数据在私有 vcom 仓库的 `data/go/tokaj_go_sales.csv`（一行一笔交易：year, trade_no, period, signed_mwh, delivered_mwh, unit_price_eur_mwh, amount_eur, delivery_date, signing_date, amended_delivery, buyer, pending_production_months），Worker 的 `/ops/api/go-sales` 原样转发。有新合同或交付量变化时改这个 CSV 即可（`delivered_mwh` 是已交付量，手动更新）。
- 两个表（上下排）：
  ① Contracts（上面有年份下拉：All years / 2024–2027）：和工作簿 summary 一样一笔交易一行，合同签署日期同一天、同一买方的算一个合同（同色标出），一个合同可以有几个不同的交付日和交付量；单价取 csv 里的 `unit_price_eur_mwh`（合同约定的单价），Amount = 已签量 × 单价（页面按这个算），Delivered amount = 已交付量 × 单价（已经拿到的 GO 费用），合计行的单价按已签量加权；每个年份最后一行是该年合计（只有已签量、已交付、未交付、单价、金额的合计）；列顺序：Year、#、Production period、Contract signed、Signed GO、Delivered、Yet-to-be-delivered、Unit price、Amount、Delivery date、Amended date、Buyer；
  ② Yet-to-be-delivered GO：按交付日 + 买方汇总（同一交付日买方不同分开），右上角可选交付日口径：amended（有 amended date 的按 amended date，当前计划）或 original（都按原交付日，看原计划）。每个交付日一行，列是 Signed GO、Delivered GO、Yet-to-be-delivered GO（= 已签 − 已交付）和 Buyer；每个日历年（按交付日的年份）的最后一行是年度汇总：Signed、Delivered、Yet-to-be-delivered 的合计，加上 Production（五站表计合计，2024 年只算 8–12 月，当年只算读满的月份，标 to date；还处于 pending 的月份不算，月份写在 vcom 里 GO csv 的 `pending_production_months` 列，如 `2026-06;2026-07`，在该年里单独一行显示生产期和产量并标 pending，不计入年度 Production）和 Available to deliver（年底手上还能交付的 GO：当年和上一年生产的 GO 各自的 Production（五站表计合计、读满的月份、不含 pending 的月份）减去它们的合同到当年年底为止已交付的量，再相加；超过一年的 GO 不计入，如 2024 年剩下的不会进到 2026 年），只在年度汇总行里有；这张表跟 Contracts 表的年份下拉走（选哪一年只显示交付日在那一年的行）。交付日有 amended date 且只交付了一部分的合同行，在 amended 口径下拆开：已交付的部分留在原交付日，剩下的放到 amended date。点一行：上面 Contracts 表里相加得到这一行的那几行高亮成浅蓝（涉及别的年份时年份下拉自动切到 All years），同时展开这一行的 transaction 明细（Transaction date / Volume / Buyer），再点一次收起；早于今天且还没交付完的标 overdue。网址参数 `/ops/go?year=&dates=original`。
- transaction 明细在 vcom 仓库的 `data/go/tokaj_go_transactions.csv`（delivery_date, buyer, transaction_date, volume_mwh, note, contract_signed, unit_price_eur_mwh；一笔交易对应几个合同就写几行，页面把同交付日、买方、交易日的行合成一笔并按合同拆开显示单价和 Delivered amount），Worker 的 `/ops/api/go-transactions` 原样转发；有了新的交付明细往这个文件里加即可。合同、价格、买方和交付量都在私有的 vcom 仓库里，不要写进本仓库（包括 README）。
- 全年电量用 `/ops/api/metered?resolution=hourly`（五站小时表计，页面按月求和）。

**ID Curtailment 页面口径**（`ops/ops-id-curtailment.html`，`/ops/id-curtailment`，二级导航最后一项；一张 Remaining 图 + 月度汇总表）
- 完全照 EB（平衡公司）S 包 ID curtailment 工作簿的算法，对象是 Sajokaza、Szuhakálló 1、Szuhakálló 2，逐 15 分钟计算后按日 / 周 / 月（表里按月）加总。
- 经济性限电的价格条件按组设置（Economic curt. 上方的输入框编辑当前所选的那一组）：EB 默认 `价格 < 0`（实测 DA = 0 时 EB 仍给出正的 reference，只有 DA < 0 时 reference 才是 0），AXPO 默认 `价格 < 5.25`（AXPO 工作簿的公式）；网址参数 EB 用 `thr`/`op`，AXPO 用 `thrA`/`opA`。场站分两组：**EB** = Sajokaza、Szuhakálló 1、Szuhakálló 2，**AXPO** = Putnok、Serenyfalva，算法完全一样。Site 按钮可选 All sites（5 站合计）/ EB / AXPO / 单站。AXPO 站没有 EB reference：选 AXPO 时 EB reference 和 “EB ref. − Meter” 两列显示 “–”，选 All sites 时这两列和折线图里的 EB reference 只含 EB 三站。AXPO 站的 aFRR、检修、日内限电（Intraday curtailment by AXPO，`id-inputs` CSV 的第 5 列 `Intraday curtailment [MWh]`，只有 AXPO 站有）取自 AXPO 版 ID curtailment 工作簿（1126 版）；日内限电和 aFRR、检修一样从 Remaining 里扣掉（Summary 表多一列 Intraday curt. (AXPO)，只选 EB 时显示 “–”）。Export XLSX 有两个按钮：EB（三站）和 AXPO（两站），版式相同：同样的列和公式，每组两个站（PUT / SER），另外多一组 Intraday Curtailment by AXPO（在 Tech Maintenance by SEP 后面），Remaining 公式多减这一组。
- 参数在 vcom 仓库 `data/id curtailment/parameters.csv`（目前只用到 AC 限值），Worker `/ops/api/id-params` 原样转发。
- 每个 15 分钟：`W` = vcom 理论发电量（已含 DC→AC 限值，不再重算 POA；Summary 表里 Theoretical 列上方的 Loss (%) 可选，默认 0，填 1.8 即 `W × (1 − 1.8 %)`，对应工作簿的损耗，网址参数 `loss`）；`经济性限电 = W`（日前价 ≤ 0，价格为空也算）；
  `Inverter actions U = max(0, W − 设定值% × AC限值)`（设定值为空记 0）；
  `Remaining (MWh) = 0`（设定值 > 95 %），否则 `W − aFRR − 检修 − 表计 − 经济性限电`（设定值为空照常计算）；
  汇总表 `Remaining (%) = 计入的 Remaining / W`（周期内合计值；工作簿 Remaining % 列的原公式是 (W − 经济性限电 − 表计 − 检修 − aFRR − U) / W，不含 tolerance）。
  表计为空记 0；只算到最后一个有表计读数的时段。
- Tolerance（Summary 表里 Remaining 列上方的输入框，默认 1 MWh，对应工作簿 BM–BO 列的阈值，三个场站共用，网址参数 `tol`）：只有 15 分钟 Remaining > tolerance 的时段才计入（工作簿的 “check” 标记和 BQ–BS 列），图和汇总表里的 Remaining 都随它变化；Remaining (%) = 计入的 Remaining / W，同样随 tolerance 变化。
- 图：柱子是每个周期内 15 分钟 Remaining 的正值之和（蓝）/ 负值之和（橙），折线是净值；正值 = 扣掉所有可解释的限电后还有余量。
- 数据：POA 取 `/ops/api/theoretical`（vcom 理论发电量 CSV 的 `POA avg` 列）、表计 `/ops/api/metered`、inverter 设定值 `/ops/api/inverter`、日前价 `/ops/api/price`（HU 列）。
- 手工输入：`/ops/api/id-inputs` 转发 vcom 仓库 `data/id curtailment/<年>/<场站>.csv`，列 `Date, EB reference [MWh], aFRR [MWh], Tech maintenance [MWh]`。
- Export XLSX（页面只保留这一个导出）：导出和 ID curtailment 工作簿一样的表格（`15min` + `PR_Capacity` 两个 sheet，格式、列、公式与工作簿一致，三个场站，按页面所选年份、按 15 分钟）。POA 三个传感器取自 `/ops/api/irradiance`（vcom `data/irradiance`），表里的 Loss（S6:U6）、Tolerance（BM5:BO5）、AC 限值（W6:Y6）取页面当前设置，Theoretical 用 POA 在表里按公式算（容量和 PR 在 `PR_Capacity`），数据只填到各场站最后一个表计读数。文件在浏览器里生成（fflate 打包）。每个公式都逐格写全（不用共享公式），并同时写入计算结果，所以不重算的查看方式（受保护视图、预览、手机）也能看到数值；Excel 打开时仍会重新计算。Remaining (%) = 计入的 Remaining ÷ W，和页面一致。
- 网址参数：`site`（`ALL` 或场站名）、`year`、`freq`（`daily|weekly|monthly`）。

**Ops 页面的网址参数**（Overview / Capture Price / Imbalance 三个页面）：页面上的选择会同步写进地址栏（`history.replaceState`，不增加浏览器历史记录），打开带参数的链接时按参数恢复；缺少或不合法的参数忽略，用默认值。链接里只有选择，没有数据，打开仍要登录 ops。
- `/ops/overview?site=&start=&end=&res=15min|hourly&lead=&bdate=`（`site` = ALL 或站点名，`lead` = 提前量分钟数，`bdate` = 第二张卡片的日期）
- `/ops/imbalance?site=&start=&end=&freq=&lead=&pct=&mode=idc|imb&thr=&cloud=&cm=&dacc=&dabc=&isrc=&il=&icc=&ibc=&ibid=&from=&to=`（`freq` = 15min / hour / day / week / month / quarter / year，`from`、`to` = Summary table 的月份 1–12）
- `/ops/capture-price?site=&year=&mode=price|ratio&ssite=&thresh=negative|nonpositive`

**Imbalance 页面口径**（`ops/ops-imbalance.html`，`/ops/imbalance`，二级导航里排在 Capture Price 后面）

页面上不放说明文字，下面是它的全部口径。

*页面结构*
- 顶部：起止日期（默认前三天，不含今天，因为今天的价格和理论发电量还不完整）、Frequency 点击按钮（15 min / Hourly / Daily / Weekly / Monthly / Quarterly / Yearly，样式同 Price Overview；只影响图表的聚合，不重新请求）。
- Site 按钮（All sites = 五站相加，其余是单站）；它同时驱动图和 Summary table。
- Strategy（图表左边，控件两个一行，分 Cloud / Bid / Curtailment 两块；窄屏时移到图表上方）：**DA bid %**（DA 预测量按多少百分比报进日前市场，默认 100%，0–150%；两个数字框都是纯手动输入，没有上下调节箭头）、**Rest**（没报进 DA 的部分：在 IDC 里平仓 / 全部留在不平衡里）、**IDC lead time**（15–240 分钟，默认 60）、**Curtail if DA price ≤**（€/MWh，留空 = 关闭；日前价小于等于该值的 15 分钟不发电，见下）。
- 图：按所选频率画 DA revenue / IDC revenue / Imbalance cost 的堆叠柱，再叠 **PV revenue**（向下的堆叠柱，默认隐藏）、Total revenue 线、**Profit** 线（100% 报量、之后不交易）。
- Summary table：所选站点 1–12 月（页面载入那一年；Month 列只标 1–12）逐月的 DA revenue、IDC revenue、Revenue (prior to imbalance cost)、Imbalance cost、Total revenue (post imbalance cost)、Imbalance %、**PV revenue**、**Profit**，最后是合计行；没有数据的月份显示 –。右上角的 **From month / To month**（1–12）选一段月份，合计行就变成这一段的合计（如 “Total 3–6”，选中的月份高亮、其余变灰），同时多出一行 “Total 1–12” 保留全年合计；选择只在浏览器里重算，不重新请求。表里的数字随 Strategy 变化，**不受图表日期范围影响**。

*加载方式*：页面一次加载一个日历年（结束日期所在的年份）的 15 分钟结算输入，每个站点按 62 天一块并发请求（和所选日期重叠的块先到，图先画出来，其余在后台继续）；年内改日期、频率、DA bid %、Rest 都在浏览器里算，不再请求；只有换年份或 IDC lead time 才重新加载（约 30 个请求）。把一个日期改到另一个年份时，另一个日期会跟着挪到同一年。

*结算口径*（每 15 分钟，单一不平衡价，所以系统方向不影响总额；和 `py/analysis/tokaj_da_idc_settlement.py`、工作簿核对过的那一版一致）
- H = DA 预测（vcom `production forecast` 的 I 列，用 POA + 我们的公式算出）；AH = 理论发电量（实测 POA 算出，含 AC 限值）；D = DA bid % × H（DA 报量）。
- F = 提前 L 分钟的超短期预测（UST，提前量 ≥ L 里最小的一档；每个格子按日期分段取第一个有值的来源：2026-11-29 及以前 replay > hindcast > live（事后版本优先，没有 replay 的日期用 hindcast），2026-11-29 之后 live > replay > hindcast；分界日是 `gate/worker.js` 里的 `UST_REPLAY_FIRST_UNTIL`，只影响展示，R2 里的三份数据都不改）。
- Rest = IDC：最终仓位 = F，没有 F 的时段 = D（不交易）；Rest = imbalance：最终仓位 = D，不交易。
- DA revenue = P·D/1000；IDC revenue = AA·(最终仓位 − D)/1000；**Imbalance cost = −(最终仓位 − AH)·Pimb/1000**（负 = 成本，正 = 收入）；Revenue (prior to imbalance cost) = DA + IDC；**Total revenue (post imbalance cost) = DA + IDC + Imbalance cost**；**Imbalance % = Imbalance cost / Revenue (prior to imbalance cost)**，即工作簿汇总区的 AQ ÷ AF（不平衡费用合计 ÷ 不平衡前收入合计，月度行用当月合计相除，全年行是先合计再相除，不是各月百分比的平均）；负数表示不平衡侵蚀了这个比例的收入，核对过 Putnok 1–8 月 = −333,839 / 2,441,198 = −13.68%。
- P = 日前价，AA = ID3 指数价，Pimb = 不平衡价，EUR/MWh。100% 报量 + IDC 就是对过工作簿的那一版。
- 只统计「理论发电量和 DA 预测都有值」的时段。价格缺失按 0 计；某个站点某一天完全没有日前价或没有不平衡价（通常是最近一两天）就整天不计，状态栏会写出来。
- 注意：2026-10-29 之前的 UST 是乙方的回测（hindcast，2026-01-01 ~ 10-25）和回放（replay，10-25 起），假设每个发布时刻都有最新实测，所以这些时段 IDC 的结果是**理想条件下的上限**，不是实际运行能拿到的；live 目前实测输入有延迟，精度更差。

*售电公司利润与不发电策略*
- 站点结算款（PV revenue）= AH·P/1000，即当天实测 POA 算出的理论发电量 × 对应日前价，付给光伏场站。
- **Profit = Total revenue (post imbalance cost) − PV revenue**（售电公司最终到手）。
- **Profit % = Profit ÷ PV revenue × 100**（每付给光伏场站 1 欧元多赚多少）：Summary table 最右一列，用橙色底色突出；月度行用当月合计相除，合计行和所选月份范围行是先合计再相除，不是各月百分比的平均；PV revenue ≤ 0 时显示 –。DA-only 的 profit 同理：(P·H − (H−AH)·Pimb)/1000 − AH·P/1000。
- **Curtail if DA price ≤ X**：某 15 分钟日前价 P ≤ X（价格缺失不触发）则场站不发电：DA / IDC / Imbalance cost / Payment 全部为 0；状态栏写出被停发的时段数和电量。DA-only 参照线不受该策略影响。

*Imbalance cost drill-down（溯源）*：Strategy / 图下面的卡片，回答 “某一天的不平衡费用为什么这么高（成本或收益）”。
- **左边排名**：按 Summary table 里 From month / To month 选的月份，列出 |Imbalance cost| 最大的 10 天，同时给出当天的 **Imbalance kWh**（= 最终仓位 − 理论发电量，kWh；正 = 报得比实际发的多）、系统方向 ≤ 0 的时段的不平衡费用、系统方向 > 0 的时段的不平衡费用。**任何一天都可以选**：点排名里的一行、用右上角的 Day 选日期，或用旁边的 ‹ › 翻到前一天 / 后一天（不限于排名里的 10 天）。选到别的年份时，页面会加载那一年（上面图的日期范围会跟着移到那一天）；选的那天没有数据时，页面写明 “no data for this day”，不会跳回别的日子。没手动选时，默认跟着成本最大的那一天（改 Strategy 后会跟着变）。
- **右边联动图**（一天，每 15 分钟，四层共用横轴和提示框，每一层的图例在自己那一层上面）：① 理论发电量、DA 报量、最终仓位（kWh），线之间用色块表示 “DA 报量和理论发电量的差” 怎么来、去了哪里：**橙色块 = IDC 修正掉的**（IDC correction），**红色块 = 修正后最终仓位仍高于理论发电量（报多了，Imbalance: bid more）**，**绿色块 = 最终仓位低于理论发电量（报少了，Imbalance: bid less）**；② 每个时段 **DA 报量 − 理论发电量** 的叠加柱子：橙色 = IDC correction，红 / 绿 = 修正后留在不平衡里的（Imbalance: bid more / bid less，就是 Imbalance kWh = 最终仓位 − 理论发电量）；③ 不平衡价（左轴 EUR/MWh）和系统方向（右轴 MWh，≤ 0 红、> 0 蓝）放在同一层里，左右两个轴的 0 线对齐、刻度在同一条线上；④ 每个时段的不平衡费用（EUR，红 = 成本，绿 = 收益）。读法：DA 报多了 → IDC 买回一部分（橙色）→ 剩下的（红）× 不平衡价（③）= 不平衡费用（④），系统方向（③）≤ 0 时不平衡价通常被推高。
- **下面**：当天合计（不平衡费用、Imbalance kWh、系统方向 ≤ 0 / > 0 各有多少个时段、各占多少，最大的 5 个时段占全天的比例）和当天最大的 8 个时段（理论发电量、DA 报量、最终仓位、Imbalance kWh、日前价、不平衡价、系统方向、不平衡费用）。
- 全部按当前的 Strategy（Cloud / Bid / Curtailment）和 Site 算，口径和上面的图、表完全一致（同一个结算函数）。成本 = −(最终仓位 − 理论发电量) × 不平衡价 ÷ 1000，所以高成本的原因就是下面三样的组合：不平衡量有多大（Imbalance kWh = 仓位 − 理论）、不平衡价有多高（以及比日前价高多少）、当时的系统方向。
- 系统方向来自 MAVIR（R2 `mavir/imbalance/HU_<年>.csv` 第 14 列 `System direction [MWh]`），经 `build_hu_combined.py` 进整合表的 `System direction (MWh)`，`upload_prices_to_r2.py` 把它和三列价格一起写成 `market/prices_HU_<年>.csv`（R2 `eu-market-data`）；Worker 的 `/ops/api/imbalance` 多返回一列 `SD`（没有这一列或没有数据就是 null）。2026 年的数据里，系统方向 ≤ 0 的时段不平衡价大多高于日前价，> 0 的时段大多低于日前价。MAVIR 的 1–9 月是修正数据，之后是 preliminary。
- 网址参数：`dd`（手动选的那一天；不在当前年份时会加载那一年）。

*云量策略*（Strategy 卡片分成 Cloud / Bid / Curtailment 三块）
- **Bid**（平时 / 晴天的策略）：`DA bid, % of DA forecast`（D = DA bid % × H）、`IDC bid, % of IDC volume`（**留空 = 没调整**）、`Rest (not bid in DA)`、`IDC lead time`。
  - **IDC volume（进入 IDC 市场的量）= UST 预测 F − DA 报量 D**，也就是 DA 之后按最新预报还需要在 IDC 里交易的量（正 = 要买进，负 = 要卖出，对应 IDC 买回 / 卖出）。**IDC bid % 是这个量里实际在 IDC 成交的比例**：最终仓位 = D + IDC bid % × (F − D)。100% = 全部成交（最终仓位 = F），20% = 只成交五分之一，0% = 一点不成交；没成交的部分留在不平衡里。和 DA bid % 是同一种意思：DA 是 “H 的 20%”，IDC 是 “IDC 量的 20%”。
  - 只调整 DA %（IDC bid % 留空）：没报进 DA 的部分由 **Rest** 决定，Close out in IDC = 平到 UST 预测 F（等于 IDC bid 100%），Leave in imbalance = 留在不平衡里（等于 IDC bid 0%）。
  - DA % 和 IDC bid % 都调整：按上面的公式，**没成交的部分自动全部留在不平衡里**，这时 Rest 不起作用，置灰。
- **Cloud**：标题旁边一个 On / Off 开关（默认 Off）。
  - **Off**：Bid 里的值对所有时段生效（云量框置灰）。
  - **On**：云量时段按 Cloud 里的值调整，其它（非多云）时段仍然按 Bid 调整：云量**不超过**阈值的时段（晴天）用 Bid 里的值；云多的时段改用云天的值：`DA: bid % when cloudy`（所在小时的**提前一天预报总云量**严格大于 `DA: cloud cover > (%)` 时，替换 DA bid %）、`IDC: bid % when cloudy`（所选云量严格大于 `IDC: cloud cover > (%)` 时，替换 IDC bid %，同样是 IDC 量的成交比例，没成交的部分留在不平衡里）。云天的值留空 = 云多时也和 Bid 一样；阈值留空 = 那一边没有云多的时段。
  - `IDC: cloud forecast`：Latest forecast = Historical Forecast（默认），Day-ahead forecast = 提前一天预报；`IDC: cloud layer`：Total / Low / Mid / High（提前一天预报只有 Total）。
  - DA 和 IDC 两边各自独立判断云多（DA 用提前一天预报总云量，IDC 用所选来源和云层）。
- **Curtailment**：`Curtail when DA price ≤ (EUR/MWh)`（见上）。
- PV revenue 不变（场站仍按实际发电量 × 日前价结算），Curtail 优先于云量策略。状态栏写出两边各有多少个云量时段；云量文件读不到时写 “cloud forecast data unavailable”。
- **云量数据**（Open-Meteo，GMT 转成 Budapest 本地时间，每小时一行）：由服务器抓取程序每 6 小时更新（`py/fetch/weather/fetch_cloud.py`，数据源、频率见 `py/fetch/README.md`），存在 R2 桶 `eu-market-data` 的 `weather/` 下，Worker 的 `/ops/api/cloud` 从 R2 读（代码里保留了读仓库 `data/weather/` 静态文件的退路，仓库删掉这个目录后自然失效）。每个天气模型两份文件 `cloud_<模型>_day1.csv`、`cloud_<模型>_hist.csv`，`models.json` 列出有哪些模型、每个来源有哪些云层、数据从哪天到哪天。页面 Cloud 区的 **Cloud model** 下拉选哪个模型，DA 和 IDC 的云量判断就用哪个模型的数据（想比较不同模型：换一个模型，其他设置不变，看结果）。有三个模型，各有 `day1` 和 `hist` 两个来源（2024-12-31 起，持续更新）：`ifs025`（ECMWF IFS 0.25°，默认）、`arpege_europe`（Météo-France ARPEGE Europe）、`icon_eu`（DWD ICON EU，Open-Meteo 模型名 `dwd_icon_eu`；模型改名时用环境变量 `OM_MODEL_ICON_EU` 设置）。另有一项 `avg`（**Average of the 3 models**，三个模型的平均）：每个小时、每个云层取三个模型的平均数（只用三个模型都有值的小时，所以任何一个模型停更，`avg` 也会跟着停），每次抓取后由 `py/build/average_cloud_models.py` 重新生成。平均数不是真实云量，是几个模型的“共识分数”，但按 2025–2026 年的对比，它和遮光程度（用理论发电量估的代理指标，粗略）的相关性比任何单个模型都高：`day1` 总云量 0.603（IFS 0.525、ARPEGE 0.544、ICON EU 0.546），`hist` 总云量 0.618（0.557 / 0.543 / 0.573）。某个模型只有一种来源时，IDC 的云量来源里另一个选项会置灰。**不同模型云量的平均水平不一样**（2025–2026 年白天小时平均：IFS 0.25° 44%，ARPEGE 54%，ICON EU 64%，同期用理论发电量估出的遮光程度平均 45%），所以阈值不能直接互相套用，比如 60% 在 ICON EU 里比在 IFS 里常见得多。
  - `day1`：Previous Runs API 的 `cloud_cover_previous_day1`（有效时刻前约 24 小时发布的预报）。只有总云量。模型每 6 小时更新一次，`previous_day1` 对下午和傍晚的小时用到的那次运行是 DA 截止（前一天 12:00）之后才发布的，所以对这些小时**略微偏乐观**。
  - `hist`：Historical Forecast API（每次模型运行最前面几小时拼成的序列）。有总 / 低 / 中 / 高云量。它非常接近事后实际，而且每次运行要在起始时间之后几个小时才发布，所以用它回测 IDC 会**明显偏乐观**（比真实 IDC 时刻能拿到的预报新得多）；`Day-ahead forecast` 则偏保守（比真实 IDC 时刻能拿到的更旧）。真实收益大概率在两者之间，只在乐观版有收益的结果不能当真。
  - 两个区域：`west` = Putnok、Serenyfalva（坐标 48.29831, 20.42644），`east` = Sajokaza、Szuhakálló 1、Szuhakálló 2（坐标 48.27581, 20.64581）。列名是 `<层>_<区域>`，层 = `cloud_cover` / `cloud_cover_low` / `cloud_cover_mid` / `cloud_cover_high`。**换模型时请核对这两个坐标落在两个不同的格子里**（网格太粗时两个坐标会落进同一个格子，west 和 east 就没有区别了）。
  - **一个模型的所有数据要用同一个模型**：抓取时每个模型单独请求（`models=` 只带一个，不用 Best match，它是自动混合、不固定）；不同年份缺数据（比如 IFS HRES 9km 在 2025 年 2–7 月没有）就换成同一家的另一个版本，整年统一，并在这里写明。之前的 IFS HRES 9km 数据已经去掉，不能和 2025 年连起来。
  - 转换脚本（抓取程序内部也用它；手动导入 Open-Meteo 网页导出的历史数据时单独运行）：`python3 py/build/convert_open_meteo_cloud.py <模型 id> <day1|hist> <Open-Meteo 多位置导出 CSV> [--label "显示名"]`（模型 id 如 `ifs9km`、`ifs025`、`aifs025`、`gfs`、`icon_eu`、`arpege_europe`……，见脚本里的 KNOWN_MODELS；`location_id` 0 = west、1 = east，其余位置忽略；UTC → Budapest 本地时间；夏令时重复的那个小时取平均；层按列名匹配，列名带模型后缀也认；一份导出里有多个模型会报错；再次运行会把新数据合并进去，同一小时以新的为准；同时更新 `models.json`）。某小时没有云量就按没有云处理。
  - 想要更精确（每个决策时刻只用已经发布的最新一次运行）可以以后用 Single Runs API 做，目前没做。
- Worker 的 `GET /ops/api/cloud?src=day1|hist` 把对应文件原样转发（不解析，几乎不占 CPU）；页面只在对应的阈值框有值时才读，每个文件读一次。
- 网址参数：`cloud`（1 = 开关打开）、`cm`（Cloud model 的 id）、`dacc`、`dabc`（DA 云天比例）、`isrc`（hist / day1）、`il`（total / low / mid / high）、`icc`、`ibc`（IDC 云天比例）、`ibid`（Bid 里的 IDC bid %），其余同上。

*数据与接口*
- `GET /ops/api/imbalance?site=&start=&end=&lead=`（≤ 62 天）：返回该站点该时段逐 15 分钟的结算输入（列式 JSON：`t, H, AH, F, P, AA, PI`），结算本身在浏览器里算。H 和 AH 来自 vcom（`GITHUB_TOKEN`），UST 来自 R2（`ust/`、`ust-replay/`、`ust-hindcast/` 三个视图），价格见下。
- `GET /ops/api/ust-range?site=&start=&end=&resolution=15min|hourly`（≤ 62 天）：理论发电量 + DA + 16 档提前量的 UST（Overview 页的滑块 / 热力图用）。

*哪些年份能算*：结算每个 15 分钟需要 **理论发电量（AH）和 DA 预测（H）都有值**。理论发电量 2024 年起都有；DA 预测来自乙方的 POA 预测（vcom `data/irradiance forecast`、`data/production forecast`），**目前只有 2026-01-02 起**，所以 2025 年及以前选出来没有时段可算，页面显示没有数据。要算 2025 年，需要先把乙方 2025 年的 DA POA 预测拉进 vcom（`py/fetch_hupv_forecast.py --start 2025-01-01 --end 2025-12-31`，再运行 `py/fill_production_forecast.py` 用公式算出 power），这取决于乙方的接口能不能取到历史出稿。价格（hu-market-data / R2）、系统方向（缺了只是显示 “–”，不影响不平衡费用的计算）、UST（hindcast 现在从 2024-01 起都读）都不是限制。

*价格表*：日前价、ID3 价、不平衡价（欧元；2026-09-30 及以前的不平衡价是福林，用 MNB 前一个工作日汇率换算）来自 `py/build/build_hu_combined.py` 整合的 15 分钟表，由服务器抓取程序的 `combined` 任务在 `imbalance`、`enappsys`、`mavir` 任一成功后重建，再用 `py/build/upload_prices_to_r2.py` 取出三列（`DA Price`、`ID3 Price`、`Imbalance Price`，加系统方向，约 1.3 MB / 年）写成 `market/prices_HU_<年>.csv`，同步到 R2 `eu-market-data`。Worker **只读** `eu-market-data` 的 `market/prices_HU_<年>.csv`，没有退回的来源（旧的 poa-forecast 里的 `market/` 和 `hu-market-data` 仓库都不再更新）；读不到时页面报错并写明原因。

*部署清单（价格表）*
服务器抓取程序的 `deploy/.env` 里填好 R2 的几项和 `ENAPPSYS_USER` / `ENAPPSYS_PASS` 即可；Worker 的 `MARKET` 绑定（桶 `eu-market-data`，见 `wrangler.jsonc`）已经够用，不需要额外的 token。

*测试*
- `node gate/tests/worker_imbalance.test.mjs`（需要 python3 + pandas）：Worker 输出经页面里的 `settleSlot`（`ops-imbalance.html` 的 `<core>` 段）算出的结果，和 Python 结算脚本在 1536 个数值上逐项一致（16 档提前量 × {IDC, imbalance} × 报量 100/80/50% × 3 天，含缺失价格和缺失预测），另覆盖价格表只读 `eu-market-data`、没有时 502 且不退回旧来源、参数校验。
- `python py/tests/test_upload_prices_to_r2.py`：三列瘦身、夏令时回拨日重复的小时保留、缺列报错。

### 匈牙利负荷 / 风光预测（ENTSO-E，`forecast` 任务）

服务器抓取程序每 30 分钟（`POLL_FORECAST_MIN`）抓一次匈牙利的日前负荷预测，以及光伏 / 陆上风电的日前、日内预测（`py/fetch/entsoe/fetch_hu_forecast.py`，抓昨天到明天），
写进 `data/entsoe/forecast/HU/HU_<年>.csv`（和 `load` / `solar` / `wind` 一样是当地时间带偏移量、15 分钟一行），跟着 `entsoe/` 一起同步到 R2。
实际值（负荷、光伏、风电）仍由 `gen_load` 任务写在 `data/entsoe/load|solar|wind/HU/15min/`。补历史（一次性）：
`docker compose -p market-poller run --rm -T entsoe-poller python py/fetch/entsoe/fetch_hu_forecast.py --start 2026-01-01 --end 2026-12-15`，再 `python py/tools/sync_to_r2.py --subdir entsoe`。
