'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { parseArgs } = require('node:util');
const { loadScenario, receiveFiles } = require('./index.cjs');
const { Workspace } = require('./workspace.cjs');
const { writeDelivery, listDeliveries, openDelivery } = require('./directory.cjs');

const MAX_PAGES_PER_CALL = 64;
const MAX_MEDIA_BYTES = 1024;

function parsePageList(text) {
  if (text === undefined) return undefined;
  if (text.length === 0) throw new Error('--pages 不能为空');
  const pages = text.split(',').map((item) => {
    if (!/^\d+$/.test(item.trim())) throw new Error(`页号 ${item} 不是非负整数`);
    return Number(item);
  });
  if (pages.length > MAX_PAGES_PER_CALL) throw new Error(`一次最多读取 ${MAX_PAGES_PER_CALL} 页`);
  if (new Set(pages).size !== pages.length) throw new Error('页号重复');
  return pages;
}

/**
 * 导出：从登记目录装载源端，按授权组包并交付，写出包和范围文件。
 * --out 是本次交付目录；若该目录已属另一次交付则拒绝覆盖。
 */
function exportCommand({ directory, grant, version, at, out }) {
  const scenario = loadScenario(directory);
  const versionId = version ?? scenario.store.latestVersion(scenario.policy.grant(grant).volume)?.id;
  if (!versionId) throw new Error('没有可用快照');
  const { package: prepared } = scenario.engine.prepareExport({ grantId: grant, versionId, at });
  const { package: delivered, report } = scenario.engine.deliver(prepared, { at });
  // 只把包正文和接收方需要的范围写出去；源端存储、其他版本一概不出目录。
  writeDelivery(out, delivered, report);
  return { ...report, directory: out };
}

/**
 * 从源端工作区导出：工作区保存已保存版本、块内容和交付台账，
 * 重开后旧版本与已领范围仍在。导出仍只写选中页。
 */
function exportWorkspace(values, at) {
  const workspace = Workspace.open(values.workspace);
  const grant = workspace.policy.grant(values.grant);
  const versionId = values.version ?? workspace.store.latestVersion(grant.volume)?.id;
  if (!versionId) throw new Error('没有可用快照');
  const { package: prepared } = workspace.engine.prepareExport({
    grantId: values.grant, versionId, at,
  });
  const { package: delivered, report } = workspace.engine.deliver(prepared, { at });
  workspace.write(values.workspace);
  writeDelivery(values.out, delivered, report);
  return { ...report, directory: values.out };
}

function main(argv = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      directory: { type: 'string', default: join(__dirname, '..', 'records') },
      grant: { type: 'string' },
      version: { type: 'string' },
      at: { type: 'string' },
      out: { type: 'string' },
      package: { type: 'string' },
      scope: { type: 'string' },
      pages: { type: 'string' },
      audience: { type: 'string' },
      purpose: { type: 'string' },
      now: { type: 'string' },
      audit: { type: 'string' },
      workspace: { type: 'string' },
      delivery: { type: 'string' },
      root: { type: 'string' },
    },
  });
  const command = positionals[0] ?? 'help';
  const integer = (text, label) => {
    if (text === undefined) return undefined;
    if (!/^\d+$/.test(text)) throw new Error(`${label} 必须是非负整数`);
    return Number(text);
  };

  if (command === 'export') {
    if (!values.grant) throw new Error('export 需要 --grant');
    if (!values.out) throw new Error('export 需要 --out');
    const at = integer(values.at, '--at');
    if (at === undefined) throw new Error('export 需要 --at');
    const report = values.workspace
      ? exportWorkspace(values, at)
      : exportCommand({
        directory: values.directory,
        grant: values.grant,
        version: values.version,
        at,
        out: values.out,
      });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (command === 'receive') {
    let packagePath = values.package;
    let scopePath = values.scope;
    if (values.delivery) {
      if (!values.audience) throw new Error('receive --delivery 需要 --audience');
      const delivery = openDelivery(values.delivery, values.audience);
      packagePath = join(values.delivery, 'package.json');
      scopePath = join(values.delivery, 'scope.json');
      if (!values.package && !values.scope) {
        const pages = parsePageList(values.pages);
        if (pages === undefined) throw new Error('receive 需要 --pages，只读取明确列出的页');
        const result = receiveFiles({
          packagePath,
          scopePath,
          pages,
          audience: values.audience,
          purpose: values.purpose,
          now: integer(values.now, '--now'),
        });
        if (result.bytes_used > MAX_MEDIA_BYTES) throw new Error('读取正文超过本次允许的媒体上限');
        console.log(JSON.stringify({ ...result, package_id: delivery.package.package_id }, null, 2));
        return;
      }
    }
    if (!packagePath || !scopePath) throw new Error('receive 需要 --package 和 --scope，或 --delivery');
    const pages = parsePageList(values.pages);
    if (pages === undefined) throw new Error('receive 需要 --pages，只读取明确列出的页');
    if (pages.length > MAX_PAGES_PER_CALL) throw new Error('一次读取页数过多');
    const result = receiveFiles({
      packagePath,
      scopePath,
      pages,
      audience: values.audience,
      purpose: values.purpose,
      now: integer(values.now, '--now'),
    });
    if (result.bytes_used > MAX_MEDIA_BYTES) throw new Error('读取正文超过本次允许的媒体上限');
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'audit') {
    const grant = values.audit ?? values.grant;
    if (!grant) throw new Error('audit 需要 --grant');
    const scenario = values.workspace
      ? Workspace.open(values.workspace)
      : loadScenario(values.directory);
    const report = scenario.policy.audit(grant, scenario.store, {
      versionId: values.version,
      at: integer(values.at, '--at'),
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (command === 'verify') {
    const directory = values.delivery;
    if (!directory) throw new Error('verify 需要 --delivery');
    if (!values.audience) throw new Error('verify 需要 --audience');
    const delivery = openDelivery(directory, values.audience);
    const { Receiver } = require('./receiver.cjs');
    const receiver = new Receiver(delivery.scope, {
      expectedAudience: values.audience,
      expectedPurpose: values.purpose,
      now: integer(values.now, '--now'),
    });
    receiver.accept(delivery.package);
    console.log(JSON.stringify({ package_id: receiver.packageId, pages: receiver.list() }, null, 2));
    return;
  }

  if (command === 'list') {
    if (!values.root) throw new Error('list 需要 --root');
    if (!values.audience) throw new Error('list 需要 --audience');
    console.log(JSON.stringify(listDeliveries(values.root, values.audience), null, 2));
    return;
  }

  console.log(`用法：
  node src/cli.cjs export --grant <授权> --at <分钟> --out <目录> [--version <快照>] [--directory <资料目录>]
  node src/cli.cjs export --workspace <工作区> --grant <授权> --at <分钟> --out <目录> [--version <快照>]
  node src/cli.cjs receive --package <包> --scope <范围> --pages 0,1 [--audience <对象>] [--purpose <目的>] [--now <分钟>]
  node src/cli.cjs receive --delivery <交付目录> --audience <对象> --pages 0,1 [--purpose <目的>] [--now <分钟>]
  node src/cli.cjs verify --delivery <交付目录> --audience <对象> [--purpose <目的>] [--now <分钟>]
  node src/cli.cjs list --root <共用父目录> --audience <对象>
  node src/cli.cjs audit --grant <授权> [--at <分钟>] [--version <快照>] [--directory <资料目录> | --workspace <工作区>]`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`${error.code ? `[${error.code}] ` : ''}${error.message}`);
    process.exitCode = 2;
  }
}

module.exports = { main };
