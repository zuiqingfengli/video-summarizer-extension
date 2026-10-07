#!/usr/bin/env node
// 一条命令发版：npm run release -- 0.5.0
// 流程：bump 版本 → 构建 → 打包 zip → commit → tag → push → gh release 挂包。
// 网络依赖步骤（push / gh release）失败时打印手动命令，不中断已完成部分。
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import net from 'node:net';

const arg = process.argv[2] ?? 'patch'; // npm version 语义：x.y.z | patch | minor | major
const run = (cmd) => { console.log(`\n$ ${cmd}`); execSync(cmd, { stdio: 'inherit', shell: true }); };
const tryRun = (cmd) => { try { run(cmd); return true; } catch { return false; } };

run(`npm version ${arg} --no-git-tag-version`);
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const tag = `v${version}`;
const zip = `.output/video-summarizer-extension-${version}-chrome.zip`;

run('npx wxt build');
run('npm run zip');
run('git add -A');
if (!tryRun(`git commit -m "chore: bump version to ${version}"`)) {
  console.log('\n⚠ 无变更可提交或 commit 失败——继续后续步骤');
}
if (!tryRun(`git tag ${tag}`)) console.log(`\n⚠ tag ${tag} 已存在或创建失败`);

// push/gh release 需要能访问 GitHub。国内直连不通时自动启用本地代理：
// 已设 HTTPS_PROXY/https_proxy 时尊重原值不探测；端口可用 RELEASE_PROXY 覆盖
// （默认 Clash 常用端口 7890）。先 TCP 探测代理端口活着才注入，没开代理的机器不受影响。
if (!process.env.HTTPS_PROXY && !process.env.https_proxy) {
  const proxyUrl = process.env.RELEASE_PROXY ?? 'http://127.0.0.1:7890';
  try {
    const { hostname, port } = new URL(proxyUrl);
    const up = await new Promise(res => {
      const s = net.connect(Number(port) || 7890, hostname);
      s.setTimeout(800);
      s.once('connect', () => { s.destroy(); res(true); });
      s.once('timeout', () => { s.destroy(); res(false); });
      s.once('error', () => res(false));
    });
    if (up) {
      process.env.HTTPS_PROXY = process.env.HTTP_PROXY =
        process.env.https_proxy = process.env.http_proxy = proxyUrl;
      console.log(`检测到本地代理 ${proxyUrl} → git push / gh release 走代理`);
    }
  } catch { /* RELEASE_PROXY 无法解析就跳过自动代理 */ }
}

// 轻量 tag 不被 --follow-tags 推送，显式推分支 + tag
if (!tryRun(`git push origin master ${tag}`)) {
  console.log(`\n⚠ push 失败（网络/权限）。恢复后手动执行：\n  git push origin master ${tag}`);
}
if (!tryRun(`gh release create ${tag} "${zip}" --title "${tag}" --generate-notes`)) {
  console.log(`\n⚠ gh release 失败（缺 gh / 未登录 / 网络）。手动执行：\n  gh release create ${tag} "${zip}" --title "${tag}" --generate-notes`);
}
console.log(`\n✅ 完成：${tag} → ${zip}`);
