import type Database from 'better-sqlite3';
import { createApp } from './app.js';

try {
  process.loadEnvFile();
} catch {
  // .env is optional
}

const port = Number.parseInt(process.env.PORT ?? '3000', 10);
const host = process.env.HOST ?? '0.0.0.0';

const app = createApp();
const db = app.locals.db as Database.Database;
const stopEscrowTimer = (): void => {
  const stop = app.locals.stopEscrowTimer as (() => void) | undefined;
  stop?.();
};

const server = app.listen(port, host, () => {
  console.log(
    `[life-quest] 服务已启动: http://${host}:${port} (authRequired=${String(app.locals.authRequired)})`,
  );
});

server.on('error', (error) => {
  console.error('[life-quest] HTTP 服务错误:', error);
  stopEscrowTimer();
  try {
    db.close();
  } catch {
    // ignore
  }
  process.exit(1);
});

let shuttingDown = false;

function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[life-quest] 收到 ${signal}，正在关闭服务...`);

  const forceTimer = setTimeout(() => {
    console.error('[life-quest] 关闭超时，强制退出');
    stopEscrowTimer();
    try {
      db.close();
    } catch {
      // ignore
    }
    process.exit(1);
  }, 10_000);
  forceTimer.unref();

  server.close((error) => {
    clearTimeout(forceTimer);
    stopEscrowTimer();
    try {
      db.close();
    } catch (closeError) {
      console.error('[life-quest] 关闭数据库失败:', closeError);
    }
    if (error) {
      console.error('[life-quest] 关闭 HTTP 服务失败:', error);
      process.exit(1);
    }
    process.exit(0);
  });

  if (typeof server.closeIdleConnections === 'function') {
    server.closeIdleConnections();
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
