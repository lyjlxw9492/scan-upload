'use strict';

/**
 * 自动部署 SCF 签名云函数（GitHub Actions 或本地手动运行）
 *
 * 用法：
 *   node scripts/deploy-scf.js            部署（函数不存在则创建，存在则更新代码 + 环境变量）
 *   node scripts/deploy-scf.js --dry-run  只校验配置、打包并打印计划，不调用腾讯云 API
 *
 * 需要的环境变量：
 *   TENCENTCLOUD_SECRET_ID / TENCENTCLOUD_SECRET_KEY  部署用 CAM 密钥（需要 SCF 管理权限）
 *   COS_SECRET_ID / COS_SECRET_KEY                    写入云函数环境变量，用于给上传签名
 *   COS_BUCKET / COS_REGION                           写入云函数环境变量
 *   可选：COS_PREFIX, ALLOWED_ORIGIN, UPLOAD_PASSCODE, URL_EXPIRES, MAX_FILE_SIZE_MB
 *         SCF_FUNCTION_NAME（默认 scan-upload-sign）, SCF_NAMESPACE（默认 default）,
 *         SCF_REGION（默认 ap-guangzhou）, SCF_RUNTIME（默认 Nodejs18.15）,
 *         SCF_ROLE（默认 SCF_QcsRole，首次使用 SCF 需在控制台同意授权创建该角色）
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'server', 'scf-sign');
// 代码包内容：云函数代码 + 上传网页模板（函数收到 GET 请求时返回该页面，配置在运行时注入）
const ZIP_ENTRIES = [
  { name: 'index.js', file: path.join(SRC_DIR, 'index.js') },
  { name: 'package.json', file: path.join(SRC_DIR, 'package.json') },
  { name: 'index.html', file: path.join(ROOT, 'index.html') },
];

const FUNCTION_ENV_KEYS = [
  'COS_SECRET_ID',
  'COS_SECRET_KEY',
  'COS_BUCKET',
  'COS_REGION',
  'COS_PREFIX',
  'ALLOWED_ORIGIN',
  'UPLOAD_PASSCODE',
  'PAGE_PASSCODE',
  'URL_EXPIRES',
  'MAX_FILE_SIZE_MB',
];

// ---------- 零依赖 ZIP 打包（deflate） ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** entries: [{ name: string, data: Buffer, date?: Date }] → ZIP Buffer */
function createZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const d = entry.date || new Date();
    const dosTime = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff;
    const dosDate = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // flags: UTF-8 file name
    local.writeUInt16LE(8, 8); // method: deflate
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central directory signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8); // flags
    central.writeUInt16LE(8, 10); // method: deflate
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra len
    central.writeUInt16LE(0, 32); // comment len
    central.writeUInt16LE(0, 34); // disk number
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42); // local header offset
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralSize = centralParts.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central directory
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

// ---------- 配置 ----------

function validateConfig(env) {
  const required = [
    'TENCENTCLOUD_SECRET_ID',
    'TENCENTCLOUD_SECRET_KEY',
    'COS_SECRET_ID',
    'COS_SECRET_KEY',
    'COS_BUCKET',
    'COS_REGION',
  ];
  return required.filter((k) => !env[k] || !String(env[k]).trim());
}

function buildEnvVariables(env) {
  const vars = [];
  for (const key of FUNCTION_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined && value !== null && String(value) !== '') {
      vars.push({ Key: key, Value: String(value) });
    }
  }
  return vars;
}

function buildPlan(env) {
  return {
    functionName: env.SCF_FUNCTION_NAME || 'scan-upload-sign',
    namespace: env.SCF_NAMESPACE || 'default',
    region: env.SCF_REGION || 'ap-guangzhou',
    runtime: env.SCF_RUNTIME || 'Nodejs18.15',
    role: env.SCF_ROLE || 'SCF_QcsRole',
    handler: 'index.main',
    timeout: 10,
    variables: buildEnvVariables(env),
  };
}

function packSource() {
  const entries = ZIP_ENTRIES.map((entry) => ({
    name: entry.name,
    data: fs.readFileSync(entry.file),
  }));
  return createZip(entries);
}

function isNotFoundError(err) {
  const code = String((err && err.code) || '');
  const message = String((err && err.message) || '');
  return (
    code === 'ResourceNotFound.Function' ||
    code === 'ResourceNotFound.FunctionName' ||
    /ResourceNotFound/i.test(code) ||
    /not.?found|不存在/i.test(message)
  );
}

function describeFailure(fnInfo) {
  if (!fnInfo) return '';
  const reasons = Array.isArray(fnInfo.StatusReasons) ? fnInfo.StatusReasons : [];
  return [
    fnInfo.StatusDesc,
    ...reasons.map((r) => `${r.ErrorCode || ''} ${r.ErrorMessage || ''}`.trim()),
    fnInfo.CodeError ? 'CodeError: ' + fnInfo.CodeError : '',
  ]
    .filter(Boolean)
    .join('; ');
}

async function deploy(env, options) {
  const opts = Object.assign({ dryRun: false, log: console.log }, options || {});
  const log = opts.log;

  const missing = validateConfig(env);
  if (missing.length) {
    throw new Error('缺少必填配置（环境变量 / GitHub Secrets）：' + missing.join(', '));
  }

  const plan = buildPlan(env);
  const zipBuffer = packSource();
  const zipBase64 = zipBuffer.toString('base64');

  if (opts.dryRun) {
    log(
      '[dry-run] 将部署 SCF 函数：\n' +
        JSON.stringify(
          Object.assign({}, plan, {
            zipBytes: zipBuffer.length,
            variables: plan.variables.map((v) => v.Key),
          }),
          null,
          2
        )
    );
    return { plan, zipSize: zipBuffer.length, created: false, dryRun: true };
  }

  const { scf } = require('tencentcloud-sdk-nodejs-scf');
  const Client = scf.v20180416.Client;
  const client = new Client({
    credential: {
      secretId: env.TENCENTCLOUD_SECRET_ID,
      secretKey: env.TENCENTCLOUD_SECRET_KEY,
    },
    region: plan.region,
    profile: { httpProfile: { endpoint: 'scf.tencentcloudapi.com', reqTimeout: 60 } },
  });

  let exists = true;
  let existing = null;
  try {
    existing = await client.GetFunction({ FunctionName: plan.functionName, Namespace: plan.namespace });
  } catch (err) {
    if (isNotFoundError(err)) exists = false;
    else throw err;
  }

  // 之前创建失败留下的异常函数：记录原因，删除后重新创建
  if (exists && existing && /Failed$/i.test(existing.Status || '')) {
    const detail = describeFailure(existing);
    log(`检测到函数处于异常状态 ${existing.Status}${detail ? '（' + detail + '）' : ''}，删除后重新创建…`);
    await client.DeleteFunction({ FunctionName: plan.functionName, Namespace: plan.namespace });
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      try {
        await client.GetFunction({ FunctionName: plan.functionName, Namespace: plan.namespace });
      } catch (err) {
        if (isNotFoundError(err)) break;
      }
    }
    exists = false;
  }

  if (!exists) {
    log(`云函数 ${plan.functionName} 不存在，创建中（runtime=${plan.runtime}）…`);
    await client.CreateFunction({
      FunctionName: plan.functionName,
      Namespace: plan.namespace,
      Runtime: plan.runtime,
      Role: plan.role,
      Handler: plan.handler,
      Description: '扫码上传：提供上传网页 + 为浏览器直传 COS 生成预签名 PUT URL',
      Timeout: plan.timeout,
      Code: { ZipFile: zipBase64 },
      Environment: { Variables: plan.variables },
    });
    log('创建完成。请到 SCF 控制台为该函数开启「函数 URL」（只需一次），并确认 ALLOWED_ORIGIN 已配置。');
  } else {
    log(`云函数 ${plan.functionName} 已存在，上传新代码…`);
    await client.UpdateFunctionCode({
      FunctionName: plan.functionName,
      Namespace: plan.namespace,
      Handler: plan.handler,
      ZipFile: zipBase64,
    });
    // 上传代码后函数会短暂处于 Updating 状态，此时调 UpdateFunctionConfiguration 会被拒绝，先等它结束
    for (let i = 0; i < 20; i++) {
      const info = await client.GetFunction({ FunctionName: plan.functionName, Namespace: plan.namespace });
      if (info.Status !== 'Updating') break;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    log('更新环境变量与配置…');
    await client.UpdateFunctionConfiguration({
      FunctionName: plan.functionName,
      Namespace: plan.namespace,
      Timeout: plan.timeout,
      Environment: { Variables: plan.variables },
    });
  }

  // 等待函数进入 Active / 失败状态（最多 60 秒）
  let status = '';
  let last = null;
  const deadline = Date.now() + 60000;
  for (;;) {
    last = await client.GetFunction({ FunctionName: plan.functionName, Namespace: plan.namespace });
    status = last.Status || '';
    if (!status || status === 'Active' || /Failed$/i.test(status) || Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }

  if ((status && status !== 'Active') || last.CodeError) {
    const detail = describeFailure(last);
    throw new Error(`云函数状态异常：${status || '未知'}${detail ? '（' + detail + '）' : ''}`);
  }

  log(
    `部署完成：${plan.functionName}（${plan.region} / ${plan.namespace}，${exists ? '已更新' : '已创建'}），状态：${status || '未知'}`
  );
  return { plan, zipSize: zipBuffer.length, created: !exists, status };
}

if (require.main === module) {
  deploy(process.env, { dryRun: process.argv.includes('--dry-run') }).catch((err) => {
    const code = err && err.code ? `[${err.code}] ` : '';
    console.error('部署失败：' + code + ((err && err.message) || err));
    if (err && err.requestId) console.error('RequestId:', err.requestId);
    process.exit(1);
  });
}

module.exports = {
  createZip,
  crc32,
  validateConfig,
  buildEnvVariables,
  buildPlan,
  packSource,
  deploy,
};
