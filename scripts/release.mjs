#!/usr/bin/env node
// 一条命令发版：npm run release -- 0.5.0
// 流程：bump 版本 → 构建 → 打包 zip → commit → tag → push → gh release 挂包。
// 网络依赖步骤（push / gh release）失败时打印手动命令，不中断已完成部分。
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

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

// 轻量 tag 不被 --follow-tags 推送，显式推分支 + tag
if (!tryRun(`git push origin master ${tag}`)) {
  console.log(`\n⚠ push 失败（网络/权限）。恢复后手动执行：\n  git push origin master ${tag}`);
}
if (!tryRun(`gh release create ${tag} "${zip}" --title "${tag}" --generate-notes`)) {
  console.log(`\n⚠ gh release 失败（缺 gh / 未登录 / 网络）。手动执行：\n  gh release create ${tag} "${zip}" --title "${tag}" --generate-notes`);
}
console.log(`\n✅ 完成：${tag} → ${zip}`);
