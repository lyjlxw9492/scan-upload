'use strict';

/**
 * 构建 GitHub Pages 静态站点：把 index.html 复制到 dist/，并在部署时注入配置。
 *
 * 配置来自环境变量（GitHub Actions 中即仓库 Variables）：
 *   SIGN_API_URL        SCF 函数 URL
 *   PASSCODE            可选上传口令
 *   PAGE_PASSCODE       可选网页访问口令（打开网页先输入口令才进入）
 *   MAX_FILE_SIZE_MB    可选，单个文件大小上限（MB）
 *
 * 用法：node scripts/build-pages.js
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'dist');
const MARKER = '<!-- __DEV_OVERRIDE__ -->';

function buildHtml(env) {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  if (!html.includes(MARKER)) {
    throw new Error('index.html 中缺少注入标记：' + MARKER);
  }

  const override = {};
  if (env.SIGN_API_URL && String(env.SIGN_API_URL).trim()) {
    override.SIGN_API_URL = String(env.SIGN_API_URL).trim();
  }
  if (env.PASSCODE) override.PASSCODE = String(env.PASSCODE);
  if (env.PAGE_PASSCODE) override.PAGE_PASSCODE = String(env.PAGE_PASSCODE);
  if (env.MAX_FILE_SIZE_MB) {
    const n = Number(env.MAX_FILE_SIZE_MB);
    if (Number.isFinite(n) && n > 0) override.MAX_FILE_SIZE_MB = n;
  }

  const json = JSON.stringify(override).replace(/</g, '\\u003c');
  const injection = `<script>Object.assign(window.CONFIG, ${json});</script>`;
  return html.replace(MARKER, () => injection);
}

function main() {
  const env = process.env;
  const html = buildHtml(env);
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'index.html'), html);
  fs.writeFileSync(path.join(OUT_DIR, '.nojekyll'), '');

  const signApiUrl = env.SIGN_API_URL ? String(env.SIGN_API_URL).trim() : '';
  if (!signApiUrl) {
    console.warn('警告：未设置 SIGN_API_URL（GitHub 仓库 Variables），部署后的页面会提示尚未配置签名服务。');
  } else {
    console.log(`构建完成：dist/index.html（SIGN_API_URL = ${signApiUrl}）`);
  }
}

if (require.main === module) main();

module.exports = { buildHtml, MARKER };
