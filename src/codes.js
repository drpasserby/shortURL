'use strict';

const crypto = require('crypto');

const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const MIN_CODE_LENGTH = 4;
const MAX_CODE_LENGTH = 8;
const CODE_RE = new RegExp(`^[A-Za-z0-9]{${MIN_CODE_LENGTH},${MAX_CODE_LENGTH}}$`);

function normalizeCode(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  return CODE_RE.test(value) ? value.toUpperCase() : null;
}

function generateCode(length) {
  const size = Number.isInteger(length) ? length : MIN_CODE_LENGTH;
  let code = '';
  for (let i = 0; i < size; i++) {
    code += ALPHABET[crypto.randomInt(0, ALPHABET.length)];
  }
  return code;
}

module.exports = {
  ALPHABET,
  MIN_CODE_LENGTH,
  MAX_CODE_LENGTH,
  CODE_RE,
  normalizeCode,
  generateCode
};