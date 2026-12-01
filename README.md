# 稀疏磁盘共享的页范围封装与隔离

本地资料供登记核对使用。姓名、机构、设备、工作负载与证据引用均为合成代号。每份 JSON 为对象数组，`id` 在对应文件内唯一。时间用相对分钟表示。资格到期分钟不计入有效时段，记录时间和实际发生时间按各自字段读取。

- `volumes.json` 存放快照、页范围和共享块的实数据。
- `grants.json` 存放共享目的、实际授权页和导出限制。
- `receipts.json` 存放导出中发生的修改和收方验证来件。

各来源如何对应见 [资料约定](资料约定.md)。

使用 Node.js 22.23.4，无需安装第三方依赖。在项目目录运行：

```sh
npm test
npm run inventory
npm run drill
```

登记索引列出每份资料的原编号。通过 `npm run inventory -- --source <来源名>` 只查看指定资料，可用 `--directory` 指定另一份相同格式的资料目录。

## 工具

源卷方的 `Workspace` 负责建卷、保存版本、更新共享块、导出与交付；
接收方 `Receiver` 只拿导出包和授权范围，独立验证后按页读取。
两边都不依赖登记目录，登记目录只是装载样例数据的入口。

### 源端

```js
const { Workspace } = require('./src/workspace.cjs');
const ws = Workspace.create();
ws.store.putBlock({ id: 'blk-a', owner: 'line-a', bytes: 'AAA00001' });
ws.createVolume({ id: 'vol', owner: 'line-a', page_bytes: 8, pages: { 0: 'blk-a', 1: null } });
ws.grant({ id: 'diag', volume: 'vol', audience: 'diag-team', version: 'vol@1',
           pages: [0, 1], until: 60, media_budget_bytes: 8, purpose: 'diagnostic' });
ws.write('workspace.json');
const { package: pkg, report } = ws.exportAndDeliver({ grantId: 'diag', versionId: 'vol@1', at: 10 });
```

- 版本只固定每页**自己的窗口**摘要与块引用；同块多页各按 `{block, offset}` 取 8 字节，不会共享页外内容。
- 块被释放、改派或原地改写后，旧版本的页在导出与审计中进入 `proof_needed`，绝不以新内容或零值顶上。
- 授权可绑定 `version`；未绑定时，首次出包会把它固定下来，之后不能再换同卷其他版本。
- 导出分 `prepareExport` 与 `deliver` 两步：撤销在两步之间生效时，未领取的页被剔除并记为 `withheld`，已实际交付的页写入台账后不回滚。
- `deliver` 会回到快照重新核对每页摘要；组包后被释放或改写的页不会随包发出。

### 接收端与交付目录

```sh
node src/cli.cjs export --grant diag --at 10 --out inbox/diag-1
node src/cli.cjs receive --delivery inbox/diag-1 --audience diag-team --pages 0,1 --now 11
node src/cli.cjs verify --delivery inbox/diag-1 --audience diag-team --now 11
node src/cli.cjs list --root inbox --audience diag-team
node src/cli.cjs audit --grant diag --version vol@1 --directory records
```

- `receive` 必须显式给 `--pages`；未随包交付的页报 `not-delivered`，待补证页报 `page-unproven`，空洞返回 `state: "hole"` 且正文为 `null`。
- 接收方逐项核对：包摘要、授权范围身份、受众、读取目的、快照号、逐页窗口长度与摘要、撤销/拒绝时点、媒体预算。失败时给出稳定原因码，不泄露包内其他页。
- `list` 只返回指定租户的交付目录；另一租户的目录名、文件和包内容都不出现。已归属的目录拒绝覆盖。
- 导出目录只有 `package.json`、`scope.json`、`report.json`，不含工作区、块号或其他版本。

## 演练

`npm run drill` 用少量合成页实际建卷、保存版本、更新共享块、导出，再由另一个进程只凭包与范围验读，并检查重开工作区后的版本与台账。
