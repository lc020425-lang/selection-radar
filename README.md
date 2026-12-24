# Selection Radar v3 · 跨境选品与全网 AI 分析看板

稳定、免比特浏览器、可直接上云部署的跨境选品数据系统，支持 **Temu / Walmart / eBay / 美客多（Mercado Libre）** 四大平台。采集层采用 **三引擎可插拔架构**，彻底告别指纹浏览器冷启动卡死，抓完数据单事务写入 PostgreSQL，自动计算自然排名、7 天销量增量、多币种毛利与全网 AI 深度分析。

## 三大可插拔采集引擎（看板一键切换）

1. **内置反指纹引擎（Patchright · 默认推荐 · 免比特浏览器）**
   - 服务端直接驱动 Patchright 反指纹 Chrome/Chromium（冷启动 < 1 秒、`webdriver=false`），**彻底摆脱比特浏览器卡死与弹窗**。
   - **零脚本注入提取**：Node 侧原生监听 `page.on('response')` 捕获 API JSON + 静态 `happy-dom` 解析 DOM，绕过 CSP 限制且对反爬脚本零侵入。
   - **独立代理 IP 池**：支持批量粘贴带账密 SOCKS5 / HTTP 住宅代理，内置零依赖进程内 HTTP→SOCKS5 认证隧道（远端域名解析、零 DNS 泄露），按榜单国家智能轮转与健康分冷却；支持一次性从旧比特浏览器迁移代理 IP。
   - **直接上云**：`Dockerfile` 内置 Patchright Chromium + `Xvfb` 虚拟屏，Linux 无头云服务器无需显示器即可跑真实桌面浏览器指纹。
2. **商业抓取 API（免维护代理 & 反爬）**
   - 一键切换 **ScraperAPI / ScrapingBee / Bright Data Web Unlocker / Decodo (Smartproxy) / 自定义 HTTP 网关**，无需自己买代理与养号，返回的 HTML 直接经 `@radar/adapters` 零浏览器解析入库。
3. **影刀任务中心（可选外部 RPA 通道）**
   - 周任务由 agent 或影刀主动领取。旧的 `/api/yingdao/ingest` 仍不可用。新协议见下文。

## 目录结构（5 个核心包）

```text
packages/contracts   共享数据契约（zod）：采集引擎、代理池、榜单、商品、AI 分析、影刀接口
packages/domain      纯业务计算规则：多币种价格、日销差值/评销比推算、自然排名、新品判定、选品评分
packages/adapters    四大平台解析器独立舱：temu / walmart / ebay / mercadolibre
apps/server          Fastify + PostgreSQL 服务端：
                     ├── src/scraper/         内置 Patchright 反指纹引擎 + SOCKS5 隧道 + 商业 API + 独立代理池
                     ├── src/weekly.ts        可选周批次与快照入库
                     └── src/ai/              商品 AI 清洗建档、跨平台聚类与 10 类联网搜索插件
apps/web             React + Ant Design 看板（发现 / AI 智选 / 采集与引擎代理池 / 设置）
compose.yaml / Dockerfile / install.sh   Linux 云服务器单镜像部署（内置 Patchright + Xvfb）
scripts/start-local.ps1 / start.bat      Windows 本机一键启动
```

## 启动与部署

### 本机启动（Windows）
```powershell
cd E:\selection-radar-v2
pnpm install
.\start.bat
```

### 部署到云服务器（Linux · 免比特浏览器）
```bash
bash install.sh --domain radar.example.com --translate
```
部署完成后访问看板 **「采集」** 页，在 **「独立代理 IP 池」** 粘贴住宅代理（或切到 **「商业抓取 API」** 填入 API Key），打开 **「到期自动定时抓取」** 即可 7×24 小时无人值守采集。

### 开发与测试
```powershell
pnpm typecheck   # 5 个工作区包全量 TS 类型检查
pnpm build       # 构建前后端与解析探针
pnpm test        # 运行全部 86 项单元 + PostgreSQL 集成测试
```

## 周批次与外部执行方（默认关闭）

迁移 018 只新增表和可空列。先确保旧任务已结束。通过数据库配置 tracks.weekly_executor（agent 或 yingdao）和 weekly_worker（执行身份 id）。这两个字段同时为空的轨道沿用原流程，分配后退出原排程和手动采集。恢复旧模式时同时清空这两列和 weekly_size。仅关闭开关会暂停已分配轨道。

服务端设置 WEEKLY_ENABLED=true，并将 WEEKLY_WORKERS 配成 JSON 数组。每项包含唯一 id（1 至 80 位字母数字、下划线或短横线）、executor 和唯一 sha256（执行方随机令牌的 SHA-256 小写十六进制摘要）。每个身份独立生成 32 随机字节并用 base64url 无填充编码，摘要针对编码后的文本。只通过 HTTPS 用 Authorization 请求头传 Bearer 令牌，不复用旧 worker 密钥，不记录请求体或租约。修改配置后重启服务。

后台任务每分钟补齐 TIMEZONE 当周（周一零点起）的启用轨道。每周每轨一条，过周不补交。只领取与当前配置匹配的任务，周内修改计划字段可能让该轨道暂停到下周。失败终态不自动重试。任务历史保留在 weekly_tasks。

### 执行协议

使用 JSON POST，前缀为 `/api/weekly/agent/` 或 `/api/weekly/yingdao/`。两者使用相同字段，区分凭据。旧 worker 无需改变，参与周任务需要实现下列协议。

1. `claim` 提交空对象。返回 task 为 null 或含 runId、trackId、weekStart、leaseId、expiresAt 和 spec 的任务。spec 给出平台、站点、入口 URL、页数上限、轨道类型、店铺标识、目标数和实际应交数 expected。
2. `heartbeat` 只提交 runId、trackId、weekStart、leaseId，每分钟一次，返回新 expiresAt。租约五分钟，超时由下一次领取直接回收，保留 runId 并更换 leaseId。
3. `ingest` 在上述四字段之外提交 platform、site、pageUrl（与 spec.url 完全一致）、source（api、ssr、fiber 或 dom）、complete 为 true 及 items。商品遵循 packages/contracts/src/observation.ts 的 Observation，限 list，位置必填，页码从 1 连续，商品 ID 和位置各自唯一，链接仅 HTTP(S) 或 null，ext 只允许可选布尔 international。指定店铺时 shop.id 须匹配。完整样例见 apps/server/test/weekly.test.ts。
4. 一次提交整榜。默认严格等于 target_count。已确认的短榜在排程前设置 weekly_size（1 至 target_count）。服务端先在内存校验，再在一个数据库事务内写入商品、观察、排名、指标队列和回执。指标按原有后台任务异步刷新。不支持分片、空榜或自行缩短。采集失败时用 `fail` 仅提交四个租约字段，不发布。
5. 成功返回 ok 为 true。响应丢失时当周原样重交终态请求可取得同一回执。400 检查字段，401/403 检查令牌和执行方，409 停止使用旧任务或冲突结果。不要把验证页或部分结果作为完整快照提交。
