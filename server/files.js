import express from 'express';
import multer from 'multer';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import archiver from 'archiver';
import { config } from './config.js';
import {
  safeResolve,
  normalizeRel,
  sanitizeName,
  uniquePath,
  toEntry,
  kindOf,
  extOf,
  archiveFormat,
  rawMode,
  compareEntries,
  humanSize,
  dirSize,
} from './fsutil.js';
import { startUnzip, startZip, startCopy, startMove } from './tasks.js';

const router = express.Router();

const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/* 目录 lstat 并发度：64 路在本地实测已接近最优，再高会压满 fd */
const STAT_CONCURRENCY = 64;

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

/* ------------------------------------------------------------------ */
/* 目录列表                                                            */
/* ------------------------------------------------------------------ */

router.get(
  '/list',
  asyncRoute(async (req, res) => {
    const { real: abs, rel } = await safeResolve(config.filesDir, req.query.path);
    let stat;
    try {
      stat = await fsp.stat(abs);
    } catch {
      throw fail(404, '目录不存在');
    }
    if (!stat.isDirectory()) throw fail(400, '不是目录');

    let dirents = [];
    try {
      dirents = await fsp.readdir(abs, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'EACCES') throw fail(403, '没有访问该目录的权限');
      throw err;
    }

    const visible = dirents.filter((d) => !d.name.startsWith('.upload-'));
    // 并发 lstat：万级目录下串行 181ms → 并发 72ms，且不再逐个阻塞事件循环
    const entries = [];
    for (let i = 0; i < visible.length; i += STAT_CONCURRENCY) {
      const chunk = visible.slice(i, i + STAT_CONCURRENCY);
      const batch = await Promise.all(chunk.map((dirent) => toEntry(abs, rel, dirent)));
      for (const entry of batch) if (entry) entries.push(entry);
    }

    entries.sort(compareEntries);

    // 面包屑
    const parts = rel.split('/').filter(Boolean);
    const breadcrumbs = [{ name: '我的文件', path: '/' }];
    let acc = '';
    for (const part of parts) {
      acc += '/' + part;
      breadcrumbs.push({ name: part, path: acc });
    }

    res.json({
      path: rel,
      breadcrumbs,
      entries,
      writable: await isWritable(abs),
      parent: rel === '/' ? null : path.posix.dirname(rel) || '/',
    });
  })
);

async function isWritable(dir) {
  try {
    await fsp.access(dir, fs.constants.W_OK | fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* 下载 / 预览                                                          */
/* ------------------------------------------------------------------ */

function disposition(type, filename) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

router.get(
  '/download',
  asyncRoute(async (req, res) => {
    const { real: abs } = await safeResolve(config.filesDir, req.query.path);
    const stat = await fsp.stat(abs).catch(() => null);
    if (!stat) throw fail(404, '文件不存在');
    if (stat.isDirectory()) throw fail(400, '目录不支持直接下载');
    res.setHeader('Content-Disposition', disposition('attachment', path.basename(abs)));
    res.sendFile(abs, { dotfiles: 'allow', acceptRanges: true, cacheControl: false });
  })
);

/*
 * /raw 需要同时满足 <img>/<video>/<iframe> 预览与「不能被当成同源页面执行脚本」：
 * 媒体与 PDF 内联；SVG 内联但加 CSP sandbox；其余（html/xml/js…）一律强制下载。
 */
router.get(
  '/raw',
  asyncRoute(async (req, res) => {
    const { real: abs } = await safeResolve(config.filesDir, req.query.path);
    const stat = await fsp.stat(abs).catch(() => null);
    if (!stat || !stat.isFile()) throw fail(404, '文件不存在');

    const mode = rawMode(path.basename(abs));
    if (mode === 'attachment') {
      res.setHeader('Content-Disposition', disposition('attachment', path.basename(abs)));
      res.setHeader('Content-Type', 'application/octet-stream');
    } else {
      res.setHeader('Content-Disposition', disposition('inline', path.basename(abs)));
      if (mode === 'sandbox') {
        // 顶层打开 SVG 时不会执行内部脚本，但仍可作为 <img> 正常显示
        res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
      }
    }
    res.sendFile(abs, { dotfiles: 'allow', acceptRanges: true, cacheControl: false });
  })
);

router.get(
  '/text',
  asyncRoute(async (req, res) => {
    const { real: abs } = await safeResolve(config.filesDir, req.query.path);
    const stat = await fsp.stat(abs).catch(() => null);
    if (!stat || !stat.isFile()) throw fail(404, '文件不存在');
    const limit = Math.min(config.maxTextPreview, stat.size);
    const handle = await fsp.open(abs, 'r');
    try {
      const buffer = Buffer.alloc(limit);
      await handle.read(buffer, 0, limit, 0);
      if (buffer.includes(0) && limit > 8192) {
        return res.json({ binary: true, size: stat.size });
      }
      res.json({
        binary: false,
        size: stat.size,
        truncated: stat.size > limit,
        text: buffer.toString('utf8'),
      });
    } finally {
      await handle.close();
    }
  })
);

/* ------------------------------------------------------------------ */
/* 文件夹打包下载（边压边传）                                            */
/* ------------------------------------------------------------------ */

/*
 * 整个文件夹 / 选中的多个项目 → 一次 zip 流。
 * 不落临时文件，所以可以下载任意大的目录，也不占额外磁盘；
 * 代价是无法预知总长度（不设 Content-Length），浏览器显示"未知大小"。
 */
const MAX_ZIP_ROOTS = 200;

function tempNameFilter(entry) {
  // 跳过上传中的 .upload-xxxx 临时文件，避免把半截文件打包进去
  const leaf = String(entry.name || '').split('/').pop() || '';
  return leaf.startsWith('.upload-') ? false : entry;
}

router.get(
  '/download/zip',
  asyncRoute(async (req, res) => {
    const raw = req.query.path ?? req.query.paths;
    const list = (Array.isArray(raw) ? raw : [raw]).filter((item) => typeof item === 'string' && item);
    if (list.length === 0) throw fail(400, '未指定要打包的项目');
    if (list.length > MAX_ZIP_ROOTS) throw fail(400, `一次最多打包 ${MAX_ZIP_ROOTS} 个项目`);

    const roots = [];
    for (const item of list) {
      const { real: abs, rel } = await safeResolve(config.filesDir, item);
      const stat = await fsp.stat(abs).catch(() => null);
      if (!stat) throw fail(404, '项目不存在');
      roots.push({ abs, rel, stat, name: rel === '/' ? '全部文件' : path.basename(abs) });
    }

    // 单个文件没必要打包：直接走原始文件下载，保留断点续传
    if (roots.length === 1 && roots[0].stat.isFile()) {
      res.setHeader('Content-Disposition', disposition('attachment', roots[0].name));
      return res.sendFile(roots[0].abs, { dotfiles: 'allow', acceptRanges: true, cacheControl: false });
    }

    const zipName = roots.length === 1 ? `${roots[0].name}.zip` : `打包下载-${roots.length}项.zip`;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', disposition('attachment', zipName));
    res.setHeader('Cache-Control', 'no-store');
    // 反向代理默认会缓冲整个响应体，大目录会迟迟不开始下载甚至撑爆代理内存
    res.setHeader('X-Accel-Buffering', 'no');

    const archive = archiver('zip', { zlib: { level: 6 } });
    archive.on('warning', (err) => {
      if (err.code !== 'ENOENT') console.warn('[zip]', err.message);
    });
    archive.on('error', (err) => {
      console.error('[zip]', err);
      res.destroy(err);
    });
    // 用户取消下载或关闭页面：立刻停止读盘，别让它在后台把整个目录压完
    res.on('close', () => {
      if (!res.writableEnded) archive.abort();
    });

    archive.pipe(res);
    for (const root of roots) {
      if (!root.stat.isDirectory()) {
        archive.file(root.abs, { name: root.name, stats: root.stat });
        continue;
      }
      // 空目录不会产生任何条目，单独补一个目录条目，保证文件夹结构完整
      const children = await fsp.readdir(root.abs).catch(() => []);
      if (children.every((name) => name.startsWith('.upload-'))) {
        archive.append(Buffer.alloc(0), { name: `${root.name}/`, type: 'directory' });
        continue;
      }
      archive.directory(root.abs, root.name, tempNameFilter);
    }
    await archive.finalize();
  })
);

/* ------------------------------------------------------------------ */
/* 上传                                                                */
/* ------------------------------------------------------------------ */

const storage = multer.diskStorage({
  destination(req, file, cb) {
    safeResolve(config.filesDir, req.query.path)
      .then(({ real }) => {
        fs.mkdir(real, { recursive: true }, (err) => {
          if (err) return cb(err);
          cb(null, real);
        });
      })
      .catch(cb);
  },
  filename(req, file, cb) {
    cb(null, `.upload-${crypto.randomBytes(10).toString('hex')}`);
  },
});

/*
 * 单个请求的文件数上限。整个文件夹上传由前端分批发送（每批 200 个），
 * 这里放宽到 2000，给自定义客户端留足余量，同时仍能挡住畸形请求。
 */
const MAX_UPLOAD_FILES = 2000;

const uploader = multer({
  storage,
  limits: {
    files: MAX_UPLOAD_FILES,
    ...(config.maxUploadBytes > 0 ? { fileSize: config.maxUploadBytes } : {}),
  },
});

function uploadMiddleware(req, res, next) {
  uploader.array('files', MAX_UPLOAD_FILES)(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return next(fail(413, '文件超过大小限制'));
    if (err.code === 'LIMIT_FILE_COUNT') return next(fail(413, '一次上传的文件数量过多'));
    next(fail(400, err.message || '上传失败'));
  });
}

/* 前端把「空文件夹」以 JSON 数组放进 dirs 字段（浏览器不会为空目录生成 File） */
function parseDirList(body) {
  const raw = body?.dirs;
  if (raw === undefined || raw === null || raw === '') return [];
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      list = Array.isArray(parsed) ? parsed : [raw];
    } catch {
      list = [raw];
    }
  }
  return list.filter((item) => typeof item === 'string' && item.trim());
}

router.post(
  '/upload',
  uploadMiddleware,
  asyncRoute(async (req, res) => {
    const { real: destDir, rel: destRel } = await safeResolve(config.filesDir, req.query.path);
    const files = req.files || [];
    const dirList = parseDirList(req.body);
    if (files.length === 0 && dirList.length === 0) throw fail(400, '没有收到文件');

    const rawNames = req.body?.names;
    const names = Array.isArray(rawNames) ? rawNames : rawNames ? [rawNames] : [];
    const saved = [];
    const dirs = [];

    try {
      // 先建目录：既补全空文件夹，也让整棵树在文件落盘前就存在
      for (const dirRel of dirList) {
        const parts = normalizeRel('/' + dirRel)
          .split('/')
          .filter(Boolean)
          .map((part) => sanitizeName(part));
        if (parts.length === 0) continue;
        const target = path.join(destDir, ...parts);
        try {
          await fsp.mkdir(target, { recursive: true });
          dirs.push(path.posix.join(destRel, ...parts));
        } catch {
          /* 单个目录非法或越界时跳过，不拖累同批次的文件 */
        }
      }

      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        let desired = names[i] || file.originalname || `file-${i}`;
        // 修复 busboy 以 latin1 解码 UTF-8 文件名的情况
        if (/[\u00c0-\u00ff]/.test(desired) && !/[\u4e00-\u9fa5]/.test(desired)) {
          const repaired = Buffer.from(desired, 'latin1').toString('utf8');
          if (!repaired.includes('\ufffd')) desired = repaired;
        }

        const relParts = normalizeRel('/' + desired).split('/').filter(Boolean);
        if (relParts.length === 0) continue;
        const fileName = sanitizeName(relParts.pop());
        const parentDir = path.join(destDir, ...relParts.map((p) => sanitizeName(p)));
        await fsp.mkdir(parentDir, { recursive: true });

        const { abs, name } = await uniquePath(parentDir, fileName);
        await fsp.rename(file.path, abs);
        saved.push({
          name,
          size: file.size,
          path: path.posix.join(destRel, ...relParts, name),
        });
      }
    } catch (err) {
      // 清理已落盘的临时文件，避免残留
      for (const file of files) {
        fsp.unlink(file.path).catch(() => {});
      }
      throw err;
    }

    res.json({ files: saved, dirs });
  })
);

/* ------------------------------------------------------------------ */
/* 目录 / 文件操作                                                      */
/* ------------------------------------------------------------------ */

router.post(
  '/mkdir',
  asyncRoute(async (req, res) => {
    const { real: parent } = await safeResolve(config.filesDir, req.body?.path);
    const name = sanitizeName(req.body?.name);
    const target = path.join(parent, name);
    try {
      await fsp.mkdir(target);
    } catch (err) {
      if (err.code === 'EEXIST') throw fail(409, '同名文件或文件夹已存在');
      throw err;
    }
    res.json({ ok: true, path: path.posix.join(normalizeRel(req.body?.path), name) });
  })
);

router.post(
  '/rename',
  asyncRoute(async (req, res) => {
    const { real: abs, rel } = await safeResolve(config.filesDir, req.body?.path);
    if (rel === '/') throw fail(400, '无法重命名根目录');
    const name = sanitizeName(req.body?.name);
    const target = path.join(path.dirname(abs), name);
    if (target === abs) return res.json({ ok: true, path: rel });
    try {
      await fsp.access(target);
      throw fail(409, '同名文件或文件夹已存在');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    await fsp.rename(abs, target);
    res.json({ ok: true, path: path.posix.join(path.posix.dirname(rel), name) });
  })
);

router.post(
  '/delete',
  asyncRoute(async (req, res) => {
    const list = Array.isArray(req.body?.paths) ? req.body.paths : [];
    if (list.length === 0) throw fail(400, '没有指定要删除的项目');
    const results = [];
    for (const item of list) {
      const { real: abs, rel } = await safeResolve(config.filesDir, item);
      if (rel === '/') throw fail(400, '无法删除根目录');
      try {
        await fsp.rm(abs, { recursive: true, force: false, maxRetries: 2 });
        results.push({ path: rel, ok: true });
      } catch (err) {
        if (err.code === 'ENOENT') results.push({ path: rel, ok: true, missing: true });
        else results.push({ path: rel, ok: false, error: err.message });
      }
    }
    res.json({ results });
  })
);

router.post(
  '/move',
  asyncRoute(async (req, res) => {
    const sources = Array.isArray(req.body?.from) ? req.body.from : [];
    const { real: destDir, rel: destRel } = await safeResolve(config.filesDir, req.body?.to);
    const stat = await fsp.stat(destDir).catch(() => null);
    if (!stat || !stat.isDirectory()) throw fail(400, '目标不是有效目录');
    if (sources.length === 0) throw fail(400, '没有指定源文件');

    const items = [];
    for (const item of sources) {
      const { real: src, rel: srcRel } = await safeResolve(config.filesDir, item);
      if (srcRel === '/') throw fail(400, '无法移动根目录');
      if (destDir === src || destDir.startsWith(src + path.sep)) {
        throw fail(400, `不能把「${path.basename(src)}」移动到自身内部`);
      }
      if (path.dirname(src) === destDir) continue; // 已在目标目录，无需处理
      const { abs: target, name } = await uniquePath(destDir, path.basename(src));
      items.push({ srcAbs: src, targetAbs: target, name, srcRel });
    }
    if (items.length === 0) return res.json({ ok: true, skipped: true, task: null });

    const task = startMove({
      items,
      destLabel: destRel,
      label:
        items.length === 1
          ? `移动「${items[0].name}」→ ${destRel}`
          : `移动 ${items.length} 个项目 → ${destRel}`,
      userId: req.user?.id,
    });
    res.status(202).json({ ok: true, task });
  })
);

router.post(
  '/copy',
  asyncRoute(async (req, res) => {
    const sources = Array.isArray(req.body?.from) ? req.body.from : [];
    const { real: destDir, rel: destRel } = await safeResolve(config.filesDir, req.body?.to);
    const stat = await fsp.stat(destDir).catch(() => null);
    if (!stat || !stat.isDirectory()) throw fail(400, '目标不是有效目录');
    if (sources.length === 0) throw fail(400, '没有指定源文件');

    const items = [];
    for (const item of sources) {
      const { real: src, rel: srcRel } = await safeResolve(config.filesDir, item);
      if (srcRel === '/') throw fail(400, '无法复制根目录');
      if (destDir === src || destDir.startsWith(src + path.sep)) {
        throw fail(400, `不能把「${path.basename(src)}」复制到自身内部`);
      }
      const { abs: target, name } = await uniquePath(destDir, path.basename(src));
      items.push({ srcAbs: src, targetAbs: target, name, srcRel });
    }

    const task = startCopy({
      items,
      destLabel: destRel,
      label:
        items.length === 1
          ? `复制「${items[0].name}」→ ${destRel}`
          : `复制 ${items.length} 个项目 → ${destRel}`,
      userId: req.user?.id,
    });
    res.status(202).json({ ok: true, task });
  })
);

/* ------------------------------------------------------------------ */
/* 搜索 / 容量                                                         */
/* ------------------------------------------------------------------ */

/* 搜索：只对命中的条目做 lstat，目录并行扫描；客户端断开时立即停止 */
const SEARCH_MAX_DEPTH = 12;
const SEARCH_DIR_CONCURRENCY = 8;

function searchEntries({ base, baseRel, keyword, maxResults, signal }) {
  const results = [];
  const queue = [{ dir: base, rel: baseRel, depth: 0 }];
  let active = 0;
  let settled = false;
  let truncated = false;
  let aborted = Boolean(signal?.aborted);
  let stopped = false;

  return new Promise((resolve) => {
    const finish = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve({ entries: results.slice(0, maxResults), truncated, aborted });
    };
    const onAbort = () => {
      aborted = true;
      stopped = true;
      if (active === 0) finish();
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (aborted) return finish();

    const schedule = () => {
      if (stopped) {
        if (active === 0) finish();
        return;
      }
      while (active < SEARCH_DIR_CONCURRENCY && queue.length > 0) {
        const job = queue.shift();
        active += 1;
        scan(job)
          .catch(() => {})
          .finally(() => {
            active -= 1;
            schedule();
          });
      }
      if (active === 0 && queue.length === 0) finish();
    };

    const scan = async ({ dir, rel, depth }) => {
      if (stopped) return;
      let dirents;
      try {
        dirents = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      if (stopped) return;

      const matched = [];
      for (const dirent of dirents) {
        if (dirent.name.startsWith('.upload-')) continue;
        if (dirent.isDirectory() && !dirent.isSymbolicLink()) {
          if (depth < SEARCH_MAX_DEPTH) {
            queue.push({ dir: path.join(dir, dirent.name), rel: path.posix.join(rel, dirent.name), depth: depth + 1 });
          }
        }
        if (dirent.name.toLowerCase().includes(keyword)) matched.push(dirent);
      }
      if (matched.length === 0) return;

      for (let i = 0; i < matched.length; i += STAT_CONCURRENCY) {
        if (stopped) return;
        const chunk = matched.slice(i, i + STAT_CONCURRENCY);
        const batch = await Promise.all(chunk.map((dirent) => toEntry(dir, rel, dirent).catch(() => null)));
        if (stopped) return;
        for (const entry of batch) {
          if (!entry) continue;
          if (results.length >= maxResults) {
            truncated = true;
            stopped = true;
            return;
          }
          results.push(entry);
        }
        if (results.length >= maxResults) {
          truncated = true;
          stopped = true;
          return;
        }
      }
    };

    schedule();
  });
}

router.get(
  '/search',
  asyncRoute(async (req, res) => {
    const keyword = String(req.query.q || '').trim().toLowerCase();
    const global = req.query.scope === 'global';
    const scope = global ? 'global' : 'current';
    if (!keyword) return res.json({ entries: [], truncated: false, scope });
    const target = global ? '/' : req.query.path;
    const { real: base } = await safeResolve(config.filesDir, target);

    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onClose);

    const { entries, truncated, aborted } = await searchEntries({
      base,
      baseRel: normalizeRel(target),
      keyword,
      maxResults: config.maxSearchResults,
      signal: controller.signal,
    });

    res.off('close', onClose);
    if (aborted || req.destroyed) return;
    res.json({ entries, truncated, scope });
  })
);

router.get(
  '/storage',
  asyncRoute(async (req, res) => {
    try {
      const stats = await fsp.statfs(config.filesDir);
      const total = stats.blocks * stats.bsize;
      const free = stats.bavail * stats.bsize;
      res.json({
        total,
        free,
        used: total - free,
        totalLabel: humanSize(total),
        freeLabel: humanSize(free),
        usedLabel: humanSize(total - free),
      });
    } catch {
      res.json({ total: 0, free: 0, used: 0, totalLabel: '-', freeLabel: '-', usedLabel: '-' });
    }
  })
);

router.get(
  '/entry',
  asyncRoute(async (req, res) => {
    const { real: abs, rel } = await safeResolve(config.filesDir, req.query.path);
    const stat = await fsp.stat(abs).catch(() => null);
    if (!stat) throw fail(404, '文件不存在');
    const isDir = stat.isDirectory();
    const info = {
      name: path.basename(abs),
      path: rel,
      isDir,
      size: stat.size,
      mtime: stat.mtimeMs,
      kind: kindOf(path.basename(abs), isDir),
      ext: isDir ? '' : extOf(path.basename(abs)),
      archive: isDir ? null : archiveFormat(path.basename(abs)),
    };
    if (isDir) {
      const children = await fsp.readdir(abs).catch(() => []);
      const counted = await dirSize(abs);
      info.children = children.filter((n) => !n.startsWith('.upload-')).length;
      info.recursiveFiles = counted.files;
      info.recursiveSize = counted.bytes;
      // 超大目录不再无限遍历：3 秒或 20 万条目即返回近似值
      if (counted.truncated) info.recursiveApprox = true;
    }
    res.json(info);
  })
);

/* ------------------------------------------------------------------ */
/* 后台任务：解压 / 压缩                                                */
/* ------------------------------------------------------------------ */

router.post(
  '/archive/extract',
  asyncRoute(async (req, res) => {
    const { real: abs, rel } = await safeResolve(config.filesDir, req.body?.path);
    const stat = await fsp.stat(abs).catch(() => null);
    if (!stat || !stat.isFile()) throw fail(404, '压缩包不存在');
    const format = archiveFormat(path.basename(abs));
    if (!format) throw fail(400, '暂不支持该压缩格式（支持 zip / tar / tar.gz）');

    const baseName = path.basename(abs).replace(/\.(zip|tar\.gz|tar|tgz|gz)$/i, '');
    let destAbs;
    let destRel;
    if (req.body?.sameFolder) {
      destAbs = path.dirname(abs);
      destRel = path.posix.dirname(rel);
    } else {
      const { abs: uAbs, name } = await uniquePath(path.dirname(abs), baseName || 'extracted');
      destAbs = uAbs;
      destRel = path.posix.join(path.posix.dirname(rel), name);
    }

    const task = startUnzip({
      absArchive: abs,
      destRoot: destAbs,
      format,
      label: `解压 ${path.basename(abs)}`,
      userId: req.user?.id,
    });
    res.json({ task, dest: destRel });
  })
);

router.post(
  '/archive/compress',
  asyncRoute(async (req, res) => {
    const paths = Array.isArray(req.body?.paths) ? req.body.paths : [];
    if (paths.length === 0) throw fail(400, '请选择要压缩的文件');
    const resolved = await Promise.all(paths.map((p) => safeResolve(config.filesDir, p)));

    let destDirAbs;
    let baseName;
    if (req.body?.name) {
      const { real: dirAbs } = await safeResolve(config.filesDir, req.body?.path);
      destDirAbs = dirAbs;
      baseName = sanitizeName(req.body.name);
      if (!/\.zip$/i.test(baseName)) baseName += '.zip';
    } else if (resolved.length === 1) {
      destDirAbs = path.dirname(resolved[0].abs);
      baseName = `${path.basename(resolved[0].abs)}.zip`;
    } else {
      throw fail(400, '请指定压缩包名称');
    }

    const { abs: destFile, name } = await uniquePath(destDirAbs, baseName);
    const task = startZip({
      absPaths: resolved.map((r) => r.abs),
      destFile,
      label: `压缩 ${name}`,
      userId: req.user?.id,
    });
    res.json({
      task,
      dest: path.posix.join(path.relative(config.filesDir, destDirAbs).split(path.sep).join('/') || '/', name),
    });
  })
);

export default router;
