'use strict';

/**
 * 腾讯云 SCF 云函数：为浏览器直传 COS 生成预签名 PUT URL
 *
 * 部署方式：腾讯云 SCF 控制台 → 新建 Node.js 云函数 → 粘贴本文件 → 开启「函数 URL」
 *
 * 环境变量：
 *   COS_SECRET_ID      必填，建议使用只授权该 bucket PutObject 的子账号密钥
 *   COS_SECRET_KEY     必填
 *   COS_BUCKET         必填，含 APPID，如 mybucket-1250000000
 *   COS_REGION         必填，如 ap-guangzhou
 *   COS_PREFIX         可选，对象前缀，默认 uploads/
 *   ALLOWED_ORIGIN     可选，允许的网页来源，默认 *；多个用英文逗号分隔
 *                      如 https://yourname.github.io
 *   UPLOAD_PASSCODE    可选，上传口令；设置后前端需在 x-upload-passcode 头带上相同口令
 *   PAGE_PASSCODE      可选，网页访问口令；设置后打开网页需先输入口令才进入（纯前端校验）
 *   URL_EXPIRES        可选，预签名 URL 有效期（秒），默认 600，范围 60~86400
 *   MAX_FILE_SIZE_MB   可选，声明大小上限（MB），默认 200，仅作前置校验
 *   COS_ENDPOINT       可选，覆盖 COS 域名，仅本地 mock 测试用
 *   SIGN_API_URL       可选，网页里使用的签名服务地址；默认按请求的 Host 头自动生成（即函数 URL 自身）
 *
 * 路由：
 *   GET  / 或 /index.html  返回上传网页（配置由环境变量注入，无需 GitHub Pages）
 *   POST /                 生成预签名 PUT URL（原有接口）
 *                          请求体 { filename, contentType, size, folder? }
 *                          folder 可选：前端指定的分类目录（如 柜体号-日期-地点/2-UNIT1/2.1-xxx），
 *                          不传时沿用 uploads/日期/ 的旧规则；传入时会校验字符集与层级
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PAGE_MARKER = '<!-- __DEV_OVERRIDE__ -->';
let cachedPageTemplate = null;

const EXT_WHITELIST = new Set([
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'bmp', 'tif', 'tiff',
  'pdf', 'txt', 'md', 'csv', 'json',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'mp4', 'mov', 'm4v', 'webm', 'mp3', 'm4a', 'wav', 'aac',
  'zip', 'rar', '7z',
]);

const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'application/pdf': 'pdf',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'text/plain': 'txt',
  'application/zip': 'zip',
};

/** 与官方 cos-nodejs-sdk-v5 相同的 URL 安全编码 */
function camSafeUrlEncode(str) {
  return encodeURIComponent(str)
    .replace(/!/g, '%21')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A');
}

function hmacSha1Hex(key, data) {
  return crypto.createHmac('sha1', key).update(data).digest('hex');
}

function sha1Hex(data) {
  return crypto.createHash('sha1').update(data).digest('hex');
}

function clampInt(value, min, max, dflt) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

function getConfig(env = process.env) {
  return {
    secretId: String(env.COS_SECRET_ID || '').trim(),
    secretKey: String(env.COS_SECRET_KEY || '').trim(),
    bucket: String(env.COS_BUCKET || '').trim(),
    region: String(env.COS_REGION || 'ap-guangzhou').trim(),
    prefix: env.COS_PREFIX || 'uploads/',
    endpoint: String(env.COS_ENDPOINT || '').trim(),
    allowedOrigin: String(env.ALLOWED_ORIGIN || '*').trim(),
    passcode: env.UPLOAD_PASSCODE || '',
    pagePasscode: env.PAGE_PASSCODE || '',
    urlExpires: clampInt(env.URL_EXPIRES, 60, 86400, 600),
    maxFileSizeMb: clampInt(env.MAX_FILE_SIZE_MB, 1, 5120, 200),
    publicUrl: String(env.SIGN_API_URL || '').trim(),
  };
}

/** 读取上传网页模板：云上在代码包根目录（index.html），仓库里在项目根目录 */
function loadPageTemplate() {
  if (cachedPageTemplate !== null) return cachedPageTemplate;
  const candidates = [
    path.join(__dirname, 'index.html'),
    path.join(__dirname, '..', '..', 'index.html'),
  ];
  for (const file of candidates) {
    try {
      const html = fs.readFileSync(file, 'utf8');
      if (html.includes(PAGE_MARKER)) {
        cachedPageTemplate = html;
        return html;
      }
    } catch (e) {
      // 尝试下一个路径
    }
  }
  cachedPageTemplate = '';
  return '';
}

/** 把配置注入网页模板（替换 __DEV_OVERRIDE__ 标记），与 scripts/build-pages.js 的做法一致 */
function renderPage(template, cfg, host, proto) {
  let signUrl = cfg.publicUrl;
  if (!signUrl && host) signUrl = `${proto || 'https'}://${host}`;
  if (!signUrl) signUrl = '/';
  const override = {
    SIGN_API_URL: signUrl,
    PASSCODE: cfg.passcode || '',
    PAGE_PASSCODE: cfg.pagePasscode || '',
    MAX_FILE_SIZE_MB: cfg.maxFileSizeMb,
  };
  const json = JSON.stringify(override).replace(/</g, '\\u003c');
  const injection = `<script>Object.assign(window.CONFIG, ${json});</script>`;
  return template.replace(PAGE_MARKER, () => injection);
}

function htmlResponse(html) {
  return {
    statusCode: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Disposition': 'inline',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    },
    body: html,
  };
}

function resolveCorsOrigin(allowed, requestOrigin) {
  if (!allowed || allowed === '*') return '*';
  const list = allowed.split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length) return '*';
  if (requestOrigin && list.includes(requestOrigin)) return requestOrigin;
  return list[0];
}

function corsHeaders(origin) {
  const headers = {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type, x-upload-passcode',
    'Access-Control-Max-Age': '600',
  };
  if (origin !== '*') headers.Vary = 'Origin';
  return headers;
}

function jsonResponse(statusCode, body, origin, extraHeaders) {
  return {
    statusCode,
    headers: Object.assign(
      {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
      corsHeaders(origin),
      extraHeaders || {}
    ),
    body: JSON.stringify(body),
  };
}

function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) {
      const v = headers[key];
      return Array.isArray(v) ? String(v[0] == null ? '' : v[0]) : String(v == null ? '' : v);
    }
  }
  return '';
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function pickExtension(filename, contentType) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(filename || '').trim());
  if (m && EXT_WHITELIST.has(m[1].toLowerCase())) return '.' + m[1].toLowerCase();
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  const ext = MIME_TO_EXT[mime];
  return ext ? '.' + ext : '';
}

function normalizePrefix(prefix) {
  let p = String(prefix == null ? '' : prefix)
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  p = p
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .join('/');
  if (!p) p = 'uploads';
  return p.endsWith('/') ? p : p + '/';
}

/**
 * 校验并规范化前端传入的分类目录（如「CAB001-20270102-ZD/2-UNIT1/2.1-UNIT1低压箱二次线」）。
 * 只允许：中文、字母、数字、下划线、连字符、点、空格、括号；最多 4 级，每级最长 60 字符。
 * 不合法时抛错（调用方返回 400），空值返回 ''。
 */
function sanitizeFolder(raw) {
  const text = String(raw == null ? '' : raw).trim().replace(/\\/g, '/');
  if (!text) return '';
  if (text.length > 200) throw new Error('folder 过长');
  const parts = text.replace(/^\/+|\/+$/g, '').split('/');
  if (parts.length > 4) throw new Error('folder 层级过多');
  const SEG_RE = /^[\w\u4e00-\u9fff.()（）\- ]+$/;
  const clean = parts.map((seg) => {
    const s = seg.trim();
    if (!s || s === '.' || s === '..' || s.length > 60 || !SEG_RE.test(s)) {
      throw new Error('folder 含有非法路径');
    }
    return s;
  });
  return clean.join('/');
}

/** 按北京时间（UTC+8）拆分日期和时间，方便在 COS 控制台按天查找 */
function beijingParts(nowMs) {
  const d = new Date(nowMs + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return {
    date: `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`,
    time: `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`,
  };
}

function buildObjectKey({ filename, contentType, prefix, folder, nowMs, randomHex }) {
  const { date, time } = beijingParts(nowMs == null ? Date.now() : nowMs);
  const ext = pickExtension(filename, contentType);
  const rnd = randomHex || crypto.randomBytes(6).toString('hex');
  let dir = date;
  if (folder !== undefined && folder !== null && String(folder).trim() !== '') {
    // 传了 folder 时以 folder 作为分类目录（同样走校验，非法直接抛错）
    dir = sanitizeFolder(folder);
  }
  return `${normalizePrefix(prefix)}${dir}/${time}-${rnd}${ext}`;
}

function safeContentType(contentType) {
  const s = String(contentType || '').trim();
  if (!s || s.length > 100 || /[\r\n\u0000-\u001f\u007f]/.test(s)) return 'application/octet-stream';
  return s;
}

/**
 * 生成 COS v5 预签名 PUT URL。
 * 算法与官方 cos-nodejs-sdk-v5 的 sdk/util.js#getAuth 保持一致：
 * 只对 host 头签名，q-url-param-list 为空。
 */
function signPutUrl(opts) {
  const { secretId, secretKey, bucket, region, key, expires = 600, endpoint, nowMs } = opts || {};
  if (!secretId || !secretKey) throw new Error('missing SecretId/SecretKey');
  if (!key) throw new Error('missing key');

  const base = String(endpoint || `https://${bucket}.cos.${region}.myqcloud.com`).replace(/\/+$/, '');
  const host = new URL(base).host;
  const cleanKey = String(key).replace(/^\/+/, '');

  const start = Math.floor((nowMs == null ? Date.now() : nowMs) / 1000) - 1;
  const end = start + expires;
  const keyTime = `${start};${end}`;

  // 签名用原始 pathname（与官方 SDK 的 Pathname = '/' + Key 一致）
  const pathname = '/' + cleanKey;
  // URL 用编码后的 pathname，保留 '/'
  const encodedKey = camSafeUrlEncode(cleanKey).replace(/%2F/g, '/');

  // q-header-list=host：HttpString 最后一段为 "host=<encoded host>\n"
  const httpString = ['put', pathname, '', 'host=' + camSafeUrlEncode(host), ''].join('\n');
  const signKey = hmacSha1Hex(secretKey, keyTime);
  const stringToSign = ['sha1', keyTime, sha1Hex(httpString), ''].join('\n');
  const signature = hmacSha1Hex(signKey, stringToSign);

  const query = [
    'q-sign-algorithm=sha1',
    'q-ak=' + secretId,
    'q-sign-time=' + keyTime,
    'q-key-time=' + keyTime,
    'q-header-list=host',
    'q-url-param-list=',
    'q-signature=' + signature,
  ].join('&');

  return {
    url: `${base}/${encodedKey}?${query}`,
    key: cleanKey,
    host,
    keyTime,
    expiresAt: end,
  };
}

/**
 * 兼容两种事件格式：
 * 1) SCF「函数 URL」：{ httpMethod, headers, body, path, queryString }
 * 2) API 网关 / AWS HTTP API 风格：{ requestContext: { http: { method } }, headers, body, isBase64Encoded }
 */
function normalizeEvent(event) {
  const ev = event && typeof event === 'object' ? event : {};
  const ctxHttp = ev.requestContext && ev.requestContext.http;
  const method = ev.httpMethod || (ctxHttp && ctxHttp.method) || ev.method || 'GET';
  const headers = ev.headers && typeof ev.headers === 'object' ? ev.headers : {};
  let bodyText = ev.body == null ? '' : ev.body;
  if (ev.isBase64Encoded && typeof bodyText === 'string' && bodyText) {
    bodyText = Buffer.from(bodyText, 'base64').toString('utf8');
  }
  if (typeof bodyText === 'object') bodyText = JSON.stringify(bodyText);
  const rawPath = ev.path || ev.rawPath || (ev.requestContext && ev.requestContext.http && ev.requestContext.http.path) || '/';
  let reqPath = String(rawPath || '/').split('?')[0];
  if (!reqPath.startsWith('/')) reqPath = '/' + reqPath;
  return { method: String(method).toUpperCase(), headers, bodyText: String(bodyText), path: reqPath };
}

async function main(event, context) {
  const cfg = getConfig();
  const req = normalizeEvent(event);
  const reqOrigin = getHeader(req.headers, 'origin');
  const origin = resolveCorsOrigin(cfg.allowedOrigin, reqOrigin);

  if (req.method === 'OPTIONS') {
    return { statusCode: 204, headers: corsHeaders(origin), body: '' };
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (req.path !== '/' && req.path !== '/index.html') {
      return jsonResponse(404, { error: '页面不存在' }, origin);
    }
    const template = loadPageTemplate();
    if (!template) {
      return jsonResponse(
        500,
        { error: '云函数代码包缺少 index.html，请用 scripts/deploy-scf.js 重新部署云函数' },
        origin
      );
    }
    const host = getHeader(req.headers, 'host');
    const proto = getHeader(req.headers, 'x-forwarded-proto') || 'https';
    const res = htmlResponse(renderPage(template, cfg, host, proto));
    if (req.method === 'HEAD') res.body = '';
    return res;
  }
  if (req.method !== 'POST') {
    return jsonResponse(405, { error: '仅支持 GET / POST 请求' }, origin, { Allow: 'GET, POST, OPTIONS' });
  }

  let body;
  try {
    body = req.bodyText ? JSON.parse(req.bodyText) : {};
  } catch (e) {
    return jsonResponse(400, { error: '请求体必须是 JSON' }, origin);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};

  if (cfg.passcode) {
    const provided =
      getHeader(req.headers, 'x-upload-passcode') ||
      (typeof body.passcode === 'string' ? body.passcode : '');
    if (!safeEqual(provided, cfg.passcode)) {
      return jsonResponse(401, { error: '上传口令错误' }, origin);
    }
  }

  const missing = [];
  if (!cfg.secretId) missing.push('COS_SECRET_ID');
  if (!cfg.secretKey) missing.push('COS_SECRET_KEY');
  if (!cfg.bucket) missing.push('COS_BUCKET');
  if (!cfg.region) missing.push('COS_REGION');
  if (missing.length) {
    return jsonResponse(
      500,
      { error: `云函数缺少环境变量：${missing.join(', ')}` },
      origin
    );
  }

  if (body.size !== undefined && body.size !== null) {
    const size = Number(body.size);
    if (!Number.isFinite(size) || size < 0) {
      return jsonResponse(400, { error: 'size 参数不正确' }, origin);
    }
    if (size > cfg.maxFileSizeMb * 1024 * 1024) {
      return jsonResponse(413, { error: `文件超过 ${cfg.maxFileSizeMb}MB 限制` }, origin);
    }
  }

  const filename = typeof body.filename === 'string' ? body.filename.slice(0, 255) : '';
  const contentType = typeof body.contentType === 'string' ? body.contentType.slice(0, 100) : '';
  const nowMs = Date.now();

  let folder = '';
  if (body.folder !== undefined && body.folder !== null) {
    if (typeof body.folder !== 'string') {
      return jsonResponse(400, { error: 'folder 参数不正确' }, origin);
    }
    try {
      folder = sanitizeFolder(body.folder);
    } catch (err) {
      return jsonResponse(400, { error: err && err.message ? err.message : 'folder 参数不正确' }, origin);
    }
  }

  const key = buildObjectKey({
    filename,
    contentType,
    prefix: cfg.prefix,
    folder,
    nowMs,
    randomHex: crypto.randomBytes(6).toString('hex'),
  });

  let signed;
  try {
    signed = signPutUrl({
      secretId: cfg.secretId,
      secretKey: cfg.secretKey,
      bucket: cfg.bucket,
      region: cfg.region,
      key,
      expires: cfg.urlExpires,
      endpoint: cfg.endpoint || undefined,
      nowMs,
    });
  } catch (err) {
    return jsonResponse(500, { error: '生成签名失败：' + (err && err.message ? err.message : '未知错误') }, origin);
  }

  return jsonResponse(
    200,
    {
      key,
      url: signed.url,
      expiresAt: signed.expiresAt,
      headers: { 'Content-Type': safeContentType(contentType) },
    },
    origin
  );
}

module.exports = {
  main,
  signPutUrl,
  buildObjectKey,
  pickExtension,
  normalizePrefix,
  sanitizeFolder,
  camSafeUrlEncode,
  getConfig,
  resolveCorsOrigin,
  renderPage,
  loadPageTemplate,
  PAGE_MARKER,
};
