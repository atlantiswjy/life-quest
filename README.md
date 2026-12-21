# 人生赏金 · Life Quest

一款轻量级个人「人生奖励小游戏」网页应用（支持添加到手机桌面使用）：把日常行动、体重管理与阶段性项目目标，转化为可支配的**消费额度**与**大件碎片**，并给冲动消费加上**冷静期锁**，重新找回「等得值得、花得明白、拿到踏实」的获得感。

## 核心玩法

- **行动攒额度**：每天 5 秒打卡核心行动（运动、饮食控制、项目推进等），即时累积到对应的消费额度池（综合额度 / 衣服穿搭 / 数码配置 / 生活好物，可自由增删）。每周坚持活跃满 5 天自动发放周全勤奖金。
- **闯关掉碎片**：
  - **减重类目标**：自动拆分为多个阶段节点，要求**最近连续 3 个称重日均稳住目标体重**才算过关，杜绝单日波动或饿秤作弊；每过一关自动掉落大件碎片并奖励额外消费额度。
  - **项目 / 习惯类目标**：拆分为清晰的里程碑关卡，完成一项解锁对应碎片与额度奖励。
- **心愿冷静期**：看到想买的东西先放进心愿单，默认进入冷静倒计时（72 小时 / 7 天，不可提前缩短）；冷静期内随时可点「忍住了，不买了」，把成功拦截的假需求计入省钱成就；冷静期满且额度与碎片达标即可名正言顺兑换。
- **隐私与安全**：支持独立登录密码保护（`scrypt` 加盐哈希 + `HttpOnly` 会话 Cookie + 登录限流 + CSRF 防护），所有数据存储在本地单个 SQLite 文件中，支持一键导出 JSON 备份。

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
