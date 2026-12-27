# 考试精通（Exam Master）

> 从考试大纲到「完全掌握」的纯前端掌握式模拟考试系统。全内置、离线可用，数据保存在浏览器本地，靠 Issue 与用户反馈持续迭代。

- 在线使用：<https://singi2016cn.github.io/exam-master/>
- 问题与建议：<https://github.com/singi2016cn/exam-master/issues>
- 当前版本：**v1.0.0**（界面右下角显示）

## 特性

- **创建考试**：支持新建考试、切换考试，内置 2026 年初级会计两科（《经济法基础》《初级会计实务》）。
- **大纲与组卷**：内置 2026 考纲文字版与知识点地图；可按考点权重、掌握度自动抽题组卷，也支持手动组卷。
- **模拟考试**：全屏答题、倒计时、答题卡、标记题目、交卷自动判分并给出逐题解析。
- **错题与掌握度**：每个考点独立维护掌握度与错题账本；未掌握考点可生成「错题专项循环卷」，反复训练直到完全掌握（掌握度 5 级 + 连续答对 ≥ 2 次 + 0 道未解决错题）。
- **错误上报与场景还原**：考试中一键上报问题，自动冻结试卷快照、当前题、作答、标记、剩余时间、操作轨迹、报错与视口信息；可按快照还原当时界面或启动复现会话，并生成 GitHub Issue。
- **纯前端存储**：IndexedDB 为主数据库，localStorage 为同步缓存与降级回退；支持旧缓存自动迁移、数据导出备份、一键重置。
- **自动建 Issue（可选）**：在页面中填入最小权限 GitHub token 后，上报时由浏览器直连 GitHub API 自动建单；未配置或失败时自动降级为预填发布页。

## 技术栈

| 层 | 实现 |
| --- | --- |
| 界面 | 原生 HTML + CSS + 原生 JS，无框架、无构建步骤 |
| 业务引擎 | `engine.js`（浏览器端完整引擎，接口路径与 REST 约定一致） |
| 存储 | IndexedDB（主库）+ localStorage（同步缓存 / 降级） |
| 内置数据 | `data/seed.json`（2 场考试、31 个考点、98 道原创题） |
| 部署 | GitHub Pages + GitHub Actions 自动构建部署 |
| 辅助脚本 | `tools/build_seed.py`（仅离线维护内置数据时使用） |

## 目录结构

```
exam-master/
├── index.html              # 单页入口
├── style.css               # 样式
├── app.js                  # 界面与交互逻辑
├── engine.js               # 浏览器端业务引擎、存储层与 GitHub Issue 集成
├── data/seed.json          # 内置种子数据（题库、考点、大纲）
├── seed/                   # 原始资料：2026 考纲、考试规则、自编教材、题库与状态
├── tools/build_seed.py     # 辅助脚本：从 seed/ 生成 data/seed.json
├── tools/bump_version.py   # 辅助脚本：版本号递增、校验、自动提交推送
├── tests/pages_api.js      # 前端全链路测试（Node 运行）
├── .github/workflows/      # Pages 自动部署工作流
└── README.md
```

## 本地运行

系统是纯静态前端，不需要任何后端服务或构建步骤，任意静态文件服务器即可：

```bash
cd exam-master
python3 -m http.server 8765 --bind 127.0.0.1
# 打开 http://127.0.0.1:8765/
```

> 直接双击 `index.html` 以 `file://` 打开时，浏览器会限制 `fetch` 与 IndexedDB/模块行为，建议使用本地静态服务器。Python 在这里仅是可选的文件服务器，不参与系统运行。

## 数据与存储

- **IndexedDB 主库** `exam_master_db`：保存考试、考点掌握度、题目、试卷、答题记录、错题账本与错误上报快照。
- **localStorage 缓存** `exam_master_local_v1`：即时回显与降级回退；容量不足不影响主库写入。
- **旧数据迁移**：首次打开时若 IndexedDB 为空，会把旧版 localStorage 中的学习记录自动迁入。
- **导出与重置**：在「本地与反馈 → 数据存储与缓存」可查看存储状态、导出 JSON 备份、重置为内置数据。
- 浏览器数据库按「浏览器 + 站点」隔离，不会跨设备同步；换设备时使用 JSON 导出备份。

## 错误上报与自动建 Issue

1. 模拟考试页右上角点击「⚠️ 上报错误」，填写问题类型、严重程度与描述后提交。
2. 系统自动附带当前考试上下文并保存快照；在「错误上报与还原」可还原界面或启动复现会话。
3. **自动建单（可选）**：在「本地与反馈」填写 GitHub **Fine-grained token**（Repository access 只选 `singi2016cn/exam-master`，Permissions 只勾 `Issues: Read and write`）。token 只保存在当前浏览器，不会写入仓库。
4. 未配置 token、token 失效或断网时，自动降级为「预填标题与正文的 GitHub Issue 发布页」，不影响上报与还原。

## 维护内置数据

修改 `seed/` 下的考纲文字版、自编教材或题库后，重新生成种子数据：

```bash
python3 tools/build_seed.py    # 更新 data/seed.json
node tests/pages_api.js        # 运行前端全链路测试
```

测试覆盖：两条存储路径（IndexedDB 主库 + localStorage 降级）、建考试、大纲检索、抽题组卷、模拟考试判分、错题循环至完全掌握、错误上报与场景还原、Issue 自动建单成功与 401 降级、数据导出与重置。

## 版本号

版本号定义在两处（由脚本保持同步）：

- `engine.js` 顶部的 `window.APP_VERSION = '1.x.y'`（`/api/bootstrap` 同步返回 `version`，并随错误上报上下文记录）；
- `index.html` 中右下角版本徽标 `#app-version` 的初始文本，页面启动后会用引擎版本覆盖。

**自动递增并推送**：推送到 `main` 后，`Deploy to GitHub Pages` 工作流会检查本次变更；只要涉及代码文件（`app.js`、`engine.js`、`style.css`、`index.html`、`data/seed.json`、`tools/`、`tests/`），就用 `tools/bump_version.py` 自动把 patch 版本号 +1、提交（带 `[skip version]` 标记避免重复递增）并推送回 `main`，随后用新版本构建部署。仅修改 `README.md` 等文档不会触发递增。

本地也可手动操作：

```bash
python3 tools/bump_version.py --check              # 校验两处版本一致
python3 tools/bump_version.py --dry-run            # 预览 patch +1
python3 tools/bump_version.py --level minor        # 只改文件，minor +1
python3 tools/bump_version.py --commit --push      # 修改并自动提交推送
```

## 自动部署

推送到 `main` 分支或手动触发 `.github/workflows/deploy.yml` 后，工作流依次执行：校验版本号 → 代码有变更时自动递增版本号并推送 → 运行前端测试 → 打包产物 → 自动发布到 GitHub Pages。

## 已知边界

- 浏览器本地数据无法跨设备同步。
- 内置题库与大纲基于 2026 年度初级会计考纲整理；2027 年官方大纲/教材发布后需校对更新 `seed/` 并重新生成 `data/seed.json`。
- 纯前端无法直接抓取外部链接，大纲检索仅使用内置资料与用户粘贴文本。
