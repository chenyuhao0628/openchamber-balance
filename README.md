# openchamber-balance

English | [简体中文](#简体中文)

## English

**Balance 0.5.0** brings AI service balances, quotas and reset times into one side panel and a compact Work Status section. It supports Command Code, StepFun, custom relay endpoints and user-defined balance APIs, keeps the last successful result when a refresh fails, and uses manual refresh in the panel. The separate host Usage card refreshes every three minutes while open, subject to the credential gate below.

### Highlights

- Command Code, StepFun and custom relay balances in one overview.
- Used quota, remaining quota and reset time; amounts are right-aligned and currencies stay separate.
- Relay management with a connection test before saving, plus enable/disable toggles, one-click cloning, and per-card retry.
- Read-only reuse of custom Providers-page keys, restricted to the origin of the provider's configured `baseURL`. Changing scheme, host or port requires a separate, newly entered key; upstream redirects are not followed.
- Custom balance APIs: fill in the request URL, auth header and JSON field paths (or click paths directly from the test response JSON) to add a provider without changing code.
- OpenChamber quota provider: one card with up to 32 windows. The host calls it only when it holds an authorized `command-code`, `commandcode`, `stepfun-step-plan` or `stepfun` credential. Standalone keys alone do not trigger this card; the sidebar and Work Status panel remain available. Provider-bound connections stay in those panels, not the quota card.
- Account-aware caching, truly provider-scoped retries and configuration revision checks prevent obsolete queries from restoring changed or deleted connections. Quota history is separate, isolated by host credential fingerprint, and marks retained data with its successful time.
- Mapped fields, primitive JSON responses and public output are scrubbed of the keys used by the request. No fingerprint is returned to the panel.
- Work Status Refresh / Manage republish after a project or session directory change instead of disappearing until the section is folded and reopened.
- Light, dark and narrow layouts that follow the host theme.

### Screenshot

<img src="docs/screenshots/panel.jpg" alt="Balance panel" width="420">

*Historical synthetic preview with sample providers, not a 0.5.0 acceptance screenshot. No real account, credential or key is used.*

<img src="docs/screenshots/status.jpg" alt="Balance Work Status section" width="420">

*The compact Work Status section.*

### Install

In OpenChamber, open **Settings → Extensions → Add extension** and paste:

```text
https://github.com/chenyuhao0628/openchamber-balance
```

Requires OpenChamber **2.7.0 or newer** (built with SDK **2.8.1**; this does not certify every host version). The extension runs a local service on `127.0.0.1` and checks the host Bearer token. Saved relay keys are never returned by the list or balance APIs. After updating service code, disable and enable the extension, then reload the OpenChamber interface. Version 0.5.0 passes typecheck and 61 isolated tests; synthetic-host visual checks pass, while real-host acceptance is separate.

> The panel and Work Status copy follow the host language (Simplified Chinese or English). The full Chinese documentation is below.

---

## 简体中文

OpenChamber 余额扩展，在**工作状态分区**与右侧「**余额**」面板中汇总 AI 服务的余额、额度和重置时间。

当前版本 **0.5.0**，本说明于 **2026-11-27** 对照源码和 SDK 2.8.1 公开契约核对。面板与工作状态文案跟随宿主语言在简体中文和英文间切换。清单要求 OpenChamber `>=2.7.0`，SDK 依赖为 **^2.8.1**（锁定 2.8.1）；这些声明不等于已测试所有宿主版本。

## 使用体验

0.5.0 修复绑定供应商密钥的跨源复用、原始/映射响应密钥回显、异步保存覆盖并发删除、quota 旧配置回写和侧栏跨账户缓存问题；单卡重试现在仅查询对应供应商。quota 使用独立且按宿主凭据指纹隔离的历史成功数据，失败窗口明确标注历史与成功时间，超过 32 个窗口显示省略提示。SDK 升级至 2.8.1，并更新其允许范围内的 Zod 传递依赖。

0.4.2 将 `@openchamber/sdk` 升级至 `2.7.2`（支持宿主字体缩放 `len()` 几何样式与最新校验契约）。

0.4.1 修复工作状态分区标题行控件在目录变化后偶尔消失、需要折叠重开才能恢复的问题：宿主清空标题行后，扩展会在新的 `ready` 或 `directory` 事件中重新发布「刷新 / 管理」。

0.4.0 支持**直接发现并只读复用「供应商」页面已配置的自定义 Provider 与密钥**：服务只读扫描 `~/.config/opencode/opencode.json(c)` 中的自定义 `provider` 与 OpenCode 凭据库，面板「接口」页默认优先推荐一键关联绑定，无需重复粘贴 API Key（针对对话 `sk-` Key 与账单管理令牌分离的场景仍保留可选独立查询密钥折叠模式）；同时新增接口启停开关、克隆配置、单卡片独立重试，以及自定义接口测试响应的交互式 JSON 路径点选填入。

0.3.0 接入 OpenChamber 2.7.0 的 **quota 角色**：宿主在「用量」、标题栏、工作状态、手机和桌面托盘里绘制一张「余额」卡。内置 Command Code、StepFun 的凭据由宿主按清单授权后传入，`/quota` 不再直接读取 OpenCode 凭据库；完整面板仍保留 SQLite/旧 `auth.json` 回退。多个供应商会合并为单卡窗口。

0.2.12 增加“自定义余额接口”：填写完整请求地址、GET/POST、认证请求头和 JSON 字段路径，即可接入内置列表之外的供应商。内置 Command Code、StepFun 改为服务内供应商注册表，仍只在 OpenCode 凭据存在时显示。

0.2.10 以宿主 **2.5.2** 的源码为基准，继续对齐工作状态分区正文：去掉 status iframe 自绘的浅色底块；抵消宿主 frame 的 4px 外边距后保持与内置「用量」相同的净 4px 缩进；provider 图标改用 foreground；今天重置只显示时间；无数据或失败状态移到 provider 行右侧。完整侧栏面板保持原有总览与中转站管理。

0.2.10 同时核对了 2.5.2 新增的 `contributes.statusSection.source`。该接口由宿主直接绘制正文，但行模型只接受 Remixicon 图标和普通 muted 标签，不能保留品牌 logo、provider 名加粗或标题摘要；改用 source 会让正文离内置用量更远，因此继续保留 `entry` frame。源码对照结论和不可对齐项见[工作状态分区 UI 规范](STATUS-SECTION.md)。

0.2.9 将工作状态分区改为紧凑行式布局，使用 13px 标签/数值和 28px 行高，去掉大号金额、卡片边框与进度条，并让刷新/管理进入分区标题行。

0.2.2 进一步接入项目共享的 `ui/native.css`，统一基础主题、焦点、字号与减少动画规则；图标使用宿主已支持的 `bank-card`，避免未识别图标回退为默认扩展图标。业务接口和服务逻辑保持上一版行为。

- 默认打开「总览」：服务名称、余额、已用额度与重置时间按固定层次展示，金额右对齐；不同币种分别显示。
- 「接口」独立管理连接，点击添加或编辑才出现表单，保存后返回总览。
- 跟随 OpenChamber 的字体、色彩和控件风格，适配浅色、深色和窄侧栏。方向键可切换页签，Enter 可提交表单。
- 工作状态分区正文与内置「用量」使用相同的行式布局、字号、行高和图标尺寸；标题行只能使用宿主提供的文字控件，无法复刻内置用量的“摘要 + 图标刷新”。刷新/管理位于标题行；管理入口复用完整余额侧栏。无项目会话可直接点击右侧「余额」图标；原版宿主 2.4.0 的工作状态「管理」入口仍无响应，该限制暂时保留，原因见[已知限制](#已知限制)。
- 宿主「用量」中的「余额」卡：每个供应商的额度窗口与余额映射为卡片窗口；部分查询失败保留独立历史并显示状态窗口。**宿主必须持有并授权清单中至少一个 Command Code / StepFun 凭据，才会调用这张卡**；只有独立查询密钥时，本面板与工作状态照常可用，不能依赖「用量」卡。满足门槛后，宿主在页面打开时每 3 分钟刷新一次，与完整面板的手动刷新缓存相互独立。
- 刷新失败时保留上次成功数据，并明确显示“上次余额”、错误原因和成功时间；未知余额显示 `—`。

工作状态分区的结构、字体、图标、数据顺序和宿主 iframe 限制见[工作状态分区 UI 规范](STATUS-SECTION.md)。

### 与内置「用量」的已知差异

- 标题行：内置用量显示最小窗口摘要和图标刷新；扩展状态控件只有文字按钮/选择器，没有摘要和图标按钮。这是接口限制。
- 失败与无数据：查询失败且已有历史数据时，余额分区保留一条 muted 错误行并标明上次成功时间；内置用量主要依赖 provider 行 tooltip。保留显式提示是为了满足余额扩展的 stale 规则。
- Provider 图标：仅对已支持的 Command Code、StepFun 使用品牌图标；自定义接口没有可映射的宿主 logo，不伪造通用品牌图标。
- 「用量」卡：一个扩展只有一张卡，多个供应商以窗口形式合并，不能像内置 provider 那样一供应商一卡；分组详细视图仍看完整面板或工作状态分区。
- 调用门槛：清单保留 `command-code`、`commandcode`、`stepfun-step-plan`、`stepfun` 四个静态 provider ID；均无凭据时宿主自行显示未配置，**不会请求 `/quota`**，即使扩展已保存独立 Key。公开契约允许 `providers: []` 总是配置，但会取消内置凭据传入，不能同时保留现有内置功能。本版不扩大凭据授权、不拆分扩展、不绕过宿主读取凭据；直接测试 `/quota` 成功不代表宿主会调用它。
- 窗口最多 32 项。超过时保留前 31 项，第 32 项说明省略数量并指向完整面板；历史窗口自身带“历史”和上次成功时间，不依赖可能被截断的状态窗口。

quota 规则核对来源（2026-11-27）：[`@openchamber/sdk@2.8.1`](https://www.npmjs.com/package/@openchamber/sdk/v/2.8.1) 随包的 `GUEST_SERVICES.md`“Usage provider”章节及公开 [quota 契约](https://github.com/openchamber/openchamber/blob/main/packages/sdk/GUEST_SERVICES.md#usage-provider-provides-quota)。测试使用安装的 SDK 响应 schema、单卡 ID 和该版本文档验证契约，不等于真实宿主端到端验收。

## 支持的数据

| 供应商 | 当前实现的数据来源 | 展示内容 |
| --- | --- | --- |
| Command Code | `whoami`、`billing/credits`；补充查询 `billing/subscriptions` 与 `usage/summary` | 剩余积分、5 小时/每周额度；数据完整时展示推算的月度使用比例及套餐 |
| StepFun（含 step-plan） | `GET https://api.stepfun.com/v1/accounts` | 总余额、现金和代金券余额 |
| 自动识别中转站 | 依次识别 `/v1/usage`、dashboard billing、`/api/usage/token/` | 接口可提供的余额、订阅或用量信息 |
| 自定义余额接口 | 用户填写的完整 URL、请求方式、认证头和 JSON 字段路径 | 余额、一个额度窗口、套餐和说明 |

当前源码**没有内置 OpenCode Go 查询**。Command Code 的月度总额由本期已用与剩余积分相加得到，不应解读成供应商明确返回的固定套餐额度。接口兼容性取决于实际返回字段或自定义字段路径，详见本页“支持的数据”与“凭据如何使用”。

没有可用凭据的内置供应商不展示；已配置但查询失败的供应商单独显示错误，不阻止其他供应商显示。

## 安装与重载

### 从 GitHub 安装（支持设置中检查更新）

在 OpenChamber **设置 → 扩展 → 添加扩展** 中粘贴：

```text
https://github.com/chenyuhao0628/openchamber-balance
```

设置页会按仓库根 `package.json` 的 `version` 检查更新。有新版本时，在卡片点击「更新」应用；不要将检查更新理解为后台自动替换运行中的服务。文件夹和 zip 安装需要手动替换。

### 从文件夹安装（开发）

首次检出源码后，先在本扩展目录执行 `npm ci`、`npm run typecheck` 和 `npm test` 生成面板与服务脚本，再安装：

1. 在 OpenChamber 的 **设置 → 扩展** 中选择从文件夹添加。
2. 选择本独立仓库根目录；若从源码工作区安装，则选择该工作区的 `openchamber-tools/openchamber-balance/`，不要选择工作区根目录。
3. 按宿主提示授权本地服务及清单列出的四个 quota provider 凭据；服务以当前用户权限运行。
4. 打开「余额」侧栏、查看工作状态分区，或在满足凭据门槛时查看宿主「用量」卡。

本版本要求 OpenChamber **2.7.0** 及以上；旧宿主无法解析 quota 角色。界面重载入口为 **OpenChamber 菜单 → 重新加载界面**，它可能保留旧本地服务。服务代码更新后，在 **设置 → 扩展 → 余额** 中先禁用、再启用，然后重新加载界面。`npm run watch` 只负责构建，不自动重启宿主服务。0.5.0 的真实宿主重载和视觉检查需另行验收，合成测试不能代替此步骤。

卸载从宿主扩展设置中移除，配置数据的清理应另行确认。

## 刷新方式

- **完整面板没有定时自动刷新。** 首次请求查询上游，随后读取先核对本地选中凭据及绑定地址的进程内指纹，不变才复用缓存。凭据变化清除旧账户历史，进行中查询返回前也复核。指纹不回传、不持久化；没有请求时不会主动感知切换，需再次加载或刷新。
- 点击「刷新」强制查询；同配置版本、同查询范围的并发请求合并。错误卡片的「重试」使用 `/balances?refresh=1&provider=<id>`，只查询该供应商并合并其他已有结果；不同范围串行执行，避免相互覆盖。配置或账户变化可触发完整重读以拒绝旧快照。
- quota 是独立路径：满足凭据门槛且页面打开时每 3 分钟重新查询。它不读取面板缓存，也不读取本地 OpenCode 配置或凭据；最多为 8 组宿主凭据指纹保留独立历史，同组失败才保留历史并标明成功时间。同组并发合并，超过 8 组或重启会丢弃旧历史。这是宿主刷新行为，不是扩展自身定时器。
- 保存、删除或启停接口时，通过独立配置 revision 同时使面板和 quota 旧快照失效；该 revision 不与本地凭据指纹混用。修改接口的历史也清除，旧请求不能恢复已删除、停用或改过账户的接口。
- 服务重启会丢失内存缓存。各面板没有实时广播同步，其他已打开面板需要再次加载或点击刷新。
- 单供应商刷新要求已有有效的完整缓存；冷启动、凭据变化或配置失效后，首次单卡请求先全量重建，避免遗漏其他供应商及新增配置。
- 直接编辑磁盘配置后，应重新加载扩展服务；文件没有自动监听，重启还会清除旧账户的历史余额。

## 管理余额接口

在右侧「余额」面板切换到「接口」。工作状态分区只显示摘要，不提供管理表单。

- **复用供应商页面密钥（推荐）**：发现 `~/.config/opencode/opencode.json(c)` 中已配置的供应商，绑定后只读使用其凭据，不重复保存 Key。首次绑定、测试、保存及实际查询均要求与供应商当前 `baseURL` 同源（协议、主机、端口一致）；没有可验证地址时必须单独填写查询密钥。绑定型接口仅在侧栏与工作状态查询，不进入 quota 单卡。
- **自动识别中转站**：填写名称、服务地址，选择复用供应商密钥或单独填写查询密钥。依次尝试 `/v1/usage`、dashboard billing、`/api/usage/token/`。
- **自定义余额接口**：填写完整地址、请求方式、认证头和 JSON 字段路径；支持 `data.balance`、`data.items[0].remaining`，不执行用户代码。可从测试响应点选字段路径填入。
- **启停、克隆与单卡重试**：停用保留配置但暂停查询；克隆建立新草稿；总览中失败卡片可仅重试该供应商。
- **测试连接**：请求上游并显示解析结果和已脱敏的原始 JSON，不保存配置。
- **编辑**：独立 Key 留空可保留。变更协议、主机或端口必须切换独立密钥并填写新 Key，不能重新选择 `providerId` 绕过。同源路径可修改；供应商地址漂移后旧绑定也会拦截。上游重定向不自动跟随，请填写最终接口地址。
- **移除**：点击「移除」后就地确认，可取消。确认后删除本地配置项并更新余额列表。
- **草稿**：切换页签或主题保留正在输入的内容；保存成功或取消会清空表单中的 Key。关闭或重载界面不保留草稿。

也可手动维护 `~/.config/openchamber/balance/config.json`。自动识别中转站的结构如下；这里的 Key 只是占位符：

```json
{
  "relays": [
    {
      "id": "relay-example",
      "name": "示例中转站",
      "baseUrl": "https://relay.example.com",
      "apiKey": "REPLACE_WITH_YOUR_API_KEY"
    }
  ]
}
```

自定义接口在原结构上增加 `kind` 和 `custom`；`baseUrl` 此时是完整请求地址：

```json
{
  "relays": [
    {
      "id": "custom-example",
      "name": "示例供应商",
      "baseUrl": "https://api.example.com/v1/balance",
      "apiKey": "REPLACE_WITH_YOUR_API_KEY",
      "kind": "custom",
      "custom": {
        "method": "GET",
        "authHeader": "Authorization",
        "authScheme": "bearer",
        "headers": "x-api-version: 2026-01-01",
        "body": "",
        "mapping": {
          "balancePath": "data.balance",
          "unit": "USD",
          "usedPath": "data.used",
          "limitPath": "data.limit",
          "usedPercentPath": "",
          "resetAtPath": "data.reset_at",
          "planPath": "data.plan",
          "detailPath": "data.note",
          "windowLabel": "额度"
        }
      }
    }
  ]
}
```

`authScheme` 为 `bearer` 时发送 `Authorization: Bearer <Key>`，为 `raw` 时直接把 Key 作为请求头值。`usedPercentPath` 优先于 `usedPath` + `limitPath`；两者都不填时只显示余额。额外请求头和请求体不能包含 API Key，服务会拒绝保存并在返回面板前再次脱敏。

服务通过临时文件原子替换写入配置，文件权限 `0600`。绑定保存先完成异步凭据读取，再读取最新配置并同步校验和写入，中间没有 `await`，防止覆盖同进程并发删除/启停；这不是跨进程锁，外部编辑后仍应重启服务。配置损坏或不可读会报错，不会静默重置；手工创建文件需确保相同权限。

## 凭据如何使用

侧栏中的 Command Code 和 StepFun 从 OpenCode SQLite 凭据表只读加载，数据库不可用时回退旧 `auth.json`；没有凭据不展示。绑定型接口只读复用供应商凭据；独立查询 Key 保存在扩展配置。`/quota` 只使用宿主随请求传入的四个静态 provider 凭据和扩展独立 Key，不读取本地 OpenCode 配置或凭据。

服务不会通过列表和余额接口回传已保存的 Key，只返回 `hasKey` 等元数据。自定义响应在字段映射前脱敏，覆盖 primitive、嵌套对象、属性名、套餐和说明，最终公共响应再次过滤本次使用的密钥；错误日志不输出原始凭据异常。新输入的 Key 仍会暂存在面板表单，再经宿主代理提交给本地服务；不要描述为“面板永远接触不到密钥”。

保留原 SQLite `active DESC, time_updated DESC` 选择与旧凭据回退，未改未确认的 inactive 语义。指纹只是实际选中凭据/绑定地址的变化检测，不是宿主账户身份 API，不能检测同一密钥背后的账号信息变化。

列表、保存、启停、删除和测试响应先读取当前本地凭据用于绑定配置脱敏，覆盖名称、地址、映射及历史配置中出现的密钥，也过滤普通/混合 percent 编码、十六进制大小写和表单编码。变更操作等凭据读取完成后才读取最新配置并同步写入，避免旧快照覆盖；quota 仍不读取本地凭据。

## 已知限制

- 无项目会话中，工作状态「管理」入口可能无响应；请直接点击右侧「余额」图标。
- 只有独立查询 Key 而无四个静态 provider 凭据时，宿主不会调用 quota；请使用侧栏或工作状态。
- 缓存无跨窗口实时广播、配置无跨进程锁；其他已开面板需重新读取，外部编辑需重启服务。
- 0.5.0 的真实宿主导航、字体/窄栏布局与重载效果尚待视觉验收，本文不将旧宿主的中文路径问题当作所有新版本的已知故障。

## 开发

在本扩展目录执行：

```sh
npm ci
npm run typecheck
npm test
```

| 源文件 | 职责/产物 |
| --- | --- |
| `src/panel/main.ts` / `style.css` | 双入口的交互与宿主主题样式 |
| `src/panel/data.ts` / `format.ts` | 防御性响应解析、金额与日期格式化 |
| `src/service/main.ts` / `cache.ts` / `secrets.ts` | 本地服务、供应商适配、配置/账户缓存失效与公共响应脱敏 |
| `src/shared/` | 共享数据类型、地址规范化 |
| `panel/index.html` / `panel/section.html` | 两种面板入口 |
| `scripts/build.mjs` | esbuild 构建与 watch 模式 |
| `package.json` 的 `openchamber` 字段 | panel、statusSection、service 清单 |
| `tests/` | Node 单元测试和隔离 HTTP 集成测试 |

`npm test` 自动先构建，再运行 61 项回归测试；单独构建使用 `npm run build`，持续构建使用 `npm run watch`。`npm run preview` 只在 `127.0.0.1` 服务构建产物，使用合成供应商数据，不读取真实凭据或余额。该预览只是展示夹具，不代理真实服务或模拟全部管理操作；真实服务行为由隔离 HTTP 测试覆盖。CSS 编译进两份面板脚本，不依赖外部样式网络请求。

0.5.0 验证：类型检查和 61 项测试通过；使用临时 HOME、隔离配置、合成 SQLite/auth.json 及 loopback 上游，拦截非测试网络，不读取真实账户。覆盖同源校验/地址漂移、重定向、密钥回显、编码 URL/绑定配置公共响应、单卡重试及失效后的全量重建、quota 配置竞态和独立历史、窗口上限、SQLite 活跃账户切换。`npm audit` 无已知漏洞。真实构建产物在合成宿主中通过 400px 浅色/280px 深色侧栏及 280px 深色状态分区验收；失败卡仅请求目标 provider 并保留成功卡，状态分区无管理表单。SDK 契约与合成视觉验收不代替真实宿主重载和真实账户验证。

构建以退出码为准：失败时旧产物可能仍存在。完整的修改、验证、版本与重载步骤见本页“开发”与“安装与重载”。

## License

MIT. See [LICENSE](LICENSE).

返回[本仓库首页](README.md)。
