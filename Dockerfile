# ENTSO-E 定时抓取程序（py/poller/entsoe_poller.py）。运行方式见 deploy/docker-compose.yml 和 README 的「服务器抓取程序」。
FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 TZ=UTC
WORKDIR /app
RUN pip install --no-cache-dir pandas requests lxml boto3 openpyxl "enappsys[pandas]"
COPY py/ py/
# 本地工作副本（R2 里数据的拉取结果）放在这个目录，挂载到宿主机，容器重建不丢
VOLUME /app/data
CMD ["python", "py/poller/entsoe_poller.py"]
