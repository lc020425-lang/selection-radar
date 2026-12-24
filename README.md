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
   - 保留完整 OpenAPI + Webhook 双向调度与单接口事务写库 **`POST /api/yingdao/ingest`**（以及自定义流程 `radar_yingdao.write_items()`）。

## 目录结构（5 个核心包 + 可选 `rpa/`）

```text
packages/contracts   共享数据契约（zod）：采集引擎、代理池、榜单、商品、AI 分析、影刀接口
packages/domain      纯业务计算规则：多币种价格、日销差值/评销比推算、自然排名、新品判定、选品评分
packages/adapters    四大平台解析器独立舱：temu / walmart / ebay / mercadolibre
apps/server          Fastify + PostgreSQL 服务端：
                     ├── src/scraper/         内置 Patchright 反指纹引擎 + SOCKS5 隧道 + 商业 API + 独立代理池
                     ├── src/modules/yingdao/ 可选影刀 OpenAPI / Webhook 调度与单接口写库
                     └── src/ai/              商品 AI 清洗建档、跨平台聚类与 10 类联网搜索插件
apps/web             React + Ant Design 看板（发现 / AI 智选 / 采集与引擎代理池 / 设置）
rpa/                 可选影刀专用爬数机脚本（radar_yingdao.py + cdp_collect.mjs）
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
