# dsh-ai-browser

DSH Web 端自研 AI 浏览器插件（先驱验证位：4000）。

## 运行自检

```powershell
node 具体项目\DSH自研插件\dsh-ai-browser\self-check.mjs
```

## 4000 测试位部署

1. 将插件文件同步到 `D:\DSH Pack Launcher\dsh-packs\dsh-fallback-4000\profiles\web\.dsh-launcher-plugin-bodies\dsh-ai-browser\` 与 `...\node_modules\dsh-ai-browser\`；
2. 确认 `profiles\web\package.json` 的 `dependencies` 与 `dsh.profile.bundles` 包含 `dsh-ai-browser`（排在 `dsh-better-sidebar` 之后）；
3. 按端口重启 4000，在浏览器按 `F5` 刷新，从右侧 `dsh-better-sidebar` 的 `+` 菜单打开 **AI 浏览器**。
