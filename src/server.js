'use strict';

const path = require('path');
const express = require('express');
const config = require('./config');
const { pool, initDb, closeDb } = require('./db');
const {
  seedRoleKeyIfEmpty,
  seedAdminKeyIfConfigured,
  adminSharesAuthKeyHash,
  verifyRoleKey,
  replaceRoleKey
} = require('./auth');
const { validateCredential } = require('./credential-policy');
const { SlidingWindow, FailureGate } = require('./rate-limit');
const links = require('./links');
const pages = require('./pages');

const createLimiter = new SlidingWindow(config.rate.createPerHour, 60 * 60 * 1000);
const authFailGate = new FailureGate(config.rate.authFailLimit, config.rate.authFailWindowMs);
const adminFailGate = new FailureGate(config.rate.authFailLimit, config.rate.authFailWindowMs);
const missGate = new FailureGate(config.rate.missLimit, config.rate.missWindowMs);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy);
app.set('strict routing', true);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; " +
    "script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
    "connect-src 'self'; form-action 'self'"
  );
  next();
});

function clientIp(req) {
  return req.ip || (req.socket && req.socket.remoteAddress) || '';
}

function buildShortUrl(req, code) {
  const fallbackHost = req.get('host') || ('127.0.0.1:' + config.port);
  const base = config.publicBaseUrl || `${req.protocol}://${fallbackHost}${config.basePath}`;
  return `${base.replace(/\/+$/, '')}/${encodeURIComponent(code)}`;
}

function sendApiError(res, status, code, message) {
  res.status(status).json({ error: { code, message } });
}

function readNewCredential(body, label) {
  const key = body && typeof body.key === 'string' ? body.key.trim() : '';
  const error = validateCredential(key, label);
  if (error) return { error };
  return { key };
}

function sendRateLimit(res, retryAfterMs, baseMessage) {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  res.set('Retry-After', String(seconds));
  return sendApiError(res, 429, 'RATE_LIMITED', `${baseMessage}，请约 ${minutes} 分钟后重试`);
}

function sendHtml(res, status, html) {
  res.status(status);
  res.set('Cache-Control', 'no-store');
  res.type('html').send(html);
}

function renderErrorPage(res, status, title, desc) {
  return sendHtml(res, status, pages.renderError({ title, desc }));
}

function readError(status) {
  if (status === 'expired') {
    return { status: 410, title: '短链已过期', desc: '这条短链已超过有效期，无法再打开。' };
  }
  if (status === 'exhausted') {
    return { status: 410, title: '次数已用完', desc: '这条短链的可读次数已经用尽。' };
  }
  return { status: 404, title: '短码不存在', desc: '可能从未生成、已被删除，或链接输入有误。' };
}

if (config.basePath) {
  app.get('/', (req, res) => res.redirect(302, config.basePath + '/'));
  app.get(config.basePath, (req, res) => res.redirect(308, config.basePath + '/'));
}

const router = express.Router({ strict: true });
app.use(config.basePath || '/', router);

router.use('/assets', express.static(path.join(__dirname, '..', 'public', 'assets'), {
  index: false,
  etag: true,
  maxAge: config.isProd ? '1h' : 0,
  fallthrough: true
}));

router.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
router.use('/api', express.json({ limit: '128kb' }));

router.get('/', (req, res) => {
  sendHtml(res, 200, pages.renderIndex({ maxLen: config.maxContentLength }));
});

router.get('/admin', (req, res) => {
  res.redirect(308, config.basePath + '/admin/');
});
router.get('/admin/', (req, res) => {
  sendHtml(res, 200, pages.renderAdmin());
});

router.get('/result/:code', async (req, res, next) => {
  try {
    const code = links.normalizeCode(req.params.code);
    if (!code) {
      return renderErrorPage(res, 404, '短码不存在', '短码应为 4–8 位字母或数字，请检查链接是否完整。');
    }
    const meta = await links.getMetaByCode(code);
    if (meta.status !== 'active') {
      const info = readError(meta.status);
      return renderErrorPage(res, info.status, info.title, info.desc);
    }
    const html = await pages.renderResult({
      link: meta.link,
      shortUrl: buildShortUrl(req, code)
    });
    return sendHtml(res, 200, html);
  } catch (err) {
    return next(err);
  }
});

async function requireAdmin(req, res, next) {
  try {
    const ip = clientIp(req);
    const gate = adminFailGate.check(ip);
    if (!gate.allowed) {
      return sendRateLimit(res, gate.retryAfterMs, '尝试次数过多');
    }
    const key = req.get('x-auth-key') || '';
    if (!key) {
      adminFailGate.fail(ip);
      return sendApiError(res, 401, 'UNAUTHORIZED', '请输入管理密码');
    }
    if (key.length > 128) {
      adminFailGate.fail(ip);
      return sendApiError(res, 401, 'UNAUTHORIZED', '管理密码不正确');
    }
    const ok = await verifyRoleKey('admin', key);
    if (!ok) {
      adminFailGate.fail(ip);
      return sendApiError(res, 401, 'UNAUTHORIZED', '管理密码不正确');
    }
    adminFailGate.reset(ip);
    return next();
  } catch (err) {
    return next(err);
  }
}

router.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, now: Date.now() });
  } catch (err) {
    res.status(503).json({ ok: false });
  }
});

router.post('/api/links', async (req, res, next) => {
  try {
    const ip = clientIp(req);
    const gate = authFailGate.check(ip);
    if (!gate.allowed) {
      return sendRateLimit(res, gate.retryAfterMs, '尝试次数过多');
    }
    const body = req.body || {};
    const key = typeof body.key === 'string' ? body.key : '';
    if (!key) {
      authFailGate.fail(ip);
      return sendApiError(res, 401, 'UNAUTHORIZED', '请输入授权指令');
    }
    if (key.length > 128) {
      authFailGate.fail(ip);
      return sendApiError(res, 401, 'UNAUTHORIZED', '授权指令不正确');
    }
    const ok = await verifyRoleKey('auth', key);
    if (!ok) {
      authFailGate.fail(ip);
      return sendApiError(res, 401, 'UNAUTHORIZED', '授权指令不正确');
    }
    authFailGate.reset(ip);

    const quota = createLimiter.check(ip);
    if (!quota.allowed) {
      return sendRateLimit(res, quota.retryAfterMs, '生成过于频繁');
    }

    const link = await links.createLink({
      content: body.content,
      ttlHours: body.ttlHours,
      maxReads: body.maxReads,
      customCode: body.customCode
    });
    createLimiter.hit(ip);

    console.log(
      `[create] ${link.code} type=${link.contentType} ` +
      `expires=${link.expiresAt ? new Date(link.expiresAt).toISOString() : 'never'} ` +
      `reads=${link.maxReads === null ? 'unlimited' : link.maxReads}`
    );

    res.status(201).json({
      code: link.code,
      shortUrl: buildShortUrl(req, link.code),
      contentType: link.contentType,
      createdAt: link.createdAt,
      expiresAt: link.expiresAt,
      maxReads: link.maxReads,
      remainingReads: link.remainingReads
    });
  } catch (err) {
    if (err && (err.name === 'LinkError' || err.name === 'InputError')) {
      return sendApiError(res, err.status || 400, err.code || 'INVALID_INPUT', err.message);
    }
    return next(err);
  }
});

router.get('/api/admin/stats', requireAdmin, async (req, res, next) => {
  try {
    res.json(await links.stats());
  } catch (err) {
    next(err);
  }
});

router.get('/api/admin/links', requireAdmin, async (req, res, next) => {
  try {
    const data = await links.listLinks({
      q: req.query.q,
      page: req.query.page,
      pageSize: req.query.pageSize
    });
    res.json(data);
  } catch (err) {
    next(err);
  }
});

router.get('/api/admin/links/:code', requireAdmin, async (req, res, next) => {
  try {
    const detail = await links.getLinkDetail(req.params.code);
    if (!detail) return sendApiError(res, 404, 'NOT_FOUND', '短码不存在');
    res.json({
      link: {
        code: detail.code,
        contentType: detail.contentType,
        content: detail.content,
        createdAt: detail.createdAt,
        expiresAt: detail.expiresAt,
        maxReads: detail.maxReads,
        remainingReads: detail.remainingReads,
        totalReads: detail.totalReads,
        lastReadAt: detail.lastReadAt,
        status: detail.status
      }
    });
  } catch (err) {
    next(err);
  }
});

router.post('/api/admin/links/:code/invalidate', requireAdmin, async (req, res, next) => {
  try {
    const ok = await links.invalidateCode(req.params.code);
    if (!ok) return sendApiError(res, 404, 'NOT_FOUND', '短码不存在');
    console.log(`[admin] invalidate ${req.params.code.toUpperCase()}`);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.delete('/api/admin/links/:code', requireAdmin, async (req, res, next) => {
  try {
    const ok = await links.deleteCode(req.params.code);
    if (!ok) return sendApiError(res, 404, 'NOT_FOUND', '短码不存在');
    console.log(`[admin] delete ${req.params.code.toUpperCase()}`);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.get('/api/admin/reads', requireAdmin, async (req, res, next) => {
  try {
    res.json({ items: await links.recentReads(req.query.limit) });
  } catch (err) {
    next(err);
  }
});

async function resetCredential(req, res, next, role, label) {
  try {
    const parsed = readNewCredential(req.body, label);
    if (parsed.error) return sendApiError(res, 400, 'INVALID_KEY', parsed.error);
    await replaceRoleKey(role, parsed.key);
    console.log(`[admin] update ${role} credential`);
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
}

router.post('/api/admin/keys/auth', requireAdmin, (req, res, next) => {
  resetCredential(req, res, next, 'auth', '授权指令');
});

router.post('/api/admin/keys/admin', requireAdmin, (req, res, next) => {
  resetCredential(req, res, next, 'admin', '管理密码');
});

router.use('/api', (req, res) => {
  sendApiError(res, 404, 'NOT_FOUND', '接口不存在');
});

router.get('/:code', async (req, res, next) => {
  try {
    if (req.method !== 'GET') {
      res.set('Allow', 'GET');
      return res.status(405).end();
    }
    const code = links.normalizeCode(req.params.code);
    if (!code) return next();

    const ip = clientIp(req);
    const gate = missGate.check(ip);
    if (!gate.allowed) {
      res.set('Retry-After', String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))));
      return renderErrorPage(res, 429, '请求过于频繁', '短码查找尝试次数过多，请稍后再试。');
    }

    const result = await links.consumeByCode(code);
    if (result.status !== 'active') {
      missGate.fail(ip);
      const info = readError(result.status);
      return renderErrorPage(res, info.status, info.title, info.desc);
    }

    await links.logRead(result.link, ip, req.get('user-agent'));

    if (result.link.contentType === 'url') {
      res.set('Cache-Control', 'no-store');
      return res.redirect(302, result.link.content);
    }

    return sendHtml(res, 200, pages.renderText({ link: result.link }));
  } catch (err) {
    return next(err);
  }
});

router.use((req, res) => {
  renderErrorPage(res, 404, '页面不存在', '你访问的页面不存在或已经被移动。');
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const pathOnly = String(req.originalUrl || '').split('?')[0];
  const isApi = /\/api(\/|$)/.test(pathOnly);

  if (err && (err.type === 'entity.parse.failed' || err.type === 'entity.too.large')) {
    const status = err.type === 'entity.too.large' ? 413 : 400;
    const message = status === 413 ? '请求内容过大' : '请求格式不正确';
    if (isApi) return sendApiError(res, status, 'BAD_REQUEST', message);
    return renderErrorPage(res, status, '请求无法处理', message);
  }

  const status = Number.isInteger(err && err.status) && err.status >= 400 && err.status < 600
    ? err.status
    : 500;
  if (status >= 500) {
    console.error('[error]', req.method, pathOnly, err && err.stack ? err.stack : err);
  }
  const message = status >= 500 ? '服务器开小差了，请稍后重试' : (err.message || '请求无法处理');
  if (isApi) return sendApiError(res, status, 'INTERNAL_ERROR', message);
  return renderErrorPage(res, status, '出了点问题', message);
});

async function start() {
  await initDb();
  const seededAuth = await seedRoleKeyIfEmpty('auth', config.defaultAuthKey);
  if (seededAuth) {
    console.warn('[auth] 授权指令为空，已写入 DEFAULT_AUTH_KEY，请在管理页或执行 npm run set-key 修改');
  }
  const seededAdmin = await seedAdminKeyIfConfigured(config.defaultAdminKey);
  if (seededAdmin === 'config') {
    console.warn('[auth] 已使用 DEFAULT_ADMIN_KEY 创建管理密码');
  } else if (seededAdmin === 'uninitialized') {
    console.warn('[auth] 管理密码尚未初始化，请执行 npm run set-admin-key -- --generate（或设置 DEFAULT_ADMIN_KEY）');
  }
  if (await adminSharesAuthKeyHash()) {
    console.warn('[auth] 检测到管理密码与授权指令相同，请立即在管理页或命令行修改其中一个');
  }

  links.cleanup().catch((err) => console.error('[cleanup] 失败:', err.message));
  const cleanupTimer = setInterval(() => {
    links.cleanup().catch((err) => console.error('[cleanup] 失败:', err.message));
  }, 6 * 60 * 60 * 1000);
  if (cleanupTimer.unref) cleanupTimer.unref();

  const server = app.listen(config.port, () => {
    const pathLabel = config.basePath || '/';
    console.log(`[server] 心的链接已启动：http://127.0.0.1:${config.port}${pathLabel}/`);
    console.log(`[server] 管理页：http://127.0.0.1:${config.port}${pathLabel}/admin/`);
  });

  let shuttingDown = false;
  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[server] 收到 ${signal}，正在关闭…`);
    clearInterval(cleanupTimer);
    const force = setTimeout(() => process.exit(0), 8000);
    if (force.unref) force.unref();
    server.close(async () => {
      try {
        await closeDb();
      } catch (err) {
        console.error('[server] 关闭数据库失败:', err.message);
      }
      process.exit(0);
    });
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

start().catch(async (err) => {
  console.error('[server] 启动失败:', err);
  try { await closeDb(); } catch (e) { /* 忽略 */ }
  process.exit(1);
});