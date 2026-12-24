# 新增平台适配器模板

复制 `temu` 或 `walmart` 文件夹，改名为新平台名（例如 `shein`），按下面 6 个小文件填空即可，**无需手改 `apps/extension` 底座代码或 `manifest.json`**：

1. **`meta.ts`**：定义 `SHEIN_MATCH_PATTERNS = ['*://*.shein.com/*']`（构建脚本会自动把它写进插件 `manifest.json`）、域名匹配、站点代码识别、标准商品链接清洗。
2. **`risk.ts`**：识别验证码 / 滑块 / 频率限制页。
3. **`paging.ts`**：解析列表页码、生成第 N 页 URL（无限滚动平台返回 `null`，可选提供 `findLoadMore` 点击底部按钮）。
4. **`list.ts`**：列表区与搜索结果区解析（接口响应或 SSR / DOM），**页面主列表里的商品需填 `position: { page, index }`**。
5. **`detail.ts`**：单品详情页解析（`o.depth = 'detail'`）。
6. **`index.ts`**：组装导出 `PlatformAdapter`。
7. **`samples/`**：放 1~2 个从浏览器「保存页面样本」导出的 `.json`，用 `pnpm inspect <平台名>` 一键验证。

最后在以下两处注册新平台名即可自动生成单平台专包与看板筛选项：
- `packages/contracts/src/common.ts`：`PLATFORMS` 与 `PLATFORM_LABELS`
- `packages/adapters/src/index.ts`：`ADAPTERS`、`packages/adapters/package.json` 的 `exports`
