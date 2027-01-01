'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const net = require('node:net');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const sign = require('../server/scf-sign/index.js');
const buildPages = require('../scripts/build-pages.js');
const deployScf = require('../scripts/deploy-scf.js');

// 官方 SDK 的 util.getAuth 作为签名基准
const sdkDir = path.dirname(require.resolve('cos-nodejs-sdk-v5/package.json'));
const cosUtil = require(path.join(sdkDir, 'sdk', 'util.js'));

const ROOT = path.resolve(__dirname, '..');

const ENV_KEYS = [
  'COS_SECRET_ID', 'COS_SECRET_KEY', 'COS_BUCKET', 'COS_REGION', 'COS_PREFIX',
  'COS_ENDPOINT', 'ALLOWED_ORIGIN', 'UPLOAD_PASSCODE', 'URL_EXPIRES', 'MAX_FILE_SIZE_MB',
  'SIGN_API_URL',
];

function withEnv(overrides, fn) {
  const saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  for (const k of ENV_KEYS) {
    if (Object.prototype.hasOwnProperty.call(overrides, k)) {
      if (overrides[k] === undefined) delete process.env[k];
      else process.env[k] = overrides[k];
    } else {
      delete process.env[k];
    }
  }
  const restore = () => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
  let result;
  try {
    result = fn();
  } catch (err) {
    restore();
    throw err;
  }
  if (result && typeof result.then === 'function') return result.finally(restore);
  restore();
  return result;
}

const BASE_ENV = {
  COS_SECRET_ID: 'handler-test-secret-id',
  COS_SECRET_KEY: 'handlerTestSecretKey',
  COS_BUCKET: 'testbucket-1250000000',
  COS_REGION: 'ap-guangzhou',
};

function postEvent(body, headers, method) {
  // SCF「函数 URL」事件格式
  return {
    httpMethod: method || 'POST',
    path: '/',
    headers: Object.assign({ 'content-type': 'application/json' }, headers || {}),
    body: typeof body === 'string' ? body : JSON.stringify(body),
    queryString: {},
  };
}

test('signPutUrl 与官方 SDK getAuth 逐字符一致（默认域名）', () => {
  const secretId = 'test-secret-id-not-real';
  const secretKey = 'test-secret-key-not-real';
  const bucket = 'examplebucket-1250000000';
  const region = 'ap-guangzhou';
  const expires = 600;
  const nowMs = 1766937600000;
  const expectedKeyTime = `${Math.floor(nowMs / 1000) - 1};${Math.floor(nowMs / 1000) - 1 + expires}`;

  const keys = [
    'uploads/20261229/120000-abcdef123456.jpg',
    'uploads/中文 目录/文件(1)*!\'测试.png',
    'a/b/c.txt',
  ];

  for (const key of keys) {
    const out = sign.signPutUrl({ secretId, secretKey, bucket, region, key, expires, nowMs });
    const auth = cosUtil.getAuth({
      SecretId: secretId,
      SecretKey: secretKey,
      Method: 'PUT',
      Key: key,
      Bucket: bucket,
      Region: region,
      KeyTime: expectedKeyTime,
      Expires: expires,
    });

    assert.equal(out.keyTime, expectedKeyTime);
    assert.equal(out.expiresAt, Math.floor(nowMs / 1000) - 1 + expires);
    assert.equal(out.host, `${bucket}.cos.${region}.myqcloud.com`);
    assert.equal(out.url.slice(out.url.indexOf('?') + 1), auth, `签名不一致: ${key}`);
    assert.ok(
      out.url.startsWith(`https://${bucket}.cos.${region}.myqcloud.com/${key.split('/')[0]}/`),
      `URL 前缀不正确: ${out.url}`
    );
  }
});

test('signPutUrl 与官方 SDK getAuth 逐字符一致（自定义 endpoint / 带端口 host）', () => {
  const secretId = 'mock-secret-id';
  const secretKey = 'mockSecretKey';
  const key = 'uploads/20261229/120000-abcdef123456.jpg';
  const expires = 900;
  const nowMs = 1766937600000;
  const expectedKeyTime = `${Math.floor(nowMs / 1000) - 1};${Math.floor(nowMs / 1000) - 1 + expires}`;
  const endpoint = 'http://127.0.0.1:8787';

  const out = sign.signPutUrl({ secretId, secretKey, bucket: 'mock-1250000000', region: 'ap-guangzhou', key, expires, nowMs, endpoint });
  const auth = cosUtil.getAuth({
    SecretId: secretId,
    SecretKey: secretKey,
    Method: 'PUT',
    Pathname: '/' + key,
    Headers: { Host: '127.0.0.1:8787' },
    KeyTime: expectedKeyTime,
    Expires: expires,
  });

  assert.equal(out.host, '127.0.0.1:8787');
  assert.equal(out.url.slice(out.url.indexOf('?') + 1), auth);
  assert.ok(out.url.startsWith('http://127.0.0.1:8787/uploads/'));
});

test('buildObjectKey / pickExtension / normalizePrefix 行为', () => {
  // 北京时间 2026-12-30 00:30:05（UTC 2026-12-29 16:30:05）
  const nowMs = Date.UTC(2026, 11, 29, 16, 30, 5);
  assert.equal(
    sign.buildObjectKey({ filename: '照片.JPG', contentType: 'image/jpeg', prefix: 'uploads/', nowMs, randomHex: 'abc123' }),
    'uploads/20261230/003005-abc123.jpg'
  );
  // 不在白名单的扩展名被丢弃
  assert.equal(
    sign.buildObjectKey({ filename: '../../evil.sh', contentType: '', prefix: 'uploads/', nowMs, randomHex: 'abc123' }),
    'uploads/20261230/003005-abc123'
  );
  // 没有扩展名时按 MIME 推断
  assert.equal(
    sign.buildObjectKey({ filename: 'photo', contentType: 'image/png', prefix: 'uploads/', nowMs, randomHex: 'abc123' }),
    'uploads/20261230/003005-abc123.png'
  );
  // 前缀规范化：去掉 .. 段、补齐结尾斜杠
  assert.equal(sign.normalizePrefix('/../my/./prefix'), 'my/prefix/');
  assert.equal(sign.normalizePrefix(''), 'uploads/');
  assert.equal(sign.normalizePrefix('a\\b\\'), 'a/b/');
  assert.equal(sign.pickExtension('a.txt', ''), '.txt');
  assert.equal(sign.pickExtension('a.html', ''), '');
});

test('buildObjectKey / sanitizeFolder：按分类目录生成对象 key', () => {
  const nowMs = Date.UTC(2026, 11, 29, 16, 30, 5);
  // 传入 folder：uploads/柜体号-日期-地点/二级/三级/时间-随机.ext
  assert.equal(
    sign.buildObjectKey({
      filename: 'IMG_001.HEIC',
      contentType: 'image/heic',
      prefix: 'uploads/',
      folder: 'CAB001-20270102-ZD/2-UNIT1/2.1-UNIT1低压箱二次线',
      nowMs,
      randomHex: 'abc123',
    }),
    'uploads/CAB001-20270102-ZD/2-UNIT1/2.1-UNIT1低压箱二次线/003005-abc123.heic'
  );
  // 空 folder 沿用旧规则（按日期分目录）
  assert.equal(
    sign.buildObjectKey({ filename: 'a.jpg', contentType: 'image/jpeg', prefix: 'uploads/', folder: '', nowMs, randomHex: 'abc123' }),
    'uploads/20261230/003005-abc123.jpg'
  );
  // 规范化：去掉首尾斜杠、反斜杠转正斜杠、段落去空格
  assert.equal(sign.sanitizeFolder('/ CAB001-20270102-ZD / 3-其他 /'), 'CAB001-20270102-ZD/3-其他');
  // 姓名作为第一级目录（共 4 级）
  assert.equal(
    sign.sanitizeFolder('张三/CAB001-20270102-FACTORY/2-UNIT1/2.1-UNIT1低压箱二次线'),
    '张三/CAB001-20270102-FACTORY/2-UNIT1/2.1-UNIT1低压箱二次线'
  );
  assert.equal(sign.sanitizeFolder(''), '');
  // 非法路径：.. / 空段 / 非法字符 / 层级过多 / 过长 都要拒绝
  assert.throws(() => sign.sanitizeFolder('../etc/passwd'));
  assert.throws(() => sign.sanitizeFolder('a//b'));
  assert.throws(() => sign.sanitizeFolder('a/b?x=1'));
  assert.throws(() => sign.sanitizeFolder('a/b/c/d/e'));
  assert.throws(() => sign.sanitizeFolder('x'.repeat(61)));
  assert.throws(() => sign.buildObjectKey({ filename: 'a.jpg', contentType: '', prefix: 'uploads/', folder: '..', nowMs, randomHex: 'abcdef' }));
});

test('云函数 main：folder 参数校验与生成路径', async () => {
  await withEnv(BASE_ENV, async () => {
    const ok = await sign.main(postEvent({
      filename: 'p.jpg',
      contentType: 'image/jpeg',
      size: 1,
      folder: 'CAB002-20270102-SFT/1-柜体前后左右/1.1-正面',
    }), {});
    assert.equal(ok.statusCode, 200);
    const data = JSON.parse(ok.body);
    assert.match(data.key, /^uploads\/CAB002-20270102-SFT\/1-柜体前后左右\/1\.1-正面\/\d{6}-[0-9a-f]{12}\.jpg$/);
    assert.ok(data.url.includes('/uploads/CAB002-20270102-SFT/1-%E6%9F%9C%E4%BD%93%E5%89%8D%E5%90%8E%E5%B7%A6%E5%8F%B3/1.1-%E6%AD%A3%E9%9D%A2/'));
    assert.ok(data.url.includes('q-signature='));

    const bad = await sign.main(postEvent({ filename: 'p.jpg', contentType: 'image/jpeg', size: 1, folder: '../evil' }), {});
    assert.equal(bad.statusCode, 400);
    assert.match(JSON.parse(bad.body).error, /folder/);

    const badType = await sign.main(postEvent({ filename: 'p.jpg', contentType: 'image/jpeg', size: 1, folder: 123 }), {});
    assert.equal(badType.statusCode, 400);
  });
});

test('云函数 main：OPTIONS / 非 POST / 非法 JSON', async () => {
  await withEnv(BASE_ENV, async () => {
    const opt = await sign.main(postEvent({}, { origin: 'https://foo.github.io' }, 'OPTIONS'), {});
    assert.equal(opt.statusCode, 204);
    assert.equal(opt.headers['Access-Control-Allow-Origin'], '*');
    assert.equal(opt.headers['Access-Control-Allow-Methods'], 'GET, POST, OPTIONS');
    assert.match(opt.headers['Access-Control-Allow-Headers'], /x-upload-passcode/);

    const put = await sign.main(postEvent({}, {}, 'PUT'), {});
    assert.equal(put.statusCode, 405);

    const bad = await sign.main(postEvent('{not json'), {});
    assert.equal(bad.statusCode, 400);
    assert.match(JSON.parse(bad.body).error, /JSON/);

    // 兼容 API 网关 / AWS HTTP API 风格的事件格式
    const legacyEvent = {
      requestContext: { http: { method: 'POST', path: '/' } },
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filename: 'a.jpg', contentType: 'image/jpeg', size: 1 }),
      isBase64Encoded: false,
    };
    const legacy = await sign.main(legacyEvent, {});
    assert.equal(legacy.statusCode, 200);

    // base64 编码请求体
    const b64Event = {
      httpMethod: 'POST',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ filename: 'b.png', contentType: 'image/png', size: 1 })).toString('base64'),
      isBase64Encoded: true,
    };
    const b64 = await sign.main(b64Event, {});
    assert.equal(b64.statusCode, 200);
    assert.match(JSON.parse(b64.body).key, /\.png$/);
  });
});

test('云函数 main：GET / 返回上传网页并注入配置', async () => {
  await withEnv(
    Object.assign({}, BASE_ENV, {
      UPLOAD_PASSCODE: 'p@ss<1>',
      MAX_FILE_SIZE_MB: '30',
    }),
    async () => {
      const getEvent = (p, headers, method) => ({
        httpMethod: method || 'GET',
        path: p || '/',
        headers: headers || {},
        body: '',
      });

      const res = await sign.main(
        getEvent('/', { host: '1539799175-bqqsrv4c8t.ap-guangzhou.tencentscf.com' }),
        {}
      );
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['Content-Type'], 'text/html; charset=utf-8');
      assert.equal(res.headers['Content-Disposition'], 'inline');
      assert.ok(!res.body.includes(sign.PAGE_MARKER), '标记应被替换');
      assert.ok(
        res.body.includes(
          '"SIGN_API_URL":"https://1539799175-bqqsrv4c8t.ap-guangzhou.tencentscf.com"'
        )
      );
      assert.ok(res.body.includes('"MAX_FILE_SIZE_MB":30'));
      assert.ok(res.body.includes('"PASSCODE":"p@ss\\u003c1>"'));
      // 页面仍包含主脚本
      assert.match(res.body, /setAttribute\('capture', 'environment'\)/);

      // /index.html 同样返回页面；其他路径 404
      const index = await sign.main(getEvent('/index.html', { host: 'x.example.com' }), {});
      assert.equal(index.statusCode, 200);
      const notFound = await sign.main(getEvent('/foo', {}), {});
      assert.equal(notFound.statusCode, 404);

      // HEAD 返回空 body；缺 host 时退回相对地址 '/'
      const head = await sign.main(getEvent('/', {}, 'HEAD'), {});
      assert.equal(head.statusCode, 200);
      assert.equal(head.body, '');
      const noHost = await sign.main(getEvent('/', {}), {});
      assert.ok(noHost.body.includes('"SIGN_API_URL":"/"'));

      // SIGN_API_URL 环境变量优先
      await withEnv(
        Object.assign({}, BASE_ENV, { SIGN_API_URL: 'https://custom.example.com' }),
        async () => {
          const custom = await sign.main(getEvent('/', { host: 'ignored.example.com' }), {});
          assert.ok(custom.body.includes('"SIGN_API_URL":"https://custom.example.com"'));
        }
      );
    }
  );
});

test('renderPage：配置里的 < 被转义', () => {
  const html = sign.renderPage(
    `<script>window.CONFIG = {};</script>${sign.PAGE_MARKER}`,
    { publicUrl: '', passcode: '</script><x>', maxFileSizeMb: 50 },
    'h.example.com',
    'https'
  );
  assert.ok(!html.includes('</script><x>'));
  assert.ok(html.includes('"PASSCODE":"\\u003c/script>\\u003cx>"'));
});

test('云函数 main：正常返回预签名 URL', async () => {
  await withEnv(BASE_ENV, async () => {
    const res = await sign.main(postEvent({ filename: 'photo.jpg', contentType: 'image/jpeg', size: 12345 }), {});
    assert.equal(res.statusCode, 200);
    const data = JSON.parse(res.body);
    assert.match(data.key, /^uploads\/\d{8}\/\d{6}-[0-9a-f]{12}\.jpg$/);
    assert.ok(data.url.startsWith('https://testbucket-1250000000.cos.ap-guangzhou.myqcloud.com/uploads/'));
    assert.match(data.url, /q-sign-algorithm=sha1/);
    assert.match(data.url, /q-header-list=host/);
    assert.match(data.url, /q-signature=[0-9a-f]{40}/);
    assert.equal(data.headers['Content-Type'], 'image/jpeg');
    assert.equal(typeof data.expiresAt, 'number');
    assert.equal(res.headers['Content-Type'], 'application/json; charset=utf-8');
    // 连续两次生成不同的 key
    const res2 = await sign.main(postEvent({ filename: 'photo.jpg', contentType: 'image/jpeg', size: 12345 }), {});
    assert.notEqual(JSON.parse(res2.body).key, data.key);
  });
});

test('云函数 main：缺少环境变量返回 500 并提示变量名', async () => {
  await withEnv({ COS_REGION: 'ap-guangzhou' }, async () => {
    const res = await sign.main(postEvent({ filename: 'a.jpg', contentType: 'image/jpeg', size: 1 }), {});
    assert.equal(res.statusCode, 500);
    const err = JSON.parse(res.body).error;
    assert.match(err, /COS_SECRET_ID/);
    assert.match(err, /COS_BUCKET/);
  });
});

test('云函数 main：口令校验', async () => {
  await withEnv(Object.assign({}, BASE_ENV, { UPLOAD_PASSCODE: 's3cret' }), async () => {
    const denied = await sign.main(postEvent({ filename: 'a.jpg', contentType: 'image/jpeg', size: 1 }), {});
    assert.equal(denied.statusCode, 401);

    const wrong = await sign.main(
      postEvent({ filename: 'a.jpg', contentType: 'image/jpeg', size: 1 }, { 'x-upload-passcode': 'nope' }),
      {}
    );
    assert.equal(wrong.statusCode, 401);

    const ok = await sign.main(
      postEvent({ filename: 'a.jpg', contentType: 'image/jpeg', size: 1 }, { 'X-Upload-Passcode': 's3cret' }),
      {}
    );
    assert.equal(ok.statusCode, 200);
  });
});

test('云函数 main：大小限制与 ALLOWED_ORIGIN 匹配', async () => {
  await withEnv(
    Object.assign({}, BASE_ENV, {
      MAX_FILE_SIZE_MB: '1',
      ALLOWED_ORIGIN: 'https://foo.github.io, https://bar.example.com',
    }),
    async () => {
      const tooBig = await sign.main(postEvent({ filename: 'big.jpg', contentType: 'image/jpeg', size: 2 * 1024 * 1024 }), {});
      assert.equal(tooBig.statusCode, 413);

      const matched = await sign.main(
        postEvent({ filename: 'a.jpg', contentType: 'image/jpeg', size: 1 }, { origin: 'https://bar.example.com' }),
        {}
      );
      assert.equal(matched.headers['Access-Control-Allow-Origin'], 'https://bar.example.com');

      const unmatched = await sign.main(
        postEvent({ filename: 'a.jpg', contentType: 'image/jpeg', size: 1 }, { origin: 'https://evil.example.com' }),
        {}
      );
      assert.equal(unmatched.headers['Access-Control-Allow-Origin'], 'https://foo.github.io');
      assert.equal(unmatched.headers.Vary, 'Origin');
    }
  );
});

test('index.html 内联脚本语法正确且包含必要配置项', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('<!-- __DEV_OVERRIDE__ -->'), '缺少本地 mock 注入标记');
  const scripts = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(html)) !== null) scripts.push(m[1]);
  assert.ok(scripts.length >= 2, '应包含配置脚本和主脚本');
  scripts.forEach((code, i) => {
    assert.doesNotThrow(() => new vm.Script(code, { filename: `index.html#script${i}` }));
  });
  assert.match(html, /setAttribute\('capture', 'environment'\)/);
  assert.match(html, /SIGN_API_URL:/);
  assert.match(html, /PASSCODE:/);
});

test('scripts/build-pages.js：注入配置且不残留标记', () => {
  const html = buildPages.buildHtml({
    SIGN_API_URL: ' https://abc.ap-guangzhou.tencentscf.com ',
    PASSCODE: 'p@ss<1>',
    PAGE_PASSCODE: 'gate<2>',
    MAX_FILE_SIZE_MB: '30',
  });
  assert.ok(!html.includes(buildPages.MARKER));
  assert.ok(html.includes('Object.assign(window.CONFIG, '));
  assert.ok(html.includes('"SIGN_API_URL":"https://abc.ap-guangzhou.tencentscf.com"'));
  assert.ok(html.includes('"MAX_FILE_SIZE_MB":30'));
  assert.ok(!html.includes('</script><'), '注入内容里的 < 必须被转义');
  assert.ok(html.includes('"PASSCODE":"p@ss\\u003c1>"'));
  assert.ok(html.includes('"PAGE_PASSCODE":"gate\\u003c2>"'));

  const empty = buildPages.buildHtml({});
  assert.ok(empty.includes('Object.assign(window.CONFIG, {});'));

  const invalidSize = buildPages.buildHtml({ MAX_FILE_SIZE_MB: 'abc' });
  assert.ok(invalidSize.includes('Object.assign(window.CONFIG, {});'));
});

test('scripts/deploy-scf.js：配置校验与部署计划', () => {
  assert.deepEqual(deployScf.validateConfig({}), [
    'TENCENTCLOUD_SECRET_ID',
    'TENCENTCLOUD_SECRET_KEY',
    'COS_SECRET_ID',
    'COS_SECRET_KEY',
    'COS_BUCKET',
    'COS_REGION',
  ]);

  const plan = deployScf.buildPlan({
    COS_SECRET_ID: 'id',
    COS_SECRET_KEY: 'key',
    COS_BUCKET: 'b-1250000000',
    COS_REGION: 'ap-guangzhou',
    ALLOWED_ORIGIN: 'https://foo.github.io',
    UPLOAD_PASSCODE: '',
  });
  assert.equal(plan.functionName, 'scan-upload-sign');
  assert.equal(plan.namespace, 'default');
  assert.equal(plan.region, 'ap-guangzhou');
  assert.equal(plan.runtime, 'Nodejs18.15');
  assert.equal(plan.role, 'SCF_QcsRole');
  assert.equal(plan.handler, 'index.main');
  assert.deepEqual(
    plan.variables.map((v) => v.Key),
    ['COS_SECRET_ID', 'COS_SECRET_KEY', 'COS_BUCKET', 'COS_REGION', 'ALLOWED_ORIGIN']
  );
  assert.ok(!plan.variables.some((v) => v.Value === ''));

  const custom = deployScf.buildPlan({
    SCF_FUNCTION_NAME: 'my-fn',
    SCF_NAMESPACE: 'ns',
    SCF_REGION: 'ap-shanghai',
    SCF_RUNTIME: 'Nodejs20.19',
  });
  assert.equal(custom.functionName, 'my-fn');
  assert.equal(custom.namespace, 'ns');
  assert.equal(custom.region, 'ap-shanghai');
  assert.equal(custom.runtime, 'Nodejs20.19');
});

test('scripts/deploy-scf.js：ZIP 打包内容正确可解压', () => {
  const zip = deployScf.packSource();
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  // 末尾 EOCD：条目数 = 3（index.js / package.json / index.html）
  const eocdOffset = zip.length - 22;
  assert.equal(zip.readUInt32LE(eocdOffset), 0x06054b50);
  assert.equal(zip.readUInt16LE(eocdOffset + 10), 3);

  // 依次解析本地文件头并解压比对
  const files = {};
  let offset = 0;
  while (zip.readUInt32LE(offset) === 0x04034b50) {
    const method = zip.readUInt16LE(offset + 8);
    const compSize = zip.readUInt32LE(offset + 18);
    const size = zip.readUInt32LE(offset + 22);
    const nameLen = zip.readUInt16LE(offset + 26);
    const extraLen = zip.readUInt16LE(offset + 28);
    const name = zip.toString('utf8', offset + 30, offset + 30 + nameLen);
    const dataStart = offset + 30 + nameLen + extraLen;
    const compressed = zip.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? zlib.inflateRawSync(compressed) : compressed;
    assert.equal(data.length, size);
    files[name] = data;
    offset = dataStart + compSize;
  }
  assert.deepEqual(Object.keys(files).sort(), ['index.html', 'index.js', 'package.json']);
  assert.deepEqual(files['index.js'], fs.readFileSync(path.join(ROOT, 'server', 'scf-sign', 'index.js')));
  assert.deepEqual(files['index.html'], fs.readFileSync(path.join(ROOT, 'index.html')));
});

test('scripts/deploy-scf.js：dry-run 不调用腾讯云 API', async () => {
  const logs = [];
  await assert.rejects(
    () => deployScf.deploy({}, { dryRun: true, log: (m) => logs.push(m) }),
    /缺少必填配置/
  );

  const env = {
    TENCENTCLOUD_SECRET_ID: 'deploy-id',
    TENCENTCLOUD_SECRET_KEY: 'deploy-key',
    COS_SECRET_ID: 'cos-id',
    COS_SECRET_KEY: 'cos-key',
    COS_BUCKET: 'b-1250000000',
    COS_REGION: 'ap-guangzhou',
  };
  const result = await deployScf.deploy(env, { dryRun: true, log: (m) => logs.push(m) });
  assert.equal(result.dryRun, true);
  assert.ok(result.zipSize > 0);
  assert.ok(logs.join('\n').includes('[dry-run]'));
  assert.ok(!logs.join('\n').includes('cos-key'), '日志中不应泄露密钥');
});

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(baseUrl, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(baseUrl + '/');
      if (r.ok) return;
    } catch (e) {
      // 还没启动，继续等
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('mock server 启动超时');
}

test('mock-server 端到端：签名 → PUT → 文件落盘', async () => {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const childEnv = Object.assign({}, process.env, { PORT: String(port) });
  for (const k of ENV_KEYS) delete childEnv[k];

  const child = spawn(process.execPath, [path.join(ROOT, 'dev', 'mock-server.js')], {
    cwd: ROOT,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d.toString(); });
  child.stderr.on('data', (d) => { output += d.toString(); });

  const uploadedPath = { value: '' };
  let folderCleanup = '';
  try {
    await waitForServer(baseUrl, 8000);

    const page = await fetch(baseUrl + '/');
    const html = await page.text();
    assert.ok(html.includes('window.CONFIG.SIGN_API_URL = "/sign"'));

    const payloadBytes = Buffer.from('hello scan-upload e2e');
    const signRes = await fetch(baseUrl + '/sign', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'e2e-test.png', contentType: 'image/png', size: payloadBytes.length }),
    });
    assert.equal(signRes.status, 200);
    const signed = await signRes.json();
    assert.match(signed.key, /^uploads\/\d{8}\/\d{6}-[0-9a-f]{12}\.png$/);
    assert.ok(signed.url.startsWith(`${baseUrl}/uploads/`));

    // 没有签名参数的 PUT 应被拒绝
    const unsigned = await fetch(`${baseUrl}/uploads/should-fail.txt`, { method: 'PUT', body: 'x' });
    assert.equal(unsigned.status, 403);

    const putRes = await fetch(signed.url, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: payloadBytes,
    });
    assert.equal(putRes.status, 200, `PUT 失败: ${output}`);

    const diskPath = path.join(ROOT, 'dev', 'uploads', ...signed.key.split('/'));
    uploadedPath.value = diskPath;
    assert.ok(fs.existsSync(diskPath), '上传文件未落盘');
    assert.deepEqual(fs.readFileSync(diskPath), payloadBytes);

    // 带中文分类目录（柜体号-日期-地点/二级/三级）的签名与上传
    const folder = 'E2E-20270102-ZD/2-UNIT1/2.1-UNIT1低压箱二次线';
    const folderSignRes = await fetch(baseUrl + '/sign', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: '柜体.jpg', contentType: 'image/jpeg', size: payloadBytes.length, folder }),
    });
    assert.equal(folderSignRes.status, 200);
    const folderSigned = await folderSignRes.json();
    assert.match(
      folderSigned.key,
      /^uploads\/E2E-20270102-ZD\/2-UNIT1\/2\.1-UNIT1低压箱二次线\/\d{6}-[0-9a-f]{12}\.jpg$/
    );
    const folderPutRes = await fetch(folderSigned.url, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg' },
      body: payloadBytes,
    });
    assert.equal(folderPutRes.status, 200, `分类目录 PUT 失败: ${output}`);
    const folderDiskPath = path.join(ROOT, 'dev', 'uploads', ...folderSigned.key.split('/'));
    assert.ok(fs.existsSync(folderDiskPath), '分类目录文件未落盘');
    assert.deepEqual(fs.readFileSync(folderDiskPath), payloadBytes);
    folderCleanup = path.join(ROOT, 'dev', 'uploads', 'E2E-20270102-ZD');
  } finally {
    if (folderCleanup) fs.rmSync(folderCleanup, { recursive: true, force: true });
    if (uploadedPath.value && fs.existsSync(uploadedPath.value)) {
      fs.rmSync(uploadedPath.value, { force: true });
      // 尝试清理空的日期目录
      try { fs.rmdirSync(path.dirname(uploadedPath.value)); } catch (e) { /* 非空或不存在，忽略 */ }
    }
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      child.once('exit', resolve);
      setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} resolve(); }, 2000);
    });
  }
});
