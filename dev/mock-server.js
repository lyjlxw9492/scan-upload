'use strict';

/**
 * 本地联调服务（不需要腾讯云账号）：
 *   GET  /            返回 index.html（自动注入 SIGN_API_URL = '/sign'）
 *   POST /sign        调用 server/scf-sign/index.js 生成预签名 URL
 *   PUT  /uploads/*   模拟 COS，把上传的文件保存到 dev/uploads/
 *
 * 用法：node dev/mock-server.js   （默认端口 8787，可用 PORT 环境变量修改）
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const INDEX_HTML = path.join(ROOT, 'index.html');
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const PORT = parseInt(process.env.PORT, 10) || 8787;

// mock 默认环境变量（已存在的真实配置优先）
process.env.COS_SECRET_ID = process.env.COS_SECRET_ID || 'MOCK_SECRET_ID';
process.env.COS_SECRET_KEY = process.env.COS_SECRET_KEY || 'MOCK_SECRET_KEY';
process.env.COS_BUCKET = process.env.COS_BUCKET || 'mockbucket-1250000000';
process.env.COS_REGION = process.env.COS_REGION || 'ap-guangzhou';
process.env.COS_PREFIX = process.env.COS_PREFIX || 'uploads/';
process.env.COS_ENDPOINT = process.env.COS_ENDPOINT || `http://127.0.0.1:${PORT}`;
process.env.ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';

const signHandler = require(path.join(ROOT, 'server', 'scf-sign', 'index.js'));

function corsFor(req) {
  const origin = req.headers.origin || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type, x-upload-passcode',
    'Access-Control-Expose-Headers': 'ETag',
    Vary: 'Origin',
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }, extraHeaders || {}));
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(url.pathname);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsFor(req));
      res.end();
      return;
    }

    // 静态页面
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      let inject = '<script>window.CONFIG.SIGN_API_URL = "/sign";</script>';
      if (process.env.PAGE_PASSCODE) {
        const extra = JSON.stringify({ PAGE_PASSCODE: String(process.env.PAGE_PASSCODE) }).replace(/</g, '\\u003c');
        inject += `<script>Object.assign(window.CONFIG, ${extra});</script>`;
      }
      const html = fs.readFileSync(INDEX_HTML, 'utf8').replace('<!-- __DEV_OVERRIDE__ -->', inject);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    // 签名接口：把 HTTP 请求包装成 SCF 函数 URL 事件
    if (req.method === 'POST' && pathname === '/sign') {
      const raw = await readBody(req);
      const event = {
        httpMethod: 'POST',
        path: '/sign',
        headers: req.headers,
        body: raw.toString('utf8'),
        queryString: {},
      };
      const result = await signHandler.main(event, {});
      res.writeHead(result.statusCode || 200, result.headers || {});
      res.end(result.body || '');
      return;
    }

    // 模拟 COS PUT 上传
    if (req.method === 'PUT' && pathname.startsWith('/uploads/')) {
      if (!url.searchParams.get('q-signature') || !url.searchParams.get('q-ak')) {
        sendJson(res, 403, { error: '缺少签名参数' }, corsFor(req));
        req.resume();
        return;
      }
      const rel = pathname.replace(/^\/+/, '');
      const target = path.resolve(UPLOAD_DIR, rel);
      if (!target.startsWith(UPLOAD_DIR + path.sep)) {
        sendJson(res, 400, { error: '非法路径' }, corsFor(req));
        req.resume();
        return;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = target + '.part';
      const ws = fs.createWriteStream(tmp);
      req.pipe(ws);
      ws.on('error', () => {
        sendJson(res, 500, { error: '写入失败' }, corsFor(req));
      });
      ws.on('finish', () => {
        fs.renameSync(tmp, target);
        const size = fs.statSync(target).size;
        console.log(`[mock-cos] 已保存 ${rel} (${size} bytes)`);
        res.writeHead(200, Object.assign({
          ETag: '"mock-etag"',
          'Content-Type': 'application/json; charset=utf-8',
        }, corsFor(req)));
        res.end(JSON.stringify({ ok: true, key: rel, size }));
      });
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  } catch (err) {
    console.error('[mock-server] 出错：', err);
    if (!res.headersSent) sendJson(res, 500, { error: '内部错误' });
    else res.end();
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n本地联调服务已启动：`);
  console.log(`  电脑访问：http://localhost:${PORT}`);
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        console.log(`  手机访问（同一 Wi-Fi）：http://${net.address}:${PORT}`);
      }
    }
  }
  console.log(`  上传文件保存到：${UPLOAD_DIR}\n`);
});
