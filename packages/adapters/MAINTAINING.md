# 插件与平台适配器专项维护手册

插件已拆成**「固定底座（`apps/extension`）」**和**「平台独立舱（`packages/adapters/src/<平台>`）」**两层。日常平台前端改版、字段调整、加新平台，**全部只在 `packages/adapters/src/<平台>/` 内修改**，互不影响。

---

## 一、出问题时改哪个文件？

每个平台目录结构完全一致，哪块出问题只打开对应的小文件：

| 现象 | 打开的文件 |
|---|---|
| 站点国家识别错了 / 商品详情链接不对 / 新增国家域名 | `<平台>/meta.ts` |
| 遇到新型滑块或验证码页面没停下来（或正常页被误判为风控） | `<平台>/risk.ts` |
| 类目页 / 搜索列表页抓不到商品、缺价格、缺销量、排名不对 | `<平台>/list.ts` |
| 点进商品详情页抓不到精确 SKU 销量、库存或店铺 | `<平台>/detail.ts` |
| 不自动翻下一页 / 瀑布流卡在「查看更多」按钮 | `<平台>/paging.ts` |

---

## 二、2 分钟离线排障流程（不用反复刷浏览器）

1. **在浏览器一键存样本**：打开出问题的平台网页，点浏览器右上角插件图标 → **「保存页面样本」**，得到 `radar-sample-xxx.json`（也可放入对应平台的 `samples/` 目录长期留作回归用例）。
2. **终端离线诊断**：在项目根目录运行：
   ```powershell
   pnpm inspect C:\Users\你的用户名\Downloads\radar-sample-xxx.json
   # 或直接跑某个平台内置的全部样本：
   pnpm inspect temu
   pnpm inspect all
   ```
   终端会直接打印出识别到的站点、币种、风控结果、列表/接口各自提取出的条数、字段覆盖率（价格/图片/链接/销量/评分/位置）及前 8 条明细。
3. **改对应小文件并复验**：修改对应平台的 `list.ts` / `detail.ts` 等，再跑一次 `pnpm inspect` 看到全部通过。
4. **只重新打包该平台专包**：
   ```powershell
   pnpm build:extension -- --only=temu
   ```
   在跑 Temu 的比特浏览器窗口 `chrome://extensions` 点一下「刷新」即可，其他平台（Walmart / eBay）的窗口完全不用动。

---

## 三、全平台包 vs 单平台专包

执行 `pnpm build:extension` 会同时在 `apps/extension/dist/` 下生成：
- `dist/all/`：**全平台合一包**（适合个人日常浏览多平台选品）
- `dist/temu/`、`dist/walmart/`、`dist/ebay/`、`dist/mercadolibre/`：**单平台纯净专包**
  - 代码层已通过构建期 Tree-Shaking 完全剔除其他平台逻辑；
  - `manifest.json` 仅包含该平台自己的域名权限；
  - 自动锁定只向服务器领取该平台的采集任务。

看板「采集 → 安装插件」下拉框里也可以直接选择对应专包下载。
