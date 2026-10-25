import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { users } from './store.js';
import authRouter, { requireAuth } from './auth.js';
import filesRouter from './files.js';
import { listTasks, getTask, cancelTask } from './tasks.js';
import { safeJoin } from './fsutil.js';

await users.init();

const app = express();
app.disable('x-powered-by');
if (config.trustProxy) app.set('trust proxy', true);

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false, limit: '2mb' }));

app.get('/api/health', (req, res) => {
  res.json({ ok: true, version: config.version, uptime: Math.round(process.uptime()) });
});

app.use('/api/auth', authRouter);
app.use('/api/files', requireAuth, filesRouter);

app.get('/api/tasks', requireAuth, (req, res) => {
  const data = listTasks();
  const ifNoneMatch = req.headers['if-none-match'];
  const etag = `"t${data.version}"`;
  if (ifNoneMatch === etag) return res.status(304).end();
  res.setHeader('ETag', etag);
  res.json(data);
});

app.get('/api/tasks/:id', requireAuth, (req, res) => {
  const task = getTask(req.params.id);
  if (!task) return res.status(404).json({ error: '任务不存在' });
  res.json(task);
});

app.post('/api/tasks/:id/cancel', requireAuth, (req, res) => {
  const task = cancelTask(req.params.id);
  if (!task) return res.status(404).json({ error: '任务不存在' });
  res.json(task);
});

/* ---------- 前端静态资源 ---------- */
const hasDist = fs.existsSync(path.join(config.distDir, 'index.html'));

if (hasDist) {
  app.use(
    express.static(config.distDir, {
      index: false,
      maxAge: '7d',
      setHeaders(res, filePath) {
        if (filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
      },
    })
  );
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(path.join(config.distDir, 'index.html'));
  });
} else {
  app.get('*', (req, res) => {
    res
      .status(503)
      .type('html')
      .send('<h1>FileNest</h1><p>前端尚未构建，请先执行 <code>npm run build</code>。</p>');
  });
}

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || 500;
  if (status >= 500) console.error('[error]', err);
  res.status(status).json({ error: err.message || '服务器内部错误' });
});

/* ---------- 清理上次中断的上传临时文件 ---------- */
async function cleanupTempUploads(dir, depth = 0) {
  if (depth > 3) return;
  let dirents = [];
  try {
    dirents = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const dirent of dirents) {
    const full = path.join(dir, dirent.name);
    if (dirent.name.startsWith('.upload-')) {
      fsp.unlink(full).catch(() => {});
    } else if (dirent.isDirectory() && !dirent.isSymbolicLink()) {
      await cleanupTempUploads(full, depth + 1);
    }
  }
}
cleanupTempUploads(config.filesDir).catch(() => {});

const server = app.listen(config.port, config.host, () => {
  console.log(`\n  ${config.siteName} 已启动`);
  console.log(`  ➜  本地访问:  http://localhost:${config.port}`);
  console.log(`  ➜  文件目录:  ${config.filesDir}`);
  console.log(`  ➜  默认账户:  ${config.defaultUser.username} / ${config.defaultUser.password}\n`);
});

function shutdown() {
  console.log('[server] 正在关闭…');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));
