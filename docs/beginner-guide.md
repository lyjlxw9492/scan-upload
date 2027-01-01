# 零基础自动部署指南（照着点就行）

这份指南面向第一次用腾讯云 / GitHub 的同学。全程只需要在浏览器里点点点，
预计 **20~30 分钟** 一次性配置完成；之后每次改代码 push 到 GitHub 就会自动上线。

> 原理一句话：网页托管在腾讯云 EdgeOne Pages（免费、国内可直连；也可以放 GitHub Pages 备用），
> 文件存腾讯云 COS，中间的「上传签名」由腾讯云 SCF 云函数完成；
> GitHub Actions 会在你 push 代码时自动把网页和云函数更新到最新。
> 注意：SCF 函数 URL 默认域名打开 html 会被强制下载（腾讯云合规限制），不能直接当网页地址。

## 0. 先看：你需要准备的「信息清单」

一共只有 **6 项**，其中 2 项是保密密钥（只填到 GitHub 的 Secrets 页面，**不要发给任何人**）。

| # | 信息 | 从哪来 | 填到 GitHub 的哪里 | 示例 | 保密 |
| --- | --- | --- | --- | --- | --- |
| 1 | 存储桶名称（含 APPID） | 第 1 步 | Variable `COS_BUCKET` | `scan-upload-1250000000` | 否 |
| 2 | 存储桶地域 | 第 1 步 | Variable `COS_REGION` | `ap-guangzhou` | 否 |
| 3 | 子账号 SecretId | 第 2 步 | Secret `TENCENTCLOUD_SECRET_ID` 和 `COS_SECRET_ID` | `AKID` 开头的一串字符 | **是** |
| 4 | 子账号 SecretKey | 第 2 步 | Secret `TENCENTCLOUD_SECRET_KEY` 和 `COS_SECRET_KEY` | `xxxxxxxx` | **是** |
| 5 | 你的 GitHub 用户名 | 第 3 步 | Variable `ALLOWED_ORIGIN`（拼在地址里） | `zhangsan` | 否 |
| 6 | 函数 URL | 第 6 步 | Variable `SIGN_API_URL` | `https://xxxx.ap-guangzhou.tencentscf.com` | 否 |

其中第 3、4 项里 `TENCENTCLOUD_*` 和 `COS_*` 小白阶段可以**填同一个**子账号密钥（进阶可拆成两个）。

## 准备工作

- 一个已完成**实名认证**的腾讯云账号：<https://cloud.tencent.com>
- 一个 GitHub 账号：<https://github.com>
- 电脑上安装 [GitHub Desktop](https://desktop.github.com)（推荐，用来上传代码，不用敲命令）
- 可选：Node.js 20（只在本地预览页面时需要，不装也能完成线上部署）
- 费用：COS 按量计费（个人上传照片一个月通常几分钱级别），SCF 有免费额度，以腾讯云官网为准

---

## 第 1 步：创建 COS 存储桶 + 配置 CORS

1. 打开 COS 控制台 <https://console.cloud.tencent.com/cos>，左侧点 **存储桶列表 → 创建存储桶**。
2. 按下表填写，然后点「创建」：

   | 配置项 | 填什么 |
   | --- | --- |
   | 所属地域 | 选离你近的，例如 **广州（ap-guangzhou）**，记住这个地域 |
   | 名称 | 例如 `scan-upload`（系统会自动加 `-你的APPID` 后缀） |
   | 访问权限 | **私有读写** |
   | 其余 | 保持默认 |

3. 创建后在存储桶列表里，复制**名称**一列完整的内容（形如 `scan-upload-1250000000`）→ 这就是信息 **#1 `COS_BUCKET`**。
4. 点进这个存储桶，在「概览」里可以看到地域的英文代码（`ap-guangzhou` 这种）→ 这就是信息 **#2 `COS_REGION`**。
5. **配置 CORS**（否则手机上传会被浏览器拦截）：
   存储桶详情 → 左侧 **安全管理 → 跨域访问 CORS 设置 → 添加规则**：

   | 配置项 | 填什么 |
   | --- | --- |
   | 来源 Origin | 需要加两条：`https://<你的GitHub用户名>.github.io`（例 `https://zhangsan.github.io`，**不带仓库名**）；以及后面第 6 步拿到的函数 URL 的 Origin（如 `https://xxxxxx.ap-guangzhou.tencentscf.com`）。**用函数 URL 打开网页时，函数 URL 这条是必须的** |
   | 操作 Methods | 勾选 `PUT`、`POST`、`GET`、`HEAD` |
   | Allow-Headers | `*` |
   | Expose-Headers | `ETag` |
   | 超时 Max-Age | `600` |

   点「保存」。

---

## 第 2 步：创建子账号和密钥（CAM）

不要用主账号密钥，新建一个只够用的子账号。

### 2.1 新建一条「只允许上传到你这个桶」的自定义策略

1. 打开访问管理 <https://console.cloud.tencent.com/cam> → 左侧 **策略 → 新建自定义策略 → 按策略语法创建 → 空白模板**。
2. 策略名称填 `scan-upload-cos-put`，策略内容粘贴下面 JSON，并把三处替换成你自己的信息：

   ```json
   {
     "version": "2.0",
     "statement": [
       {
         "effect": "allow",
         "action": ["name/cos:PutObject"],
         "resource": ["qcs::cos:ap-guangzhou:uid/1250000000:scan-upload-1250000000/uploads/*"]
       }
     ]
   }
   ```

   - `ap-guangzhou` → 你的地域（`COS_REGION`）
   - `1250000000` → 你的 APPID（就是存储桶名最后 `-` 后面的那串数字）
   - `scan-upload-1250000000` → 你的完整存储桶名（`COS_BUCKET`）

3. 点「完成」。

### 2.2 新建子用户并授权

1. 访问管理 → 左侧 **用户 → 新建用户 → 自定义创建**。
2. 访问方式勾选 **编程访问**（这样才会生成 API 密钥）；用户名填 `scan-upload-bot`。
3. 设置权限时勾选 / 搜索添加两个策略：
   - **`QcloudSCFFullAccess`**（云函数全读写权限，用于自动部署云函数）
   - **`scan-upload-cos-put`**（刚才 2.1 建的自定义策略）
4. 完成创建。
5. 在用户列表点进 `scan-upload-bot` → **API 密钥** 页签 → 复制 **SecretId** 和 **SecretKey**：
   - SecretId → 信息 **#3**
   - SecretKey → 信息 **#4**（点「显示」后才可见；请自己保存好）

> ⚠️ SecretKey 相当于密码：**不要**发到聊天里、不要截图、不要写进代码或 README。
> 如果不小心泄露：回到这个页面禁用/删除旧密钥，新建一个。

---

## 第 3 步：把项目上传到 GitHub

1. 打开 <https://github.com> → 右上角 **+ → New repository**：
   - Repository name：`scan-upload`
   - 可见性选 **Public**
   - 不要勾选 "Add a README file"（保持空仓库）
   - 点 **Create repository**
2. 打开你电脑上的项目文件夹 `/Users/lixiaowei/python/scan-upload`，确认里面有 `index.html`、`server`、`scripts`、`.github` 等，**不要**上传 `node_modules`、`dev/uploads`、`dist`（`.gitignore` 已经帮你忽略了）。
3. 上传代码，三种方式任选其一：

   **方式 A：GitHub Desktop（推荐）**
   - 打开 GitHub Desktop → 登录 GitHub → **File → Clone repository** → 选刚建的 `scan-upload` → 选本地位置 → Clone。
   - 打开克隆下来的空的 `scan-upload` 文件夹，把项目文件夹 `scan-upload` 里的**所有内容**（含隐藏的 `.github` 文件夹）复制进去。
     macOS 小技巧：在 Finder 里按 `Cmd + Shift + .` 可显示隐藏文件。
   - 回到 GitHub Desktop：左下角 Summary 随便写一句（如 `first deploy`）→ **Commit to main** → **Push origin**。

   **方式 B：命令行（电脑装了 git 时）**
   ```bash
   cd /Users/lixiaowei/python/scan-upload
   git init
   git add .
   git commit -m "first deploy"
   git branch -M main
   git remote add origin https://github.com/<你的用户名>/scan-upload.git
   git push -u origin main
   ```
   push 时按提示登录 GitHub。

   **方式 C：网页上传**：仓库页 → **Add file → Upload files** → 把项目文件拖进去 → Commit。
   （不太推荐：网页里看不到隐藏的 `.github` 文件夹，容易漏掉自动部署脚本；如果漏了，可在网页上手动新建 `.github/workflows/` 下三个文件，内容与本地一致。）

---

## 第 4 步：填写 GitHub Secrets 和 Variables

进入你的 GitHub 仓库 → **Settings → Secrets and variables → Actions**。

### 4.1 在 **Secrets** 页签点「New repository secret」，添加 4 条

| Name | Secret（值） |
| --- | --- |
| `TENCENTCLOUD_SECRET_ID` | 信息 #3 的 SecretId |
| `TENCENTCLOUD_SECRET_KEY` | 信息 #4 的 SecretKey |
| `COS_SECRET_ID` | 同一个 SecretId |
| `COS_SECRET_KEY` | 同一个 SecretKey |

### 4.2 切到 **Variables** 页签，点「New repository variable」，添加 3 条

| Name | Value |
| --- | --- |
| `COS_BUCKET` | 信息 #1，如 `scan-upload-1250000000` |
| `COS_REGION` | 信息 #2，如 `ap-guangzhou` |
| `ALLOWED_ORIGIN` | `https://<你的GitHub用户名>.github.io`，如 `https://zhangsan.github.io` |

可选（想防止陌生人乱传就加，不想加就跳过）：

| Name | Value |
| --- | --- |
| `UPLOAD_PASSCODE` | 自定一串口令，如 `mycode2026` |
| `PASSCODE` | 与上面**完全相同**的口令 |

> 名称必须**大小写、下划线完全一致**，值前后不要有空格。
> `SIGN_API_URL` 先不填，第 6 步拿到函数地址后再回来加。

---

## 第 5 步：把 GitHub Pages 来源改成 GitHub Actions

仓库 → **Settings → Pages** → Build and deployment → **Source** 下拉选 **GitHub Actions**。
（不用选模板，直接下一步。）

---

## 第 6 步：第一次运行 Deploy SCF，拿到函数 URL

0. **先做一次服务授权**（腾讯云首次使用云函数需要）：用主账号打开 <https://console.cloud.tencent.com/scf>，
   如果弹出「服务授权 / 创建 SCF_QcsRole 角色」提示，点 **前往访问管理 → 同意授权**。
   （没弹窗的话说明已经授权过，直接下一步；如果之后部署报 `ResourceNotFound.Role`，也是这一步没做。）
1. 仓库顶部点 **Actions** → 左侧点 **Deploy SCF** → 右上角 **Run workflow** → 分支保持 `main` → 点绿色 **Run workflow**。
2. 等几十秒刷新页面，看到绿色 ✓ 即成功。
   （红色 ✗ 时点进去看日志最后几行的中文报错，对照文末「常见问题」。）
3. 打开 SCF 控制台 <https://console.cloud.tencent.com/scf> → 左侧 **函数服务** →
   左上角地域切到你的 `COS_REGION` 所在地域 → 找到 **`scan-upload-sign`** 函数点进去 →
   在函数详情页找到 **「函数 URL」** → 点 **开启公网访问** → 复制生成的地址
   `https://xxxxxx.ap-guangzhou.tencentscf.com` → 这就是信息 **#6**。
   注意：这个地址是**签名接口**，不是网页地址（浏览器直接打开 html 会被强制下载，属于腾讯云默认域名的合规限制）。
4. 回到 GitHub 仓库 → **Settings → Secrets and variables → Actions → Variables** →
   **New repository variable** → Name `SIGN_API_URL`，Value 粘贴刚才复制的函数 URL。

---

## 第 7 步：部署网页并验收

**推荐用 EdgeOne Pages（免费，国内可直连，免备案）：**

1. 打开 <https://console.cloud.tencent.com/edgeone/pages> → **创建项目** → **导入 Git 仓库** →
   授权 GitHub 并选择本仓库，分支选 `main`。
2. 构建设置：构建命令 `npm run build:pages`，输出目录 `dist`；
   环境变量里加 `SIGN_API_URL` = 信息 #6 的函数 URL（可选 `PASSCODE`、`MAX_FILE_SIZE_MB`）。
   加速区域选「全球（不含中国大陆）」即可直接用默认域名。
3. 部署完成后拿到默认域名 `https://<项目名>.edgeone.app`，用浏览器打开应看到「拍照 / 上传」页面，
   且**没有**黄色警告条（有的话检查 `SIGN_API_URL` 是否填对并重新部署）。
4. 回到第 1 步的 COS CORS 规则，把来源 `https://<项目名>.edgeone.app` 加进去。
5. 用手机打开这个默认域名（或生成二维码后扫码）：
   - 点「拍照」拍一张，或「从相册选择」选一张
   - 页面上显示「已上传」和绿色进度条
6. 回到 COS 控制台 → 你的存储桶 → 文件列表 → `uploads/日期/`，能看到刚才的文件 → 🎉 完成！
7. 二维码：把第 3 步的默认域名粘到任意二维码生成工具（如草料二维码）生成图片，打印或保存即可。

**备用：GitHub Pages**（国内偶尔打不开）：仓库 **Actions → 左侧 Deploy Pages → Run workflow** → 等变绿后
用 `https://<你的GitHub用户名>.github.io/<仓库名>/` 访问；用它访问时 COS CORS 里保留 `https://<用户名>.github.io` 来源即可。

---

## 以后怎么更新

| 想改什么 | 怎么做 |
| --- | --- |
| 改网页（`index.html`）或云函数（`server/scf-sign/index.js`） | 改完 push 到 `main`，GitHub Actions 自动测试并部署 |
| 改配置（口令、大小限制等） | 仓库 Settings → Variables 里改 → Actions 里手动 Run 对应的 workflow |
| 看部署有没有成功 | 仓库顶部 Actions，绿色 ✓ 为成功，红色 ✗ 点进去看日志 |

---

## 常见问题（新手版）

| 现象 | 原因 / 解决 |
| --- | --- |
| Actions 日志：`缺少必填配置` | Secrets 名称拼错或没填。注意是 `TENCENTCLOUD_SECRET_ID`（TENCENT 后没有下划线），大小写要一致 |
| Actions 日志：`AuthFailure` 或 `UnauthorizedOperation` | SecretId/SecretKey 复制错了，或子账号没挂 `QcloudSCFFullAccess` 策略 |
| Actions 里找不到 Deploy SCF / Deploy Pages | `.github/workflows/` 三个文件没上传成功（隐藏文件夹容易漏），用 GitHub Desktop 重新确认后 push |
| 页面有黄色警告「尚未配置签名服务」 | Variables 里没填 `SIGN_API_URL`，或填完没重新 Run **Deploy Pages** |
| 提示「上传口令错误」 | `PASSCODE` 和 `UPLOAD_PASSCODE` 必须同时设置且完全一样；不用口令就两个都删掉，再 Run 两个 workflow |
| 上传显示失败 / 浏览器控制台有 CORS 报错 | COS 的 CORS 来源缺少当前网页的 Origin：用 EdgeOne Pages 打开页面时要加 `https://项目名.edgeone.app`；用 GitHub Pages 打开时要加 `https://用户名.github.io`（不带仓库名）。Methods 要有 `PUT`，Allow-Headers 填 `*` |
| 找不到 `scan-upload-sign` 函数 | SCF 控制台左上角地域要切到 `COS_REGION` 对应的地域；或 Deploy SCF 还没成功跑过 |
| 函数详情里找不到「函数 URL」 | 在函数详情页的「函数管理 / 触发器」区域找「函数 URL」，点开启公网访问 |
| 手机打不开 `github.io` | 国内网络偶尔不稳定，改用 EdgeOne Pages 的默认域名打开页面（二维码也换成它） |
| 函数 URL 打开下载了 html | 正常现象：默认域名强制 `Content-Disposition: attachment`，网页请用 EdgeOne Pages / GitHub Pages |

---

## 安全提醒（务必看）

- SecretKey 只填在 **GitHub Secrets** 和腾讯云控制台，**不要**发到聊天（包括发给 AI 助手）、不要截图分享、不要写进代码。
- 想更安全：再建一个只带 `scan-upload-cos-put` 策略的子账号，用它替换 GitHub Secrets 里的 `COS_SECRET_ID` / `COS_SECRET_KEY`，与部署用的 `TENCENTCLOUD_*` 分开。
- 想防止别人往你的桶里乱传：在 Variables 里同时设置 `UPLOAD_PASSCODE` 和 `PASSCODE`。
