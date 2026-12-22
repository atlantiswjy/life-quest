# 人生赏金 · Life Quest

一款轻量级个人「人生奖励小游戏」网页应用（支持添加到手机桌面使用）：把日常行动、体重管理与阶段性项目目标，转化为可支配的**消费额度**与**大件碎片**，并给冲动消费加上**冷静期锁**，重新找回「等得值得、花得明白、拿到踏实」的获得感。

## 核心玩法（v2）

- **月度基础额度预算 + 不惩罚高效率**：默认每月基础消费额度上限 `¥1,000`（`MONTHLY_BASE_BUDGET_CAP` 可调）。日常打卡按低额小甜头累积（单次 `¥8～¥15`，周全勤 `+¥50`）；正经交付与阶段关卡按价值明码标价，绝不因完成快而打折。若本月基础额度达上限，超额努力不会白费，而是自动折算为额外大件碎片（每满 `¥150` 自动转化 `+1 碎片`）；赚钱类项目支持按真实净收入固定比例抽成（独立计算，不占基础预算上限）。
- **玩家与裁判分离（防自欺欺人）**：配置 `VERIFIER_API_KEY` 后自动启用独立裁判模式——玩家网页端只能「提交验收」，高价值里程碑、急单和减重称重由独立裁判核验真实证据后放行（大额奖励支持 70% 即时入账 + 30% 托管 48 小时自动解冻），并保留不可篡改审计记录。
- **拍照称重 + 连续 3 天稳住**：减重关卡支持上传体重秤照片（客户端自动压缩、服务端校验真实 JPEG/PNG/WebP 结构并按 SHA-256 全局去重防旧图复用），连续 3 个自然日经核验稳住目标值后自动掉落碎片与奖金。
- **无感多项目雷达与今日重点 TOP 3**：通过 `/api/verifier/sync-projects`（附 `scripts/silent_sync.py` 静默同步脚本）后台同步多项目进度与心跳，首页最多展示 3 条最优先推进事项（支持限时 15 分钟启动加奖，不奖励拖延），其余项目静默折叠在底部「项目雷达」，零弹窗、零注意力消耗。
- **心愿冷静期与账本防偷买**：心愿按价格自动分级冷静期（72 小时 / 7 天 / 14 天，不可缩短）；若外部账本核对发现未登记消费，不扣成负余额，而是温和冻结兑换 72 小时提示对账。

## 快速开始

### 本地开发

要求 Node.js 22+：

```bash
cp .env.example .env
# 本地开发可设 AUTH_REQUIRED=false，或配置 AUTH_PASSWORD
npm install
npm run dev
```

前端默认运行在 `http://localhost:5173`，后端 API 运行在 `http://localhost:3000`。

### 类型检查、测试与构建

```bash
npm run typecheck
npm test
npm run build
npm start
```

### Docker 部署

```bash
cp .env.example .env
# 编辑 .env，设置强密码 AUTH_PASSWORD 与 COOKIE_SECURE=true（HTTPS 反向代理下）
docker compose up -d --build
```

默认监听 `127.0.0.1:3000`，建议前置 Caddy 或 Nginx 启用 HTTPS。

### 通过外部 JSON 初始化个人目标（可选）

为了不将个人隐私目标写入代码仓库，可通过外部 JSON 文件初始化数据库：

```bash
# 本地开发
npx tsx server/seed-profile.ts --file /path/to/private-profile.json --reset

# 生产构建 / Docker 容器内
node dist-server/server/seed-profile.js --file /path/to/private-profile.json --reset
```

## 开源许可

MIT License
