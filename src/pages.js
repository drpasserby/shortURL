'use strict';

const fs = require('fs');
const path = require('path');
const config = require('./config');
const { MIN_CODE_LENGTH, MAX_CODE_LENGTH } = require('./codes');

let QRCode = null;
try {
  QRCode = require('qrcode');
} catch (e) {
  console.warn('[pages] 未安装 qrcode，结果页将不显示二维码');
}

const viewsDir = path.join(__dirname, '..', 'views');
const templates = {};

function loadTemplate(name) {
  if (!templates[name]) {
    templates[name] = fs.readFileSync(path.join(viewsDir, name), 'utf8');
  }
  return templates[name];
}

function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&#39;';
      default: return ch;
    }
  });
}

let formatter;
try {
  formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: config.timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
} catch (e) {
  formatter = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
}

function formatTs(ts) {
  const parts = formatter.formatToParts(new Date(Number(ts)));
  const map = {};
  for (const part of parts) map[part.type] = part.value;
  return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second}`;
}

function expiryHtml(link) {
  if (link.expiresAt === null) return '永久有效';
  return `有效期至 <time data-ts="${link.expiresAt}">${escapeHtml(formatTs(link.expiresAt))}</time>`;
}

function readsHtml(link, remainingOverride) {
  const remaining = remainingOverride === undefined ? link.remainingReads : remainingOverride;
  if (remaining === null) return '不限次数';
  return `剩余 <b>${remaining}</b> 次`;
}

function noteText(link) {
  const unlimited = link.maxReads === null;
  const permanent = link.expiresAt === null;
  if (unlimited && permanent) return '该短链永久有效，且不限制可读次数。';
  if (unlimited) return '该短链不限制可读次数，将在有效期结束后失效。';
  if (permanent) return `该短链永久有效，共可读取 ${link.maxReads} 次。`;
  return `每次打开会消耗 1 次，共可读取 ${link.maxReads} 次，到期或次数用尽后失效。`;
}

function readNote(link, remainingOverride) {
  const remaining = remainingOverride === undefined ? link.remainingReads : remainingOverride;
  if (remaining === null) return '该短链不限制可读次数';
  return '每次打开或刷新都会消耗 1 次可读次数';
}

function lastReadHtml(link) {
  if (link.remainingReads === 0) {
    return '<p class="warn-last">本次为最后一次读取。关闭或刷新本页后将无法再次查看，建议立即复制保存。</p>';
  }
  return '';
}

function renderTemplate(name, vars) {
  return loadTemplate(name).replace(/__[A-Z0-9_]+__/g, (token) => {
    const key = token.slice(2, -2);
    return Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : '';
  });
}

async function qrHtml(shortUrl) {
  if (!QRCode) return '';
  try {
    let svg = await QRCode.toString(shortUrl, {
      type: 'svg',
      margin: 1,
      width: 220,
      errorCorrectionLevel: 'M',
      color: { dark: '#33364a', light: '#ffffff' }
    });
    svg = svg.replace(/<\?xml[^>]*\?>\s*/i, '');
    return `<div class="qr-box">${svg}<span>扫码打开短链</span></div>`;
  } catch (err) {
    console.error('[pages] 二维码生成失败:', err.message);
    return '';
  }
}

function renderIndex(options) {
  return renderTemplate('index.html', {
    BASE: config.basePath,
    MAX_LEN: options && options.maxLen ? options.maxLen : config.maxContentLength,
    CODE_LENGTH: config.codeLength,
    CODE_MIN: MIN_CODE_LENGTH,
    CODE_MAX: MAX_CODE_LENGTH
  });
}

async function renderResult(options) {
  const link = options.link;
  const code = link.code;
  const shortUrl = options.shortUrl;
  const cells = Array.from(code)
    .map((ch) => `<span class="code-cell" aria-hidden="true">${escapeHtml(ch)}</span>`)
    .join('');
  return renderTemplate('result.html', {
    BASE: config.basePath,
    CODE: escapeHtml(code),
    CODE_CELLS: cells,
    SHORT_URL: escapeHtml(shortUrl),
    SHORT_URL_TEXT: escapeHtml(shortUrl),
    SHORT_URL_ATTR: escapeHtml(shortUrl),
    EXPIRY_HTML: expiryHtml(link),
    READS_HTML: readsHtml(link),
    NOTE_TEXT: escapeHtml(noteText(link)),
    QR_HTML: await qrHtml(shortUrl)
  });
}

function renderText(options) {
  const link = options.link;
  return renderTemplate('text.html', {
    BASE: config.basePath,
    CODE: escapeHtml(link.code),
    CONTENT: escapeHtml(link.content),
    EXPIRY_HTML: expiryHtml(link),
    READS_HTML: readsHtml(link),
    LAST_READ_HTML: lastReadHtml(link),
    READ_NOTE: escapeHtml(readNote(link))
  });
}

function renderError(options) {
  return renderTemplate('error.html', {
    BASE: config.basePath,
    ERROR_TITLE: escapeHtml(options.title),
    ERROR_DESC: escapeHtml(options.desc)
  });
}

function renderAdmin() {
  return renderTemplate('admin.html', { BASE: config.basePath });
}

module.exports = {
  escapeHtml,
  formatTs,
  renderIndex,
  renderResult,
  renderText,
  renderError,
  renderAdmin
};