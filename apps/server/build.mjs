import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';

await rm('dist', { recursive: true, force: true });
await mkdir('dist', { recursive: true });

// 1) 服务端主程序（打包工作区 @radar/* TypeScript 源码）
await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/main.js',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  external: ['pg', 'fastify', '@fastify/*', 'fflate', 'opencc-js', 'zod', 'patchright', 'patchright-core', 'happy-dom'],
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});

// 2) 免 Docker 独立远程采集机启动包（供新机器轻量部署，仅需 Node + Chrome）
await build({
  entryPoints: ['src/workerCli.ts'],
  outfile: 'dist/worker.js',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  external: ['patchright', 'patchright-core', 'happy-dom', 'zod'],
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});

await cp('migrations', 'dist/migrations', { recursive: true });
console.log('server built → dist/main.js + dist/worker.js');
