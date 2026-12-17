'use strict';

const { pool } = require('./db');
const config = require('./config');
const { generateCode, normalizeCode } = require('./codes');
const { normalizeContent } = require('./content');

class LinkError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'LinkError';
    this.code = code;
    this.status = status || 400;
  }
}

function num(value) {
  return value === null || value === undefined ? null : Number(value);
}

function toIntOption(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return NaN;
}

function normalizeTtlHours(value) {
  if (value === undefined || value === null || value === '') return config.defaultTtlHours;
  const n = toIntOption(value);
  if (!Number.isInteger(n) || n < 0 || n > 8760) {
    throw new LinkError('INVALID_TTL', '有效期必须为 0 ~ 8760 小时（0 表示永久）', 400);
  }
  return n;
}

function normalizeMaxReads(value) {
  if (value === undefined || value === null || value === '') return config.defaultMaxReads;
  const n = toIntOption(value);
  if (!Number.isInteger(n) || n < 0 || n > 1000000) {
    throw new LinkError('INVALID_READS', '可读次数必须为 0 ~ 1000000（0 表示不限）', 400);
  }
  return n;
}

function mapLink(row) {
  return {
    id: num(row.id),
    code: row.code,
    content: row.content,
    contentType: row.content_type,
    createdAt: num(row.created_at),
    expiresAt: num(row.expires_at),
    maxReads: num(row.max_reads),
    remainingReads: num(row.remaining_reads),
    totalReads: num(row.total_reads),
    lastReadAt: num(row.last_read_at)
  };
}

function statusOf(link, now) {
  if (!link) return 'not_found';
  if (link.expiresAt !== null && link.expiresAt <= now) return 'expired';
  if (link.remainingReads !== null && link.remainingReads <= 0) return 'exhausted';
  return 'active';
}

async function createLink(input) {
  const normalized = normalizeContent(input.content, config.maxContentLength);
  const ttlHours = normalizeTtlHours(input.ttlHours);
  const maxReads = normalizeMaxReads(input.maxReads);
  const createdAt = Date.now();
  const expiresAt = ttlHours > 0 ? createdAt + ttlHours * 3600 * 1000 : null;
  const maxReadsValue = maxReads > 0 ? maxReads : null;
  const remainingReads = maxReads > 0 ? maxReads : null;
  const customRaw = input.customCode;
  const hasCustom = customRaw !== undefined && customRaw !== null && String(customRaw).trim() !== '';

  const insert = async (code) => {
    await pool.execute(
      `INSERT INTO short_links
        (code, content, content_type, created_at, expires_at, max_reads, remaining_reads, total_reads)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
      [code, normalized.content, normalized.contentType, createdAt, expiresAt, maxReadsValue, remainingReads]
    );
    return {
      code,
      contentType: normalized.contentType,
      createdAt,
      expiresAt,
      maxReads: maxReadsValue,
      remainingReads,
      totalReads: 0,
      lastReadAt: null
    };
  };

  if (hasCustom) {
    const code = normalizeCode(String(customRaw));
    if (!code || code.length !== config.codeLength) {
      throw new LinkError('INVALID_CODE', `自定义短码需为 ${config.codeLength} 位字母或数字`, 400);
    }
    try {
      return await insert(code);
    } catch (err) {
      if (err && err.code === 'ER_DUP_ENTRY') {
        throw new LinkError('CODE_TAKEN', '该短码已被占用，请换一个', 409);
      }
      throw err;
    }
  }

  for (let attempt = 0; attempt < 12; attempt++) {
    const code = generateCode(config.codeLength);
    try {
      return await insert(code);
    } catch (err) {
      if (err && err.code === 'ER_DUP_ENTRY') continue;
      throw err;
    }
  }
  throw new LinkError('CODE_EXHAUSTED', '短码空间暂时不可用，请稍后重试', 503);
}

async function getMetaByCode(codeRaw) {
  const code = normalizeCode(codeRaw);
  if (!code) return { status: 'not_found' };
  const [rows] = await pool.execute(
    `SELECT id, code, content_type, created_at, expires_at, max_reads,
            remaining_reads, total_reads, last_read_at
       FROM short_links WHERE code = ?`,
    [code]
  );
  if (!rows.length) return { status: 'not_found' };
  const link = mapLink(rows[0]);
  return { status: statusOf(link, Date.now()), link };
}

async function consumeByCode(codeRaw) {
  const code = normalizeCode(codeRaw);
  if (!code) return { status: 'not_found' };

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute(
      `SELECT id, code, content, content_type, created_at, expires_at, max_reads,
              remaining_reads, total_reads, last_read_at
         FROM short_links WHERE code = ? FOR UPDATE`,
      [code]
    );
    if (!rows.length) {
      await conn.rollback();
      return { status: 'not_found' };
    }

    const link = mapLink(rows[0]);
    const now = Date.now();
    const status = statusOf(link, now);
    if (status !== 'active') {
      await conn.rollback();
      return { status, link };
    }

    const nextRemaining = link.remainingReads === null ? null : link.remainingReads - 1;
    await conn.execute(
      `UPDATE short_links
          SET remaining_reads = ?, total_reads = total_reads + 1, last_read_at = ?
        WHERE id = ?`,
      [nextRemaining, now, link.id]
    );
    await conn.commit();

    return {
      status: 'active',
      link: {
        ...link,
        remainingReads: nextRemaining,
        totalReads: link.totalReads + 1,
        lastReadAt: now
      }
    };
  } catch (err) {
    try { await conn.rollback(); } catch (e) { /* 忽略 */ }
    throw err;
  } finally {
    conn.release();
  }
}

async function logRead(link, ip, ua) {
  try {
    await pool.execute(
      `INSERT INTO link_reads (link_id, code, content_type, read_at, ip, ua)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        link.id === undefined ? null : link.id,
        link.code,
        link.contentType,
        Date.now(),
        String(ip || '').slice(0, 45),
        String(ua || '').slice(0, 255)
      ]
    );
  } catch (err) {
    console.error('[reads] 访问记录写入失败:', err.message);
  }
}

function clampPage(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) return fallback;
  return n > max ? max : n;
}

async function listLinks(options) {
  const page = clampPage(options && options.page, 1, 1, 1000000);
  const pageSize = clampPage(options && options.pageSize, 20, 1, 50);
  const q = String((options && options.q) || '').trim().slice(0, 100);
  const offset = (page - 1) * pageSize;
  const where = q ? 'WHERE code LIKE ? OR content LIKE ?' : '';
  const params = q ? [`%${q.toUpperCase()}%`, `%${q}%`] : [];

  const [countRows] = await pool.execute(
    `SELECT COUNT(*) AS total FROM short_links ${where}`,
    params
  );
  const total = Number(countRows[0].total);

  const [rows] = await pool.execute(
    `SELECT id, code, content, content_type, created_at, expires_at, max_reads,
            remaining_reads, total_reads, last_read_at
       FROM short_links
       ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT ${pageSize} OFFSET ${offset}`,
    params
  );

  const now = Date.now();
  const items = rows.map((row) => {
    const link = mapLink(row);
    const preview = String(link.content || '').replace(/\s+/g, ' ').trim();
    return {
      code: link.code,
      contentType: link.contentType,
      preview: Array.from(preview).slice(0, 120).join('') + (preview.length > 120 ? '…' : ''),
      createdAt: link.createdAt,
      expiresAt: link.expiresAt,
      maxReads: link.maxReads,
      remainingReads: link.remainingReads,
      totalReads: link.totalReads,
      lastReadAt: link.lastReadAt,
      status: statusOf(link, now)
    };
  });

  return {
    total,
    page,
    pageSize,
    pages: Math.max(1, Math.ceil(total / pageSize)),
    items
  };
}

async function getLinkDetail(codeRaw) {
  const meta = await getMetaByCode(codeRaw);
  if (meta.status === 'not_found') return null;
  const [rows] = await pool.execute(
    `SELECT id, code, content, content_type, created_at, expires_at, max_reads,
            remaining_reads, total_reads, last_read_at
       FROM short_links WHERE code = ?`,
    [meta.link.code]
  );
  if (!rows.length) return null;
  const link = mapLink(rows[0]);
  return { ...link, status: statusOf(link, Date.now()) };
}

async function recentReads(limitValue) {
  const limit = clampPage(limitValue, 30, 1, 100);
  const [rows] = await pool.execute(
    `SELECT code, content_type, read_at, ip, ua
       FROM link_reads
       ORDER BY read_at DESC, id DESC
       LIMIT ${limit}`
  );
  return rows.map((row) => ({
    code: row.code,
    contentType: row.content_type,
    readAt: num(row.read_at),
    ip: row.ip,
    ua: row.ua
  }));
}

async function stats() {
  const now = Date.now();
  const [rows] = await pool.execute(
    `SELECT
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN (expires_at IS NULL OR expires_at > ?)
                            AND (remaining_reads IS NULL OR remaining_reads > 0)
                          THEN 1 ELSE 0 END), 0) AS active,
        COALESCE(SUM(CASE WHEN expires_at IS NOT NULL AND expires_at <= ?
                          THEN 1 ELSE 0 END), 0) AS expired,
        COALESCE(SUM(CASE WHEN remaining_reads IS NOT NULL AND remaining_reads <= 0
                          THEN 1 ELSE 0 END), 0) AS exhausted,
        COALESCE(SUM(total_reads), 0) AS total_reads
       FROM short_links`,
    [now, now]
  );
  const row = rows[0];
  return {
    total: Number(row.total),
    active: Number(row.active),
    expired: Number(row.expired),
    exhausted: Number(row.exhausted),
    totalReads: Number(row.total_reads)
  };
}

async function invalidateCode(codeRaw) {
  const code = normalizeCode(codeRaw);
  if (!code) return false;
  const [result] = await pool.execute(
    'UPDATE short_links SET expires_at = ?, remaining_reads = 0 WHERE code = ?',
    [Date.now(), code]
  );
  return result.affectedRows > 0;
}

async function deleteCode(codeRaw) {
  const code = normalizeCode(codeRaw);
  if (!code) return false;
  const [result] = await pool.execute('DELETE FROM short_links WHERE code = ?', [code]);
  return result.affectedRows > 0;
}

async function cleanup() {
  const now = Date.now();
  const expiredCutoff = now - 7 * 24 * 3600 * 1000;
  const exhaustedCutoff = now - 30 * 24 * 3600 * 1000;
  const readsCutoff = now - 90 * 24 * 3600 * 1000;

  const [expired] = await pool.execute(
    `DELETE FROM short_links
      WHERE expires_at IS NOT NULL AND expires_at < ?
      LIMIT 500`,
    [expiredCutoff]
  );
  const [exhausted] = await pool.execute(
    `DELETE FROM short_links
      WHERE remaining_reads IS NOT NULL AND remaining_reads <= 0 AND created_at < ?
      LIMIT 500`,
    [exhaustedCutoff]
  );
  const [reads] = await pool.execute(
    'DELETE FROM link_reads WHERE read_at < ? LIMIT 1000',
    [readsCutoff]
  );
  const removed = expired.affectedRows + exhausted.affectedRows;
  if (removed || reads.affectedRows) {
    console.log(`[cleanup] 清理短码 ${removed} 条，访问记录 ${reads.affectedRows} 条`);
  }
}

module.exports = {
  LinkError,
  createLink,
  getMetaByCode,
  consumeByCode,
  logRead,
  listLinks,
  getLinkDetail,
  recentReads,
  stats,
  invalidateCode,
  deleteCode,
  cleanup,
  statusOf,
  normalizeCode
};