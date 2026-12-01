'use strict';

const { digest, assertNonNegativeInteger, assertText } = require('./bytes.cjs');

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/** 页引用：字符串等价于 {block, offset: 0}；null 表示原版逻辑空洞。 */
function normalizeRef(ref, label) {
  if (ref === null) return null;
  const raw = typeof ref === 'string' ? { block: ref, offset: 0 } : ref;
  if (!raw || typeof raw !== 'object') throw new Error(`${label} 的块引用无效`);
  assertText(raw.block, `${label} 的块编号`);
  const offset = raw.offset ?? 0;
  assertNonNegativeInteger(offset, `${label} 的块内偏移`);
  return { block: raw.block, offset };
}

function sliceBytes(bytes, offset, length) {
  return Buffer.from(bytes, 'utf8').subarray(offset, offset + length);
}

/**
 * 源卷方的共享块存储与快照版本。
 *
 * 不变量：
 * - 保存版本时只固定“本页可见的那一段”的摘要与块引用，不复制整块；
 * - 块可被释放或原地改写；导出时会重新核对摘要，对不上就是待补证，
 *   绝不能把新内容或零值当成旧快照的页；
 * - 页引用带块内偏移，因此多个逻辑页引用同一底层块时，每页只看自己的
 *   8 字节窗口，导出也不会带出窗口外内容。
 */
class SourceStore {
  constructor() {
    this.volumes = new Map();
    this.blocks = new Map();
    this.versions = new Map();
    this.#replacementSeq = 0;
  }

  #replacementSeq;

  /** @param {{id: string, owner: string, bytes: string}} spec */
  putBlock(spec) {
    assertText(spec?.id, '块编号');
    assertText(spec?.owner, '块属主');
    if (typeof spec.bytes !== 'string' || spec.bytes.length === 0) {
      throw new Error('块内容必须是非空文本');
    }
    if (this.blocks.has(spec.id)) throw new Error(`块 ${spec.id} 已存在`);
    this.blocks.set(spec.id, {
      id: spec.id,
      owner: spec.owner,
      bytes: spec.bytes,
      released: false,
      holders: [],
    });
    return this.blocks.get(spec.id);
  }

  /**
   * 新建卷。pages 的值可为块编号、{block, offset} 或 null。
   * @param {{id: string, owner: string, page_bytes: number, pages: Record<string|number, any>, epoch?: number}} spec
   */
  createVolume(spec) {
    assertText(spec?.id, '卷编号');
    assertText(spec?.owner, '卷属主');
    assertNonNegativeInteger(spec.page_bytes, '页大小');
    if (spec.page_bytes === 0) throw new Error('页大小必须大于 0');
    if (this.volumes.has(spec.id)) throw new Error(`卷 ${spec.id} 已存在`);
    if (!spec.pages || typeof spec.pages !== 'object') throw new Error('卷必须给出 pages');

    const pages = new Map();
    for (const [text, ref] of Object.entries(spec.pages)) {
      const page = Number(text);
      assertNonNegativeInteger(page, `页号 ${text}`);
      pages.set(page, normalizeRef(ref, `页 ${page}`));
    }
    const epoch = spec.epoch ?? 1;
    assertNonNegativeInteger(epoch, 'epoch');
    if (epoch === 0) throw new Error('epoch 必须从 1 开始');

    // 先整体校验，再登记，避免留下半成品。
    for (const [page, ref] of pages) {
      if (ref === null) continue;
      this.#checkRef(ref, page, spec.page_bytes, spec.id);
    }

    const volume = {
      id: spec.id,
      owner: spec.owner,
      page_bytes: spec.page_bytes,
      pages,
      epoch,
    };
    this.volumes.set(volume.id, volume);
    for (const [page, ref] of pages) {
      if (ref === null) continue;
      this.blocks.get(ref.block).holders.push({
        volume: volume.id, page, offset: ref.offset, length: spec.page_bytes,
      });
    }
    return volume;
  }

  /**
   * 把某页改指到新块（或设为空洞）。只有卷属主方的写入路径会调用。
   * @param {string} volumeId @param {number} page @param {any} ref
   */
  writePage(volumeId, page, ref) {
    const volume = this.#volume(volumeId);
    assertNonNegativeInteger(page, '页号');
    const normalized = normalizeRef(ref, `页 ${page}`);
    if (normalized !== null) this.#checkRef(normalized, page, volume.page_bytes, volumeId);
    // 旧的页引用不再成立，先撤掉它的持有登记。
    for (const block of this.blocks.values()) {
      block.holders = block.holders.filter(
        (holder) => !(holder.volume === volumeId && holder.page === page),
      );
    }
    volume.pages.set(page, normalized);
    volume.epoch += 1;
    if (normalized !== null) {
      this.blocks.get(normalized.block).holders.push({
        volume: volumeId, page, offset: normalized.offset, length: volume.page_bytes,
      });
    }
    return this.describeVolume(volumeId);
  }

  /**
   * 原地改写共享块。所有引用它的当前页会看到新内容；
   * 已经保存的版本不会被改写，只会在导出核对时暴露为摘要不符。
   * @param {string} blockId @param {string} bytes
   */
  overwriteBlock(blockId, bytes) {
    const block = this.blocks.get(blockId);
    if (!block) throw new Error(`块 ${blockId} 不存在`);
    if (block.bytes === null) throw new Error(`块 ${blockId} 已释放`);
    if (typeof bytes !== 'string' || bytes.length === 0) throw new Error('块内容必须是非空文本');
    const length = Buffer.byteLength(bytes, 'utf8');
    for (const holder of block.holders) {
      if (holder.offset + holder.length > length) {
        throw new Error(`改写块 ${blockId} 会让卷 ${holder.volume} 的页 ${holder.page} 越界`);
      }
    }
    const previous = block.bytes;
    block.bytes = bytes;
    return { block: blockId, previous_digest: digest(previous), digest: digest(bytes) };
  }

  /**
   * 释放块并（可选）把物理位置改派给新任务。
   * 旧版本仍保留块编号与摘要，但已无内容可读。
   * @param {string} blockId @param {{changeTo?: string, newOwner?: string}} options
   */
  releaseBlock(blockId, { changeTo, newOwner } = {}) {
    const block = this.blocks.get(blockId);
    if (!block) throw new Error(`块 ${blockId} 不存在`);
    if (block.bytes === null) throw new Error(`块 ${blockId} 已经释放`);
    const previous = block.bytes;
    block.bytes = null;
    block.released = true;
    let replacement = null;
    if (changeTo !== undefined) {
      this.#replacementSeq += 1;
      replacement = `${blockId}~${newOwner ?? 'reassigned'}~${this.#replacementSeq}`;
      this.putBlock({ id: replacement, owner: newOwner ?? 'unknown', bytes: changeTo });
    }
    return { block: blockId, previous_digest: digest(previous), replacement };
  }

  /**
   * 保存不可变版本。缺省版本号为 `<卷>@<epoch>`。
   * 版本只记录每页可见窗口的摘要，不复制块内容。
   * @param {string} volumeId @param {{id?: string}} options
   */
  saveVersion(volumeId, { id } = {}) {
    const volume = this.#volume(volumeId);
    const versionId = id ?? `${volumeId}@${volume.epoch}`;
    if (this.versions.has(versionId)) throw new Error(`版本 ${versionId} 已存在`);
    const pages = [...volume.pages.entries()]
      .sort(([a], [b]) => a - b)
      .map(([page, ref]) => {
        if (ref === null) return Object.freeze({ page, kind: 'hole', block: null, offset: 0, length: 0, digest: null });
        const block = this.blocks.get(ref.block);
        if (!block || block.bytes === null) {
          throw new Error(`卷 ${volumeId} 的页 ${page} 引用的块 ${ref.block} 不可读，不能保存版本`);
        }
        if (Buffer.byteLength(block.bytes, 'utf8') < ref.offset + volume.page_bytes) {
          throw new Error(`卷 ${volumeId} 的页 ${page} 超出块 ${ref.block} 的范围`);
        }
        return Object.freeze({
          page,
          kind: 'data',
          block: ref.block,
          offset: ref.offset,
          length: volume.page_bytes,
          digest: digest(sliceBytes(block.bytes, ref.offset, volume.page_bytes)),
        });
      });
    const version = Object.freeze({
      id: versionId,
      volume: volumeId,
      owner: volume.owner,
      epoch: volume.epoch,
      page_bytes: volume.page_bytes,
      pages: Object.freeze(pages),
      saved: true,
    });
    this.versions.set(versionId, version);
    return version;
  }

  /** @param {string} volumeId */
  latestVersion(volumeId) {
    let latest = null;
    for (const version of this.versions.values()) {
      if (version.volume !== volumeId) continue;
      if (latest === null || version.epoch > latest.epoch) latest = version;
    }
    return latest;
  }

  /** @param {string} versionId */
  version(versionId) {
    const version = this.versions.get(versionId);
    if (!version) throw new Error(`版本 ${versionId} 不存在`);
    return version;
  }

  /**
   * 按已保存版本读取某页。返回 data / hole / unproven / absent。
   * unproven 表示块被释放、越界或内容摘要已变——绝不能补零。
   * @param {string} versionId @param {number} page
   */
  readVersionPage(versionId, page) {
    const version = this.version(versionId);
    assertNonNegativeInteger(page, '页号');
    const entry = version.pages.find((item) => item.page === page);
    if (!entry) return { page, state: 'absent', kind: 'absent', reason: 'not-in-snapshot' };
    if (entry.kind === 'hole') {
      return { page, state: 'hole', kind: 'hole', bytes: null, digest: null, expected_digest: null };
    }
    const block = this.blocks.get(entry.block);
    if (!block || block.bytes === null) {
      return {
        page, state: 'unproven', kind: 'data', block: entry.block, offset: entry.offset,
        expected_digest: entry.digest, digest: null, bytes: null, reason: 'block-unavailable',
      };
    }
    const available = Buffer.byteLength(block.bytes, 'utf8');
    if (available < entry.offset + entry.length) {
      return {
        page, state: 'unproven', kind: 'data', block: entry.block, offset: entry.offset,
        expected_digest: entry.digest, digest: null, bytes: null, reason: 'block-short',
      };
    }
    const bytes = sliceBytes(block.bytes, entry.offset, entry.length);
    const actual = digest(bytes);
    if (actual !== entry.digest) {
      return {
        page, state: 'unproven', kind: 'data', block: entry.block, offset: entry.offset,
        expected_digest: entry.digest, digest: actual, bytes: null, reason: 'digest-mismatch',
      };
    }
    return {
      page, state: 'data', kind: 'data', block: entry.block, offset: entry.offset,
      bytes, digest: actual, expected_digest: entry.digest,
    };
  }

  /**
   * 当前卷面的诊断视图（非版本语义），用于保存版本前检查。
   * @param {string} volumeId
   */
  describeVolume(volumeId) {
    const volume = this.#volume(volumeId);
    const pages = [...volume.pages.entries()].sort(([a], [b]) => a - b).map(([page, ref]) => {
      if (ref === null) return { page, state: 'hole', block: null, offset: 0, digest: null };
      const block = this.blocks.get(ref.block);
      const readable = block && block.bytes !== null
        && Buffer.byteLength(block.bytes, 'utf8') >= ref.offset + volume.page_bytes;
      return {
        page,
        state: readable ? 'data' : 'unproven',
        block: ref.block,
        offset: ref.offset,
        digest: readable ? digest(sliceBytes(block.bytes, ref.offset, volume.page_bytes)) : null,
      };
    });
    return {
      volume: volume.id,
      owner: volume.owner,
      page_bytes: volume.page_bytes,
      epoch: volume.epoch,
      pages,
    };
  }

  /**
   * 可写回工作区的纯数据表示。保留已释放块（bytes 为 null），
   * 这样重新打开后旧版本仍能正确判为待补证。
   */
  toJSON() {
    return {
      blocks: [...this.blocks.values()].map((block) => ({
        id: block.id, owner: block.owner, bytes: block.bytes, released: block.released,
      })),
      volumes: [...this.volumes.values()].map((volume) => ({
        id: volume.id,
        owner: volume.owner,
        page_bytes: volume.page_bytes,
        epoch: volume.epoch,
        pages: [...volume.pages.entries()]
          .sort(([a], [b]) => a - b)
          .map(([page, ref]) => [page, ref]),
      })),
      versions: [...this.versions.values()].map((version) => ({
        ...version,
        pages: version.pages.map((page) => ({ ...page })),
      })),
      replacement_seq: this.#replacementSeq,
    };
  }

  /** 从 toJSON 的表示恢复；不重复校验，保持工作区原样可重开。 */
  static fromJSON(data) {
    const store = new SourceStore();
    for (const block of data.blocks ?? []) {
      assertText(block.id, '块编号');
      store.blocks.set(block.id, {
        id: block.id,
        owner: block.owner,
        bytes: block.bytes ?? null,
        released: block.released === true,
        holders: [],
      });
    }
    for (const volume of data.volumes ?? []) {
      const pages = new Map();
      for (const [text, ref] of volume.pages ?? []) {
        pages.set(Number(text), ref === null ? null : { block: ref.block, offset: ref.offset ?? 0 });
      }
      store.volumes.set(volume.id, {
        id: volume.id,
        owner: volume.owner,
        page_bytes: volume.page_bytes,
        epoch: volume.epoch,
        pages,
      });
      for (const [page, ref] of pages) {
        if (ref === null) continue;
        const block = store.blocks.get(ref.block);
        if (block) block.holders.push({ volume: volume.id, page, offset: ref.offset, length: volume.page_bytes });
      }
    }
    for (const version of data.versions ?? []) {
      store.versions.set(version.id, Object.freeze({
        ...version,
        pages: Object.freeze(version.pages.map((page) => Object.freeze({ ...page }))),
      }));
    }
    store.#replacementSeq = data.replacement_seq ?? 0;
    return store;
  }

  /** @param {string} ref @param {number} page @param {number} pageBytes @param {string} volumeId */
  #checkRef(ref, page, pageBytes, volumeId) {
    const block = this.blocks.get(ref.block);
    if (!block) throw new Error(`块 ${ref.block} 不存在`);
    if (block.bytes === null) throw new Error(`块 ${ref.block} 已释放，不能分配`);
    const length = Buffer.byteLength(block.bytes, 'utf8');
    if (ref.offset + pageBytes > length) {
      throw new Error(`块 ${ref.block} 不足以覆盖卷 ${volumeId} 页 ${page} 的 ${pageBytes} 字节窗口`);
    }
  }

  /** @param {string} volumeId */
  #volume(volumeId) {
    const volume = this.volumes.get(volumeId);
    if (!volume) throw new Error(`卷 ${volumeId} 不存在`);
    return volume;
  }
}

/**
 * 从登记资料装载源存储。volumes.json 中既含卷也含块。
 * 每卷装载后立即保存一个版本，版本号沿用 `<卷>@<epoch>`。
 * @param {any[]} records
 */
function loadSourceStore(records) {
  if (!Array.isArray(records)) throw new Error('源资料应为记录数组');
  const store = new SourceStore();
  for (const record of records) {
    if (hasOwn(record, 'bytes')) {
      store.putBlock({ id: record.id, owner: record.owner ?? 'unknown', bytes: record.bytes });
    }
  }
  for (const record of records) {
    if (hasOwn(record, 'page_bytes')) {
      store.createVolume({
        id: record.id,
        owner: record.owner,
        page_bytes: record.page_bytes,
        pages: record.pages,
        epoch: record.epoch,
      });
      store.saveVersion(record.id);
    }
  }
  return store;
}

module.exports = { SourceStore, loadSourceStore, normalizeRef };
