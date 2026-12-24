# 影刀 Temu US 周任务桥接

将 `radar_weekly_yingdao.py` 放进影刀应用的 Python 模块目录。要求 Python 3.10+，无需第三方包。只处理已授权的 Temu US 任务。模块不打开浏览器、不接管登录、不提供采集脚本。

1. 在隔离环境为影刀建立独立身份，executor 设为 yingdao，仅分配 Temu US 轨道。将 HTTPS 中枢地址和随机令牌分别保存在影刀的配置与秘密变量中。禁止记录请求头、任务字典或响应。仅允许 localhost 或 IPv4 回环用于本地 HTTP 测试。
2. 同一 Python 进程调用 `claim_temu_task(hub, token)`。返回 None 即本次结束。保存 task，按 task.url、expected、maxPages 核对入口和目标。守护线程每 45 秒续租。跨进程积木请传第三参数 False，使用计时积木每 45 秒调用 `heartbeat_temu_task(hub, token, task)`。401、403、409 或心跳异常都应停止，不得继续提交或更换身份。
3. 影刀提供每页商品数组，字段见下例。优先传稳定的商品 ID，缺少 ID 时支持商品链接中的 -g-数字.html 或 goods_id 参数。使用按页有序的原始数据，不能用占位商品凑数。店铺任务提供与 shopKey 一致的 shop.id。
4. 仅在确实到达自然末尾时传 list_exhausted=True。桥接短榜按 min(20, expected) 保守判断。条数不足上报 insufficient_items，不写入旧榜。超时、页面错误或验证墙不属于自然末尾。
5. 人工中止时调用 `fail_temu_task(hub, token, task, "rpa_abort", True)`。遇到 403 或挑战页用 http_403 或 challenge 并设置 permanent=True。429 如无等待信息应以 http_429 永久失败并暂停，不能重试或切换出口。Hub 会持久暂停受影响的站点，重启不能解除。请按[切换手册](../docs/weekly-cutover.md)由管理员核实后再恢复。不要把原始异常作为错误码。入库只有在读取响应超时时才原样重放一次，若仍不确定请在中枢查看任务状态。

仅用于隔离测试的合成数据示例（预设 expected=2）：

```python
import radar_weekly_yingdao as radar

task = radar.claim_temu_task(hub, token)
if task is not None:
    rows = [
        {"goods_id": "1001", "title": "示例 A", "price": "$12.49",
         "salesTip": "1.2K+ sold", "page": 1},
        {"link": "https://example.invalid/demo-g-1002.html", "title": "示例 B",
         "sold": "348 sold", "page": 2},
    ]
    receipt = radar.submit_temu_task(hub, token, task, rows)
    assert receipt == {"ok": True, "action": "published", "count": 2}
```

本地单测执行 `python -m unittest discover -s rpa -p "test_*.py"`。跨语言集成测试在 apps/server/test/hardening.test.ts，通过本地回环和独立 PostgreSQL 库验证自动续租、入库和失败。
