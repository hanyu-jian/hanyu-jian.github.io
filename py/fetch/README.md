# 数据抓取（py/fetch）

数据由服务器上的定时抓取程序 `py/poller/entsoe_poller.py`（Docker 常驻）写入，同步到 R2 桶 `eu-market-data`，页面只读 R2。服务器上的 `data/` 是工作副本，丢了可以从 R2 拉回来。同一时间只能有一个程序写 R2。

```
数据源 API ──▶ 服务器 /srv/entsoe-data/<目录>/ ──只传有变化的文件──▶ R2 eu-market-data/<目录>/ ──▶ Worker ──▶ 页面
```

## 1. 数据源、存储位置、更新范围与频率

R2 的对象键 = 服务器 `data/` 下的相对路径（例如 `entsoe/price/HU/15min/HU_2026.csv`），两边内容一致。

| 数据 | 数据源 | 服务器 / R2 存储 | 每次更新范围 | 频率 | 脚本 |
|---|---|---|---|---|---|
| 不平衡价 | ENTSO-E A85，13 国 | `entsoe/imbalance_price/<国家>/{15min,hourly}/<国家>_<年>.csv` | 最近 7 天 → 今天 | 每 15 分钟 | `entsoe/fetch_imbalance.py` |
| 负荷、发电 | ENTSO-E A65 / A75，13 国（负荷 + 21 种发电类型） | `entsoe/{load,solar,wind,generation}/<国家>/{15min,hourly}/` | 最近 7 天 → 今天 | 每 30 分钟 | `entsoe/fetch_entsoe.py --mode gen_load`，再 `build/build_15min.py` 重建 15 分钟光伏 / 风电 |
| 日前价 | ENTSO-E A44，13 国 | `entsoe/price/<国家>/{15min,hourly}/` | 最近 7 天 → 明天 | 布鲁塞尔 12:00–15:00 每 10 分钟，其余每小时 | `entsoe/fetch_entsoe.py --mode price_only` |
| aFRR 容量 | ENTSO-E A81 / B95，RO HU DE BG GR | `entsoe/afrr/<国家>/<up\|down>/{hourly,15min}/` | 今天 −3 天 → 明天 | 每小时 | `entsoe/fetch_afrr_capacity.py --country <国家>` |
| 装机容量 | ENTSO-E A68 | `entsoe/capacity/capacity.csv` | 当前年 | 每月 1 号 05:00 UTC 后一次 | `entsoe/fetch_capacity.py` |
| 云量预报 | Open-Meteo：Previous Runs API（day1）+ Historical Forecast API（hist），模型 ifs025 / arpege_europe / icon_eu | `weather/cloud_<模型>_<day1\|hist>.csv`、`weather/models.json`；`avg` 是三个模型的平均，由脚本生成 | 最近 4 天 → 今天（已有数据更旧时从末尾补起） | 每 6 小时 | `weather/fetch_cloud.py`，再 `build/average_cloud_models.py` |
| HUPX IDA1/2/3、ID3 | EnAppSys（Montel），需要 `ENAPPSYS_USER` / `ENAPPSYS_PASS` | `enappsys/{IDA,ID3}/HU_<年>.csv` | 最近 3 天 → 明天 | 每 6 小时 | `enappsys/fetch_enappsys_ida.py`、`fetch_enappsys_id3.py` |
| HU / RO 平衡能量激活（aFRR / mFRR 激活价格 + 激活量，上调 / 下调） | EnAppSys（Montel）Chart API，需要 `ENAPPSYS_USER` / `ENAPPSYS_PASS`。HU：`hu/elec/balancing/nivanalysis/version3`（2026-10 起加入 PICASSO，只取 PICASSO 的 aFRR 四列并放进下面的 8 列）；补 2026-10 前历史用 `hu/elec/balancing/nivanalysis/pre`（`--legacy`）。RO：`ro/elec/balancing/nivanalysis/version2`（EET 时区，价格已是 EUR，没有 PICASSO）。代码可用 `ENAPPSYS_ENERGY_CODE` / `ENAPPSYS_ENERGY_LEGACY_CODE` / `ENAPPSYS_ENERGY_CODE_RO` 覆盖 | `enappsys/ENERGY/<HU\|RO>_<年>.csv`，固定 8 列：`MFRR / AFRR ACTIVATED PRICE (UP / DOWN) (EUR/MWh)`、`AFRR / MFRR (UP / DOWN) (MW)`（下调量为负；价格 0 = 没有激活）；时间列带偏移的 ISO 时间（HU 为 CET，RO 为 EET）。HU 的 PICASSO 列（`CBMP UP/DOWN` → `AFRR ACTIVATED PRICE`，`AFRR UP/DOWN (PICASSO)` → `AFRR` 量）写入时自动并进这 8 列 | 最近 3 天 → 明天；补历史见第 3 节 | 每小时（独立任务 `energy`，`POLL_ENERGY_MIN`，和 aFRR 容量同频；HU、RO 各跑一次） | `enappsys/fetch_enappsys_energy.py`（RO 加 `--country RO`），体检 `tools/check_energy.py` |
| HUPX 日内连续（QH）成交窗口 VWAP | EnAppSys 成交下载接口（`hu/elec/hupx/tradeevo/download`，每个产品一次请求），需要 `ENAPPSYS_USER` / `ENAPPSYS_PASS` | `enappsys/hupx_id/vwap/<年>/<交割日>.csv`（每个交割日一个文件，每个产品一行：交割前 90~60 分钟的成交量加权均价、窗口成交量和笔数、整个产品的成交量和笔数、是否定稿） | 还没定稿的产品（约 7 个），交割开始后 2 分钟定稿；同时存逐笔成交 `enappsys/hupx_id/trades/<年>/<交割日>.csv.gz` | 每分钟（独立容器 `hupx-poller`，见 `deploy/docker-compose.yml`） | `enappsys/fetch_hupx_trades.py`、`../poller/hupx_poller.py` |
| MAVIR 不平衡价（系统方向） | MAVIR | `mavir/imbalance/HU_<年>.csv` | 最近 30 天内尚未入库的数据日（MAVIR 晚几天才发布） | 每 6 小时 | `mavir/fetch_mavir_imbalance.py` |
| HU 15 分钟整合表 | 上面的日前价 / ID3 / 不平衡价 / 系统方向 | `combined/HU_<年>.csv`（给同事读）、`market/prices_HU_<年>.csv`（页面价格表） | 全部年份重建 | `imbalance`、`enappsys`、`mavir` 任一成功后紧接着 | `build/build_hu_combined.py`，再 `build/upload_prices_to_r2.py` |
| 全量核对 | —— | 服务器本地全部文件 ↔ R2 | 全部文件（含 `generation/*/15min`） | 每天 03:30 UTC 后一次 | `tools/sync_to_r2.py` |

- 每个 ENTSO-E 目录下另有 `manifest.json` 和 `wide/` 宽表缓存，每个周期更新。
- `generation/*/15min`（分技术发电，每国家每年约 30 MB）平时不同步，只在每天的全量核对里上传。
- 每次都重抓最近几天并覆盖，事后修正的数值也会更新；服务器停机超过回看天数要手动补（第 3 节）。
- `fx/MNB.csv`（MNB 汇率，RO 的 aFRR 价格 RON → EUR 用）只在 R2 / 服务器上读取，没有自动抓取。

## 2. 配置（服务器 `deploy/.env`）

| 变量 | 默认 | 含义 |
|---|---|---|
| `ENTSOE_TOKEN` | 必填 | ENTSO-E token |
| `R2_ACCOUNT_ID` / `R2_MARKET_ACCESS_KEY_ID` / `R2_MARKET_SECRET_ACCESS_KEY` / `R2_MARKET_BUCKET` | 必填 | R2 读写 |
| `DATA_DIR` | `/srv/entsoe-data` | 服务器上的数据目录 |
| `POLL_IMBALANCE_MIN` / `POLL_GEN_LOAD_MIN` / `POLL_AFRR_MIN` / `POLL_WEATHER_MIN` / `POLL_ENAPPSYS_MIN` / `POLL_ENERGY_MIN` / `POLL_MAVIR_MIN` | 15 / 30 / 60 / 360 / 360 / 60 / 360 | 各任务间隔（分钟） |
| `ENAPPSYS_ENERGY_CODE` / `ENAPPSYS_ENERGY_LEGACY_CODE` / `ENAPPSYS_ENERGY_CODE_RO` | 见第 1 节 | 可选，覆盖平衡能量激活（HU / HU 2026-10 前 / RO）的 Chart 代码 |
| `ENAPPSYS_USER` / `ENAPPSYS_PASS` | 必填（`enappsys` 任务用） | EnAppSys 账号 |
| `POLL_PRICE_WINDOW_MIN` / `POLL_PRICE_IDLE_MIN` | 10 / 60 | 日前价在 / 不在 12:00–15:00（布鲁塞尔）的间隔 |
| `ENTSOE_COUNTRY_WORKERS` / `ENTSOE_GEN_WORKERS` | 2 / 5 | ENTSO-E 并行数（被限流时调小） |
| `OPEN_METEO_API_KEY` | 空 | 有 Open-Meteo 付费 key 才填；留空走免费接口 |
| `OM_MODEL_ICON_EU` | `dwd_icon_eu` | icon_eu 在 Open-Meteo 的模型名 |

改完重建容器：`docker compose -p market-poller -f deploy/docker-compose.yml up -d --force-recreate`

## 3. 运维

以下命令在服务器的 `~/market-data` 下执行。

```bash
# 日志
docker compose -p market-poller -f deploy/docker-compose.yml logs -f --tail 50
# 各任务上次运行（last_run）和上次完全成功（last_ok）；只有 last_run 没有 last_ok 说明在失败
cat /srv/entsoe-data/poller_status.json
# 手动跑指定任务并同步（任务：imbalance gen_load price afrr capacity weather enappsys energy mavir full_sync）
docker compose -p market-poller -f deploy/docker-compose.yml run --rm entsoe-poller python py/poller/entsoe_poller.py --once weather --no-pull
# 补一段 ENTSO-E 数据（--start 必须给，否则从 2024-01-01 全量拉）
docker compose -p market-poller -f deploy/docker-compose.yml run --rm entsoe-poller python py/fetch/entsoe/fetch_entsoe.py --mode gen_load --start 2026-12-07
# 补一段云量
docker compose -p market-poller -f deploy/docker-compose.yml run --rm entsoe-poller python py/fetch/weather/fetch_cloud.py --start 2026-11-20
# 补平衡能量激活历史（按 31 天一段请求，每段成功就写入，失败的段重试；已有的值不覆盖，只填空格；--start 必须给）
docker compose -p market-poller -f deploy/docker-compose.yml run --rm entsoe-poller python py/fetch/enappsys/fetch_enappsys_energy.py --legacy --start 2024-01-01                   # HU，2026-10 前的列
docker compose -p market-poller -f deploy/docker-compose.yml run --rm entsoe-poller python py/fetch/enappsys/fetch_enappsys_energy.py --start 2026-10-01                              # HU，PICASSO 之后（接口版本 version3）
docker compose -p market-poller -f deploy/docker-compose.yml run --rm entsoe-poller python py/fetch/enappsys/fetch_enappsys_energy.py --country RO --start 2024-01-01             # RO（接口从 2024-07-01 才有数据）
# 体检平衡能量激活数据（只读：列、行数、缺口、每月有值行数、数值范围、符号 / 价量一致性）
docker compose -p market-poller -f deploy/docker-compose.yml run --rm -v "$PWD/py/tools/check_energy.py:/tmp/check.py" entsoe-poller python /tmp/check.py RO
# 更新程序代码
git pull && docker compose -p market-poller -f deploy/docker-compose.yml up -d --build
```

手动补完数据后，运行一次 `--once full_sync --no-pull` 同步到 R2。

**补平衡能量激活历史后要同步到 R2**：用 `--once energy --no-pull`（不带 `--no-pull` 会先从 R2 拉数据，把刚补的本地文件盖成 R2 里的旧版本）。第一次抓取失败时，脚本只打印异常类型（日志里没有带账号的请求参数），失败的日期段会在最后汇总，用 `--start` / `--end` 单独重跑即可。
