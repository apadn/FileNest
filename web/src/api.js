const TOKEN_KEY = 'filenest.token';
const USER_KEY = 'filenest.user';

let token = null;
try {
  token = localStorage.getItem(TOKEN_KEY);
} catch {
  token = null;
}

let onUnauthorized = null;
export function setUnauthorizedHandler(fn) {
  onUnauthorized = fn;
}

export function getToken() {
  return token;
}

export function setToken(value) {
  token = value;
  try {
    if (value) localStorage.setItem(TOKEN_KEY, value);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* 隐私模式下忽略 */
  }
}

export function cachedUser() {
  try {
    return JSON.parse(localStorage.getItem(USER_KEY) || 'null');
  } catch {
    return null;
  }
}

export function setCachedUser(user) {
  try {
    if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
    else localStorage.removeItem(USER_KEY);
  } catch {
    /* ignore */
  }
}

export class ApiError extends Error {
  constructor(message, status, payload) {
    super(message);
    this.status = status;
    this.payload = payload;
  }
}

async function request(path, { method = 'GET', body, signal, raw } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;

  let response;
  try {
    response = await fetch(path, {
      method,
      headers,
      signal,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new ApiError('无法连接服务器，请检查网络', 0, null);
  }

  if (response.status === 401) {
    const payload = await response.json().catch(() => ({}));
    if (onUnauthorized && token && !payload.need2fa) onUnauthorized();
    throw new ApiError(payload.error || '登录已失效', 401, payload);
  }

  if (raw) return response;

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(payload.error || `请求失败 (${response.status})`, response.status, payload);
  return payload;
}

const q = (path) => `?path=${encodeURIComponent(path)}`;

export const api = {
  /* 认证 */
  config: () => request('/api/auth/config'),
  login: (username, password, code) =>
    request('/api/auth/login', { method: 'POST', body: { username, password, code } }),
  register: (username, password) =>
    request('/api/auth/register', { method: 'POST', body: { username, password } }),
  me: () => request('/api/auth/me'),
  changePassword: (currentPassword, newPassword) =>
    request('/api/auth/password', { method: 'POST', body: { currentPassword, newPassword } }),
  changeUsername: async (username, password) => {
    const data = await request('/api/auth/username', { method: 'POST', body: { username, password } });
    if (data?.token) setToken(data.token);
    return data;
  },
  setup2fa: () => request('/api/auth/2fa/setup', { method: 'POST' }),
  enable2fa: (code) => request('/api/auth/2fa/enable', { method: 'POST', body: { code } }),
  disable2fa: (payload) => request('/api/auth/2fa/disable', { method: 'POST', body: payload }),

  /* 文件 */
  list: (path) => request(`/api/files/list${q(path)}`),
  entry: (path) => request(`/api/files/entry${q(path)}`),
  mkdir: (path, name) => request('/api/files/mkdir', { method: 'POST', body: { path, name } }),
  rename: (path, name) => request('/api/files/rename', { method: 'POST', body: { path, name } }),
  remove: (paths) => request('/api/files/delete', { method: 'POST', body: { paths } }),
  move: (from, to) => request('/api/files/move', { method: 'POST', body: { from, to } }),
  copy: (from, to) => request('/api/files/copy', { method: 'POST', body: { from, to } }),
  search: (path, keyword, { global = false, signal } = {}) =>
    request(
      `/api/files/search${q(global ? '/' : path)}&q=${encodeURIComponent(keyword)}${global ? '&scope=global' : ''}`,
      { signal }
    ),
  storage: () => request('/api/files/storage'),
  text: (path) => request(`/api/files/text${q(path)}`),

  /* 压缩（服务端执行） */
  extract: (path, sameFolder = false) =>
    request('/api/files/archive/extract', { method: 'POST', body: { path, sameFolder } }),
  compress: (paths, { path, name } = {}) =>
    request('/api/files/archive/compress', { method: 'POST', body: { paths, path, name } }),

  /* 任务 */
  tasks: () => request('/api/tasks'),
  cancelTask: (id) => request(`/api/tasks/${id}/cancel`, { method: 'POST' }),
};

function withToken(url) {
  if (!token) return url;
  return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
}

export const urls = {
  download: (path) => withToken(`/api/files/download${q(path)}`),
  raw: (path) => withToken(`/api/files/raw${q(path)}`),
  /* 整目录（或选中多项）打包下载 */
  zip: (paths) => {
    const list = Array.isArray(paths) ? paths : [paths];
    const query = list.map((p) => `path=${encodeURIComponent(p)}`).join('&');
    return withToken(`/api/files/download/zip?${query}`);
  },
};

/* ------------------------------------------------------------------ */
/* 上传                                                                */
/* ------------------------------------------------------------------ */

/*
 * 单个请求装多少：文件数与体积双阈值。
 * 整目录上传动辄上万个文件，一次 FormData 塞进去会超时、易断、失败后整批重来，
 * 因此按批次串行发送，进度对外仍表现为「一个任务」。
 */
const BATCH_FILES = 200;
const BATCH_BYTES = 256 * 1024 * 1024;
const DIR_CHUNK = 500;

/** 单批次上传（XHR 才能拿到上传进度） */
function postBatch(dirPath, { files = [], dirs = [] }, { onProgress, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ApiError('上传已取消', 0, null));
      return;
    }
    const xhr = new XMLHttpRequest();
    const form = new FormData();
    for (const item of files) {
      form.append('files', item.file, item.file.name);
      // names 传入相对路径：服务端据此还原整棵目录树
      form.append('names', item.rel || item.file.name);
    }
    if (dirs.length) form.append('dirs', JSON.stringify(dirs));

    xhr.open('POST', `/api/files/upload${q(dirPath)}`);
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);

    if (onProgress) {
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) onProgress(event.loaded, event.total);
      };
    }
    xhr.onload = () => {
      let payload = {};
      try {
        payload = JSON.parse(xhr.responseText);
      } catch {
        payload = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(payload);
      else reject(new ApiError(payload.error || `上传失败 (${xhr.status})`, xhr.status, payload));
    };
    xhr.onerror = () => reject(new ApiError('上传中断，请检查网络', 0, null));
    xhr.onabort = () => reject(new ApiError('上传已取消', 0, null));

    const onAbort = () => xhr.abort();
    signal?.addEventListener('abort', onAbort);
    xhr.onloadend = () => signal?.removeEventListener('abort', onAbort);

    xhr.send(form);
  });
}

/**
 * 上传一批文件 + 目录结构（整文件夹上传走这里）。
 * @param {string} dirPath 目标目录
 * @param {{files: Array<{file: File, rel: string}>, dirs: string[]}} tree
 *        dirs 是空文件夹的相对路径（浏览器不会为空目录生成 File）
 * @param {{onProgress?: (loaded: number, total: number) => void, signal?: AbortSignal}} options
 */
export async function uploadTree(dirPath, { files = [], dirs = [] }, { onProgress, signal } = {}) {
  const totalBytes = files.reduce((sum, item) => sum + (item.file.size || 0), 0);
  let doneBytes = 0;
  const emit = (loaded) => onProgress?.(Math.min(totalBytes, doneBytes + loaded), totalBytes);

  // 先建目录：空文件夹也能被还原（分批发送，避免一次塞进上千条字段）
  for (let i = 0; i < dirs.length; i += DIR_CHUNK) {
    await postBatch(dirPath, { dirs: dirs.slice(i, i + DIR_CHUNK) }, { signal });
  }

  const batches = [];
  let current = { files: [], bytes: 0 };
  for (const item of files) {
    const size = item.file.size || 0;
    if (current.files.length > 0 && (current.files.length >= BATCH_FILES || current.bytes + size > BATCH_BYTES)) {
      batches.push(current);
      current = { files: [], bytes: 0 };
    }
    current.files.push(item);
    current.bytes += size;
  }
  if (current.files.length > 0) batches.push(current);

  const saved = [];
  for (const batch of batches) {
    const payload = await postBatch(dirPath, { files: batch.files }, {
      signal,
      onProgress: (loaded) => emit(loaded),
    });
    doneBytes += batch.bytes;
    emit(0);
    if (Array.isArray(payload?.files)) saved.push(...payload.files);
  }

  return { files: saved };
}

