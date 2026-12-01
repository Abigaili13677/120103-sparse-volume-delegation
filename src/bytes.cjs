'use strict';

const { createHash } = require('node:crypto');

/**
 * 合成数据一律用 8 字节 ASCII 文本块表示，无需二进制编解码。
 * 需要摘要或校验链时，统一按 UTF-8 文本取 SHA-256。
 * @param {string|Buffer} input
 */
function digest(input) {
  return createHash('sha256').update(Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8')).digest('hex');
}

/** 稳定的 JSON 序列化：对象键排序、数组保持顺序，用于签名与验签。 */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

/** @param {unknown} value @param {string} label */
function assertNonNegativeInteger(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${label} 必须是非负整数`);
  }
}

/** @param {unknown} value @param {string} label */
function assertText(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} 必须是非空文本`);
  }
}

module.exports = { digest, canonicalJson, assertNonNegativeInteger, assertText };
