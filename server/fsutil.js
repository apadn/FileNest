import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';

/** 把任意用户输入规范成 posix 风格相对路径，永远以 / 开头 */
export function normalizeRel(input) {
  let rel = String(input ?? '/').replace(/\\/g, '/').replace(/\0/g, '');
  const parts = rel.split('/').filter((p) => p && p !== '.');
  const stack = [];
  for (const part of parts) {
    if (part === '..') {
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  return '/' + stack.join('/');
}

/** 相对路径 → 绝对路径，越界直接抛 403 */
export function safeJoin(root, input) {
  const rel = normalizeRel(input);
  const abs = path.resolve(root, '.' + rel);
  const rootAbs = path.resolve(root);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) {
    throw Object.assign(new Error('路径越界'), { status: 403 });
  }
  return { abs, rel };
}

/** 清理用户提交的文件名 */
export function sanitizeName(name) {
  const base = path.basename(String(name || '').replace(/\\/g, '/')).replace(/\0/g, '').trim();
  if (!base || base === '.' || base === '..') {
    throw Object.assign(new Error('非法文件名'), { status: 400 });
  }
  return base.replace(/[/]/g, '_').slice(0, 255);
}

const IMAGE = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'svg', 'ico', 'heic', 'heif']);
const VIDEO = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'ogv', 'avi']);
const AUDIO = new Set(['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'opus', 'wma']);
const TEXT = new Set(['txt', 'md', 'markdown', 'log', 'csv', 'tsv', 'ini', 'conf', 'cfg', 'env', 'properties', 'gitignore']);
const CODE = new Set([
  'json', 'yaml', 'yml', 'xml', 'toml', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'py', 'go', 'rs', 'java', 'kt',
  'c', 'h', 'cpp', 'hpp', 'cs', 'rb', 'php', 'swift', 'sh', 'bash', 'zsh', 'sql', 'css', 'scss', 'less', 'html', 'vue', 'svelte', 'dockerfile',
]);
const ARCHIVE = new Set(['zip', 'tar', 'gz', 'tgz', 'bz2', 'tbz2', 'xz', 'txz', '7z', 'rar']);
const DOC = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'pages', 'numbers', 'key', 'odt', 'ods']);

export function extOf(name) {
  const base = String(name).toLowerCase();
  if (base.endsWith('.tar.gz')) return 'tgz';
  if (base.endsWith('.tar.bz2')) return 'tbz2';
  if (base.endsWith('.tar.xz')) return 'txz';
  const idx = base.lastIndexOf('.');
  return idx > 0 ? base.slice(idx + 1) : '';
}

export function kindOf(name, isDir) {
  if (isDir) return 'folder';
  const ext = extOf(name);
  if (IMAGE.has(ext)) return 'image';
  if (VIDEO.has(ext)) return 'video';
  if (AUDIO.has(ext)) return 'audio';
  if (DOC.has(ext)) return 'doc';
  if (ext === 'pdf') return 'pdf';
  if (ARCHIVE.has(ext)) return 'archive';
  if (CODE.has(ext)) return 'code';
  if (TEXT.has(ext)) return 'text';
  return 'file';
}

/** 支持的解压格式：zip / tar / tar.gz / tgz */
export function archiveFormat(name) {
  const ext = extOf(name);
  if (ext === 'zip') return 'zip';
  if (ext === 'tgz' || ext === 'tar.gz' || ext === 'gz') return 'tgz';
  if (ext === 'tar') return 'tar';
  return null;
}

/** 同名冲突时自动追加 (1) (2)… */
export async function uniquePath(dirAbs, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = name;
  let i = 1;
  for (;;) {
    const abs = path.join(dirAbs, candidate);
    try {
      await fsp.lstat(abs);
      candidate = `${stem} (${i++})${ext}`;
      if (i > 500) throw Object.assign(new Error('目标目录存在过多同名文件'), { status: 409 });
    } catch (err) {
      if (err.code === 'ENOENT') return { abs, name: candidate };
      throw err;
    }
  }
}

export async function dirSize(abs) {
  let total = 0;
  let entries = 0;
  const stack = [abs];
  while (stack.length) {
    const current = stack.pop();
    let list = [];
    try {
      list = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of list) {
      const p = path.join(current, item.name);
      if (item.isDirectory()) stack.push(p);
      else if (item.isFile()) {
        try {
          total += (await fsp.lstat(p)).size;
          entries += 1;
        } catch {
          /* ignore */
        }
      }
    }
    if (entries > 200000) break;
  }
  return { bytes: total, files: entries };
}

export function humanSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let value = n / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value >= 10 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

export async function toEntry(dirAbs, relDir, dirent) {
  const abs = path.join(dirAbs, dirent.name);
  let stat = null;
  try {
    stat = await fsp.lstat(abs);
  } catch {
    return null;
  }
  const isDir = stat.isDirectory();
  return {
    name: dirent.name,
    path: path.posix.join(relDir, dirent.name),
    isDir,
    size: isDir ? 0 : stat.size,
    mtime: stat.mtimeMs,
    kind: kindOf(dirent.name, isDir),
    isLink: stat.isSymbolicLink(),
    ext: isDir ? '' : extOf(dirent.name),
    archive: isDir ? null : archiveFormat(dirent.name),
  };
}

export function fileExists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}
