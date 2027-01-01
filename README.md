# 扫码上传（拍照 / 相册 / 文件 → 腾讯云 COS）

手机扫二维码打开一个网页，直接**拍照**或从**相册 / 文件**中选择，文件由浏览器直传到腾讯云 COS 保存。
网页是纯静态单文件（`index.html`，推荐托管在腾讯云 **CloudBase 静态网站托管**：免费、国内可直连；
GitHub Pages 可作备用），腾讯云 SCF 云函数负责签发上传地址（SecretKey 永远不出现在前端）。

> 注意：不要把 SCF 函数 URL 直接当网页地址用。腾讯云对默认域名有合规限制，从中国大陆访问
> `*.tencentscf.com` 返回的 html 会被强制加上 `Content-Disposition: attachment`，浏览器只会下载、
> 不会渲染页面（绑定了已备案自定义域名才不受此限制）。

```
手机扫码 → 静态网页（CloudBase 静态托管 / GitHub Pages 上的 index.html）
              │  ① POST /  （函数 URL，要一个上传地址）
              ▼
      腾讯云 SCF 云函数 (server/scf-sign/index.js)   ← 只有它持有 COS SecretKey
              │  ② 返回 10 分钟有效的 COS 预签名 PUT URL
              ▼
浏览器 ──③ PUT 文件──▶ 腾讯云 COS  （对象路径：uploads/YYYYMMDD/HHmmss-随机串.ext）
```

云函数也支持 `GET /` 返回 `index.html`（配置从环境变量注入），但仅在该函数绑定已备案自定义域名时
才能被浏览器正常渲染；用默认域名时请使用 EdgeOne Pages / GitHub Pages 托管页面。

## 目录结构

```
scan-upload/
├── index.html                 # 手机端上传页（单文件、零依赖）
├── server/scf-sign/
│   ├── index.js               # 腾讯云 SCF 云函数（零依赖，整段粘贴即可部署）
│   └── package.json
├── scripts/
│   ├── build-pages.js         # 构建 Pages 产物，注入仓库变量里的配置
│   └── deploy-scf.js          # 打包并创建/更新 SCF 云函数（GitHub Actions 调用）
├── .github/workflows/         # 自动部署：test.yml / deploy-pages.yml / deploy-scf.yml
├── dev/mock-server.js         # 本地联调服务（不用云账号，模拟签名 + COS）
├── test/sign.test.js          # 测试：与官方 SDK 比对签名 + 端到端上传 + 部署脚本
├── package.json               # 仅本地开发/测试/部署脚本用
└── README.md
```

## 一、本地预览（可选，不需要云账号）

需要 Node.js 18+：

```bash
cd scan-upload
npm install        # 仅测试需要；只跑 mock 可以不装
npm run dev        # 启动本地联调服务，默认端口 8787
```

- 电脑访问 `http://localhost:8787`，或手机（同一 Wi-Fi）访问终端里打印的局域网地址，
  即可体验"选择文件 → 上传"，文件会保存到 `dev/uploads/uploads/YYYYMMDD/` 下。
- 本地 mock 不校验收到的签名是否正确（真实 COS 才会校验），签名的正确性由 `npm test` 保证。

运行测试：

```bash
npm test
```

## 二、部署到公网（手动，首次配置）

> 下面是一次性配置。想做到 **push 即上线**，看第三节「自动部署（GitHub Actions）」：
> 之后网页构建发布、云函数代码和环境变量更新都自动完成，只需保留 COS CORS 和「函数 URL」这两项一次性控制台配置。

### 1. 创建 COS 存储桶

1. 进入 [腾讯云 COS 控制台](https://console.cloud.tencent.com/cos) → 创建存储桶。
2. 权限选 **私有读写**（默认即可，不需要公开访问）。
3. 记录：
   - **Bucket 名称（含 APPID）**，形如 `mybucket-1250000000`
   - **所属地域**，形如 `ap-guangzhou`

#### 配置 CORS（必须，否则浏览器无法直传）

COS 控制台 → 进入存储桶 → **安全管理 → 跨域访问 CORS 设置** → 添加规则：

| 配置项 | 值 |
| --- | --- |
| 来源 Origin | 填页面实际访问的域名 Origin：EdgeOne Pages 默认域名（如 `https://<项目名>.edgeone.app`）、GitHub Pages（`https://<你的GitHub用户名>.github.io`）、可选 `http://localhost:8787` 本地联调 |
| 操作 Methods | `PUT`, `POST`, `GET`, `HEAD` |
| Allow-Headers | `*`（或填 `content-type`） |
| Expose-Headers | `ETag`, `x-cos-request-id` |
| 超时 Max-Age | `600` |

> 注意：GitHub Pages 的 Origin 是 `https://<用户名>.github.io`，**不带仓库名路径**。

#### 建议：创建最小权限子账号密钥

不要用主账号密钥。在 [访问管理 CAM](https://console.cloud.tencent.com/cam) 新建子用户并只授予该桶的上传权限，例如：

```json
{
  "version": "2.0",
  "statement": [
    {
      "effect": "allow",
      "action": ["name/cos:PutObject"],
      "resource": ["qcs::cos:ap-guangzhou:uid/1250000000:mybucket-1250000000/uploads/*"]
    }
  ]
}
```

把 `ap-guangzhou`、`1250000000`、`mybucket-1250000000` 换成你自己的地域 / APPID / 桶名。

### 2. 创建签名云函数（SCF）

1. 打开 [云函数 SCF 控制台](https://console.cloud.tencent.com/scf) → **函数服务 → 新建**。
2. 选择 **从头开始**：
   - 运行环境：**Node.js 18**（或更高版本）
   - 提交方法：**在线编辑**
   - 执行方法：`index.main`
   - 把 [server/scf-sign/index.js](server/scf-sign/index.js) 的全部内容粘贴到在线编辑器的 `index.js` 中并保存。
3. 在「函数配置」里设置环境变量（超时时间默认即可）：

| 变量名 | 必填 | 说明 |
| --- | --- | --- |
| `COS_SECRET_ID` | 是 | 子账号 SecretId（或主账号，不推荐） |
| `COS_SECRET_KEY` | 是 | 子账号 SecretKey |
| `COS_BUCKET` | 是 | 含 APPID，如 `mybucket-1250000000` |
| `COS_REGION` | 是 | 如 `ap-guangzhou` |
| `COS_PREFIX` | 否 | 对象前缀，默认 `uploads/` |
| `ALLOWED_ORIGIN` | 否 | 允许的网页来源，默认 `*`。建议填 `https://<你的GitHub用户名>.github.io`，多个用英文逗号分隔 |
| `UPLOAD_PASSCODE` | 否 | 上传口令；设置后只有填写正确口令的人才能上传 |
| `URL_EXPIRES` | 否 | 预签名地址有效期（秒），默认 `600`，范围 60~86400 |
| `MAX_FILE_SIZE_MB` | 否 | 声明大小上限（MB），默认 `200` |

4. 在「函数 URL」（或「触发器 → 函数 URL」）开启**公网访问**，拿到形如
   `https://xxxxxx.ap-guangzhou.tencentscf.com` 的地址。
   （如果没有「函数 URL」入口，创建一个 API 网关 HTTP 触发器也可以，本函数兼容其事件格式。）
   （提示：默认域名打开 html 会被强制下载，网页请用下面的 EdgeOne Pages 或 GitHub Pages 托管。）

**自测函数**：

```bash
# 把下面的地址换成你的函数 URL
curl -X POST 'https://xxxxxx.ap-guangzhou.tencentscf.com' \
  -H 'Content-Type: application/json' \
  -d '{"filename":"test.jpg","contentType":"image/jpeg","size":123}'
```

应返回类似：

```json
{
  "key": "uploads/20261229/003005-a1b2c3d4e5f6.jpg",
  "url": "https://mybucket-1250000000.cos.ap-guangzhou.myqcloud.com/uploads/20261229/003005-a1b2c3d4e5f6.jpg?q-sign-algorithm=sha1&...",
  "expiresAt": 1766968205,
  "headers": { "Content-Type": "image/jpeg" }
}
```

再验证上传：

```bash
curl -X PUT -H 'Content-Type: image/jpeg' --data-binary @test.jpg '<上面返回的 url>'
```

成功后到 COS 控制台 → 存储桶 → 文件列表 → `uploads/` 下即可看到文件。

### 3. 部署网页

#### 3A. 推荐：腾讯云 CloudBase 静态网站托管（免费、国内可直连、免备案）

1. 打开 [CloudBase 控制台](https://console.cloud.tencent.com/tcb) → 新建环境（计费方式选按量计费，个人用量基本免费）。
2. 本地构建页面：`SIGN_API_URL=https://xxxxxx.ap-guangzhou.tencentscf.com npm run build:pages`，产物在 `dist/index.html`。
3. 进入环境 → **静态网站托管 → 文件管理** → 上传 `dist/index.html` 到根目录。
4. 在 **基础配置** 里找到默认域名 `https://xxxx-xxxx.tcloudbaseapp.com`。国内打开时腾讯可能先显示一个
   访问提示中间页，点「继续访问」即可。
5. 两个跨域要配：
   - **COS CORS 来源** 加上 `https://xxxx-xxxx.tcloudbaseapp.com`（否则 PUT 上传被拦截）；
   - 仓库 Variable `ALLOWED_ORIGIN` 加上同一个 Origin（否则签名 POST 被拦截），改完手动 Run 一次 **Deploy SCF**。
6. 更新页面：重新 `npm run build:pages` 后到「文件管理」覆盖上传 `index.html`。

> 注意：EdgeOne Makers 的默认域名是带时间签名的预览链接（约 3 小时过期，大陆访问返回 401），
> 不绑定自定义域名不能长期公开访问。

#### 3B. 备选：腾讯云 EdgeOne Pages（需绑定自定义域名长期使用）

1. 打开 [EdgeOne Pages 控制台](https://console.cloud.tencent.com/edgeone/pages) → **创建项目** → **导入 Git 仓库** →
   授权并选择本仓库（`lyjlxw9492/scan-upload`）。
2. 构建设置：
   - 构建命令：`npm run build:pages`
   - 输出目录：`dist`
   - 环境变量：`SIGN_API_URL` = 你的 SCF 函数 URL（即前面网页构造函数 URL），可选 `PASSCODE`、`MAX_FILE_SIZE_MB`
3. 加速区域选「全球（不含中国大陆）」即可用默认域名 `https://<项目名>.edgeone.app` 直接访问（国内可直连、免备案）；
   以后若想让流量走中国大陆节点再考虑备案 + 自定义域名。
4. 把该默认域名的 Origin（`https://<项目名>.edgeone.app`）加进 COS 的 CORS 来源（见下一步），否则上传会被浏览器拦截。
5. 之后 push 到 `main`，EdgeOne Pages 会自动重新构建发布。

#### 3C. 备用：GitHub Pages

1. 修改 [index.html](index.html) 顶部的配置（在文件靠下的 `<script>window.CONFIG = {...}</script>` 处）：

   ```js
   window.CONFIG = {
     SIGN_API_URL: 'https://xxxxxx.ap-guangzhou.tencentscf.com', // 你的 SCF 函数 URL
     PASSCODE: '',        // 如果云函数设置了 UPLOAD_PASSCODE，这里填同样的口令
     MAX_FILE_SIZE_MB: 50,
   };
   ```

2. 在 GitHub 新建一个 **public** 仓库，把 `index.html` 推到仓库根目录（其他文件可推可不推）。
3. 仓库 **Settings → Pages** → Build and deployment：Source 选 `Deploy from a branch`，
   Branch 选 `main`、目录选 `/ (root)` → Save。
4. 等待 1~2 分钟，页面地址为 `https://<用户名>.github.io/<仓库名>/`。

> 如果设置了 `ALLOWED_ORIGIN` 或 COS CORS，记得来源写的是 `https://<用户名>.github.io`。

### 4. 生成二维码

用任意二维码工具（如草料二维码、系统自带生成器）把 Pages 地址生成二维码并打印/展示。
手机扫码 → 打开页面 → 点「拍照」「从相册选择」「选择文件」→ 自动上传。

## 三、自动部署（GitHub Actions，推荐）

> **零基础第一次部署**：请直接看 [docs/beginner-guide.md](docs/beginner-guide.md)，里面有每一步的点击路径和信息清单。

仓库已内置 3 个 workflow：

| Workflow | 触发条件 | 做什么 |
| --- | --- | --- |
| [Test](.github/workflows/test.yml) | 任意 push / PR | `npm ci && npm test` |
| [Deploy Pages](.github/workflows/deploy-pages.yml) | push 到 `main` 且改动了 `index.html` / `scripts/build-pages.js`，或手动触发 | 用 [scripts/build-pages.js](scripts/build-pages.js) 把 `index.html` 构建到 `dist/`（注入仓库变量里的配置），发布到 GitHub Pages |
| [Deploy SCF](.github/workflows/deploy-scf.yml) | push 到 `main` 且改动了 `server/scf-sign/**` / `scripts/deploy-scf.js`，或手动触发 | 用 [scripts/deploy-scf.js](scripts/deploy-scf.js) 打包 `server/scf-sign/` 成 zip，调腾讯云 SCF API 创建或更新云函数代码和环境变量 |

也就是说，配好一次之后：改 `index.html` push → 网页自动更新；改 `server/scf-sign/index.js` push →
云函数自动更新；不需要再手动粘贴代码或修改 `index.html` 里的配置（仓库里保持留空即可）。

### 首次配置

#### 1. 配置 GitHub 仓库的 Secrets 和 Variables

仓库 → **Settings → Secrets and variables → Actions**。

**Secrets**（加密保存，日志不显示）：

| 名称 | 说明 |
| --- | --- |
| `TENCENTCLOUD_SECRET_ID` | **部署用** CAM 子账号 SecretId，需要 SCF 管理权限（查/创建/更新函数） |
| `TENCENTCLOUD_SECRET_KEY` | 对应 SecretKey |
| `COS_SECRET_ID` | 写入云函数环境变量，用于给上传签名（建议只授权该桶 `PutObject` 的子账号） |
| `COS_SECRET_KEY` | 对应 SecretKey |

> 部署密钥和上传签名密钥建议分开：部署密钥只用来跑 workflow；`COS_*` 会写进云函数环境变量。

**Variables**（明文，会注入到网页或云函数）：

| 名称 | 必填 | 说明 |
| --- | --- | --- |
| `SIGN_API_URL` | 是 | SCF 函数 URL，构建网页时注入 `index.html` |
| `COS_BUCKET` | 是 | 含 APPID，如 `mybucket-1250000000` |
| `COS_REGION` | 是 | 如 `ap-guangzhou` |
| `ALLOWED_ORIGIN` | 建议 | `https://<你的GitHub用户名>.github.io` |
| `COS_PREFIX` | 否 | 默认 `uploads/` |
| `UPLOAD_PASSCODE` | 否 | 上传口令（云函数侧校验） |
| `PASSCODE` | 否 | 与 `UPLOAD_PASSCODE` 相同，会注入到网页 |
| `MAX_FILE_SIZE_MB` | 否 | 单个文件上限（MB），同时用于网页和云函数 |
| `URL_EXPIRES` | 否 | 预签名地址有效期（秒），默认 `600` |
| `SCF_FUNCTION_NAME` | 否 | 默认 `scan-upload-sign` |
| `SCF_NAMESPACE` | 否 | 默认 `default` |
| `SCF_REGION` | 否 | 云函数地域，默认 `ap-guangzhou` |
| `SCF_RUNTIME` | 否 | 仅首次创建函数时生效，默认 `Nodejs18.15` |
| `SCF_ROLE` | 否 | 云函数运行角色，默认 `SCF_QcsRole` |

#### 2. 把 Pages 来源切换为 GitHub Actions

仓库 **Settings → Pages → Build and deployment → Source** 选 **GitHub Actions**
（如果之前选的是 `Deploy from a branch`，切换后由 Deploy Pages workflow 接管发布）。

#### 3. 首次触发

0. **首次使用云函数 SCF**：用主账号打开 <https://console.cloud.tencent.com/scf>，按提示「同意授权」创建默认服务角色 `SCF_QcsRole`（只需一次）。否则 API 创建函数会报 `ResourceNotFound.Role`。
1. 推送一次代码（或到 **Actions** 页面手动运行 **Deploy SCF**）：
   - 函数不存在时会自动调用 `CreateFunction` 创建；
   - 已存在（例如之前按第二节手动建过）则更新代码 + 环境变量。
2. **函数 URL 仍需在 SCF 控制台手动开启一次**（腾讯云 API 未开放该配置）：控制台 → 该函数 → 函数 URL → 开启公网访问，复制地址。
3. 把该地址填入仓库 Variable `SIGN_API_URL`，再到 **Actions** 页面手动运行一次 **Deploy Pages**。
4. COS 的 CORS 规则仍按第二节第 1 步在控制台配置一次。

完成后，后续每次 push 到 `main` 都会自动跑测试、自动部署网页 / 云函数（只看改动的路径）。

### 本地手动执行（可选）

```bash
# 预览构建结果（生成 dist/index.html）
SIGN_API_URL=https://xxxxxx.ap-guangzhou.tencentscf.com node scripts/build-pages.js

# 只校验配置和打包，不调用腾讯云 API
node scripts/deploy-scf.js --dry-run

# 用同样的环境变量本地部署云函数
node scripts/deploy-scf.js
```

### 注意事项

- Workflow 只在 push 到 `main` 或手动触发时运行，PR 不会拿到 Secrets。
- 部署用的 CAM 子账号建议只授予 SCF 相关权限（如 `scf:GetFunction`、`scf:CreateFunction`、
  `scf:UpdateFunctionCode`、`scf:UpdateFunctionConfiguration`、`scf:ListFunctions`）。
- `PASSCODE` / `UPLOAD_PASSCODE` 会出现在网页 JS 源码里，只是"防路人"级别，不是强认证。
- 云函数的 Runtime 不支持修改（腾讯云限制）；要换运行环境需要新建函数。

## 四、使用说明

- **拍照**：直接调起手机后置摄像头（依赖 `<input type="file" accept="image/*" capture="environment">`，在 HTTP**S** 页面下所有现代手机浏览器均可用）。
- **从相册选择**：支持一次多选；**选择文件**：任意类型，多选。
- 每个文件显示缩略图/进度条/状态，失败可点「重试」，最多同时上传 2 个。
- 文件**不会保留原始文件名**：服务端按 `uploads/YYYYMMDD/HHmmss-随机串.ext` 重命名（扩展名按白名单保留，
  防止路径注入和覆盖），同一秒内多次上传也不会冲突。
- 单个文件在前端限制 50MB（`MAX_FILE_SIZE_MB`，可改）；COS 预签名 PUT 对实际大小无强约束，
  云函数的 `MAX_FILE_SIZE_MB` 只校验前端声明的 `size`。

## 五、常见问题

| 现象 | 排查 |
| --- | --- |
| 页面提示"无法连接签名服务" | `SIGN_API_URL` 配置错误，或函数 URL 未开启公网访问 / 函数未部署成功 |
| 上传失败（HTTP 403） | COS 的 CORS 未配置或 Origin 不匹配；预签名地址默认 10 分钟过期，点「重试」会重新获取 |
| 浏览器报 CORS 错误 | 检查 COS CORS 的 Allow-Headers 是否包含 `content-type`，Methods 是否包含 `PUT` |
| 提示"上传口令错误" | `index.html` 的 `PASSCODE` 与云函数环境变量 `UPLOAD_PASSCODE` 不一致 |
| 提示缺少环境变量 | 回到 SCF 控制台补齐 `COS_SECRET_ID` 等环境变量并保存 |
| 文件传上去了去哪找 | COS 控制台 → 存储桶 → 文件列表 → `uploads/日期/` |
| 国内 GitHub Pages 偶尔打不开 | 用腾讯云 EdgeOne Pages 托管网页（见 3A），默认域名国内可直连 |
| 函数 URL 打开是下载了 html 文件 | 正常现象：默认域名强制 `Content-Disposition: attachment`，请用 EdgeOne Pages / GitHub Pages 打开网页 |
| 用 EdgeOne Pages 打开页面后上传报 CORS / 403 | COS 的 CORS 来源里缺少 EdgeOne 默认域名的 Origin（`https://<项目名>.edgeone.app`），到 COS 控制台把它加上 |

## 安全说明

- `COS_SECRET_KEY` 只存放在 SCF 云函数的环境变量里，**绝对不要**写进 `index.html` 或提交到 GitHub。
- 签名云函数是公开接口：建议（1）用只有 `PutObject` 权限的子账号；（2）设置 `ALLOWED_ORIGIN`；
  （3）需要时设置 `UPLOAD_PASSCODE` 口令；桶保持私有读写。
- 预签名 URL 只对单个随机生成的对象 key 有效，有效期短，无法用来读取或覆盖其他文件。
