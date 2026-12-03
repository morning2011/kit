# SSR 子请求：凭证注入、状态分叉与查询只读约束分析

> 分析对象：`packages/kit` 服务端运行时（当前分支 `task/119`，基线提交 `148b648`）
> 方法：静态代码走读，未运行时复现。文末第 6 节列出所有尚未取得实证的结论。

## 0. 问题陈述

两个相互独立、但都经过同一条 `event.fetch` 子请求路径暴露的问题：

1. **凭证遗漏**：SSR 期间的 `event.fetch` 经 `handleFetch` 把地址改写到内网 API 后，原本应随请求注入的凭证（尤其是 `authorization` 头，以及非子域场景下的 cookie）不会被带到改写后的目标。
2. **只读约束绕过**：远程 `query`（含 `query.live` / `query.batch`）本应是只读上下文，但它发起的同源子请求会在状态分叉处丢失只读标志，使子请求能够执行写入（command / form / 变更方法端点），并且写入产生的 `Set-Cookie` 会被子请求合并回外层查询请求的响应。

---

## 1. 凭证注入的调用链

### 1.1 入口与两层 fetch 结构

`respond.js` 为每个请求（包括子请求）构造一个 `event.fetch`：

- `packages/kit/src/runtime/server/respond.js:245` — `create_fetch({ event, state, get_cookie_header, set_internal })`
- `packages/kit/src/runtime/server/fetch.js:18` — `create_fetch` 返回 `server_fetch` 的包装（`fetch.js:173-178`，`.catch(noop)` 防止流式响应产生未处理拒绝）。

`server_fetch`（`fetch.js:22-169`）分两层：

1. 先规范化**原始**请求 `original_request`（`normalize_fetch_input`，`fetch.js:186-192`），读出 `mode`（默认 `'cors'`）与 `credentials`（默认 `'same-origin'`，`fetch.js:27-29`）；
2. 调用用户的 `handleFetch` 钩子（默认实现是恒等透传，`instance.js:69`、`instance.js:85`），把真正的发送逻辑作为回调 `fetch` 传入（`fetch.js:31-34`）。

`handleFetch` 可以在回调里用**任意新的 `info`/`init`** 再次调用传入的 `fetch`。此时 `fetch.js:43-47` 会根据新入参重新计算 `mode` / `credentials`；若直接 `return fetch(request)`（文档推荐写法，`documentation/docs/30-advanced/20-hooks.md:127-137`），则沿用外层算出的默认值 `same-origin`。

### 1.2 发送前的统一处理

进入回调后（`fetch.js:35` 起）：

- 补 `origin` 头为外层 `event.url.origin`（`fetch.js:39-41`）；
- 按 Fetch 规范在 GET/HEAD 同源或 no-cors 跨域时删除 `origin`（`fetch.js:50-56`）；
- 随后以 `url.origin !== event.url.origin`（外加 `paths.base` 判定）为界分成**外部分支**与**内部分支**。

### 1.3 外部分支（跨源，含被改写到内网 API 的情况）

`fetch.js:60-80`：

```js
if (url.origin !== event.url.origin || /* base path 不匹配 */) {
    if (`.${url.hostname}`.endsWith(`.${event.url.hostname}`) && credentials !== 'omit') {
        const cookie = get_cookie_header(url, request.headers.get('cookie'));
        if (cookie) request.headers.set('cookie', cookie);
    }
    return fetch(request);
}
```

- **cookie 仅在目标主机名是应用主机名的子域时注入**（`www.example.com` → `api.example.com` 可以；兄弟域 `api.example.com` vs `www.example.com` 不行）。注入内容由 `get_cookie_header`（`cookie.js:189-218`）合成：请求自带 cookie 优先级最低，本次事件中 `cookies.set` 产生的新 cookie 按 domain/path 过滤后覆盖，`request` 上显式携带的 cookie 头优先级最高。
- **完全没有 `authorization` 注入逻辑**。`authorization` 的自动转发只存在于内部分支（见 1.4）。
- 若内网 API 与应用不同源（典型的 `handleFetch` 文档示例：`https://api.yourapp.com` → `http://localhost:9999`，`20-hooks.md:128-133`），且主机名不满足子域后缀关系，则**所有 cookie 与 authorization 都不会注入**——除非用户在 `handleFetch` 里手动 `request.headers.set(...)`。文档只记录了兄弟子域的 cookie 手动补救（`20-hooks.md:142-155`），**没有记录 authorization 的丢失**。

### 1.4 内部分支（同源，走 `respond` 递归）

`fetch.js:129-149`：

```js
if (credentials !== 'omit') {
    const cookie = get_cookie_header(url, request.headers.get('cookie'));
    if (cookie) request.headers.set('cookie', cookie);
    const authorization = event.request.headers.get('authorization');
    if (authorization && !request.headers.has('authorization')) {
        request.headers.set('authorization', authorization);
    }
}
```

- 同源时 cookie 无条件按 `get_cookie_header` 注入（无主机名后缀检查，因为同源）；
- 外层请求的 `authorization` 在子请求未自带时自动透传；
- 另注入默认 `accept: */*` 与外层 `accept-language`（`fetch.js:141-148`）；
- 然后 `internal_fetch(request, state)`（`fetch.js:150`、`199-223`）→ `fork_state_for_subrequest` → `respond(request, subrequest_state)`，即在进程内递归跑一遍完整 SvelteKit 请求管线。

### 1.5 凭证问题结论

| 改写场景 | cookie | authorization |
| --- | --- | --- |
| 同源内部路径（origin 不变） | 注入（`fetch.js:129-133`） | 透传（`fetch.js:135-138`） |
| 跨源 → 应用域的子域 | 注入，受 domain/path 过滤（`fetch.js:74-77`） | **丢失** |
| 跨源 → 兄弟域/无关域/裸 IP 内网地址 | **丢失**（除非钩子里手动设置） | **丢失** |

注意分支判定用的是**改写后**的 URL，而凭证来源（`event.request`、`new_cookies`）属于**改写前**的外层事件——分支选择与凭证来源之间没有任何"原始目标是同源"的记忆，这是凭证遗漏的结构性原因。

---

## 2. 子请求状态的调用链

### 2.1 状态对象与分叉

`packages/kit/src/runtime/server/state.js`：

- `create_request_state`（`state.js:30-45`）建立完整状态，其中 `transient_fields()`（`state.js:4-24`）列出**绝不带入分叉**的字段：
  - `headers`、整个 `remote` 缓存对象（`data/explicit/implicit/forms/requested/ignored/batches/live_iterators`）；
  - 六个上下文布尔标志：`is_in_remote_function`、`is_in_remote_form_or_command`、`is_in_remote_query`、`is_in_remote_prerender`、`is_in_render`、`is_in_server_load`。
- `fork_state_for_subrequest`（`state.js:51-57`）：浅拷贝父状态、覆盖全新瞬态字段、`depth + 1`。全仓唯一调用点是 `internal_fetch`（`fetch.js:204`，已用 grep 确认无其他调用方）。

保留下来的字段：`getClientAddress`、`platform`、`read`、`before_handle`、`emulator`、`prerendering`、`prerender_default`、`error`、`rerouted_url`。

### 2.2 分叉后的执行与上下文传播

- `internal_fetch`（`fetch.js:199-223`）带着 `subrequest_state` 调 `respond`；中止信号通过 `Promise.race` + `AbortError` 处理。
- `respond.js:240` 用 `state.depth > 0` 暴露 `event.isSubRequest`；`depth` 同时用于区分直接请求与子请求的 404/错误处理（`respond.js:736-752`）。
- 请求上下文通过 `with_request_store`（`exports/internal/server/event.js:58-69`）写入 AsyncLocalStorage（不支持 ALS 的运行时退化为同步槽）。子请求在 `respond.js:499` 用**分叉后的 state** 重新建立 store；端点执行时再以该 state 包一层（`endpoint.js:62`）。因此子请求内部 `get_request_store()` 读到的全部是重置后的标志——ALS 传播的是新 store，不会"回漏"父级标志。
- **`depth` 只有递增、没有上限检查**（grep 全仓未发现深度阈值）。同源子请求互相 fetch 理论上可无限递归，仅靠栈/资源耗尽终止。未见对此的防护。

### 2.3 子请求响应的 cookie 回并（写入通道）

`fetch.js:152-164`，内部 `respond` 返回后：

```js
for (const str of response.headers.getSetCookie()) {
    const { name, value, ...cookie_options } = parseSetCookie(str, { decode: (v) => v });
    const path = cookie_options.path ?? (url.pathname.split('/').slice(0, -1).join('/') || '/');
    set_internal(name, value, { path, encode: (value) => value, ...cookie_options });
}
```

- 子请求中端点/action 经 `event.cookies.set` 写入的 cookie 落在**子请求自己的** `new_cookies`（`get_cookies` 在每次 `respond` 中重新创建，`respond.js:186`），最终经 `add_cookies_to_headers`（`cookie.js:306-326`）进入子请求响应的 `Set-Cookie`；
- 外层 `event.fetch` 解析这些 `Set-Cookie`，通过外层闭包里的 `set_internal`（绑定的是**外层** `new_cookies`，`respond.js:186-250`）合并进外层请求；
- 外层请求结束时，这些 cookie 被附加到真正发给浏览器/远程调用客户端的响应（`respond.js:551`）。

这是一条**设计上有意为之**的回并通道（同源 fetch 模拟浏览器行为），但它不区分调用方是否处于只读上下文——第 3 节的绕过正是利用了它。注意：跨源外部分支（`fetch.js:79` 的 `return fetch(request)`）不经过这段回并逻辑，外部服务的 `Set-Cookie` 不会被合并。

---

## 3. 查询只读约束的调用链及其绕过

### 3.1 只读约束的三道防线

远程 query 函数通过 `run_remote_function(..., allow_cookies=false, ...)` 执行（`runtime/app/server/remote/query.js:83-89、103-111、165-173、290-292、333-335`），在 `shared.js:151-157` 中派生出受限事件与新状态：

1. **command 禁用**：`remote/command.js:69-78`——若 `state.is_in_remote_query` 或 `is_in_remote_prerender` 为真，抛 `remote_command_readonly`（`messages/server-errors.js:324-325`："Cannot call a command ... inside a query or prerender function"）。
2. **cookie 写禁用**：`shared.js:94-118`——`allow_cookies=false` 时派生事件的 `cookies.set/delete` 抛 `remote_cookie_forbidden`（`server-errors.js:344-345`）。对照：form 与 command 传 `true`（`remote/form.js:117-121`、`remote-functions.js:288-291、315-318`）。
3. **请求属性遮蔽**：`shared.js:121-131`——query 中访问 `event.url/params/route` 直接抛错，强制以参数传入。

`is_in_remote_query` 在 query 包装器里以 `{ ...state, is_in_remote_query: true }` 打开（`query.js:85、106、168、292、335`），prerender 同理（`prerender.js:136`）。

### 3.2 绕过路径（静态推演）

一次远程 query 调用的嵌套结构：

```
HTTP GET /[app]/remote/<id>          state.depth=0, is_in_remote_query=true（query.js 包装器设置）
└─ query 用户函数体内 event.fetch('/api/...', { method: 'POST' })
   └─ fetch.js:150 internal_fetch
      └─ fork_state_for_subrequest(state)          state.js:51-57
         ├─ depth: 1
         ├─ is_in_remote_query: false  ← 瞬态字段被整体重置
         ├─ is_in_remote_form_or_command: false
         └─ remote 缓存全部清空
      └─ respond(...) 以新 state 建立新 request store（respond.js:499）
         └─ 命中 POST 端点 / action / 内部远程路由
            ├─ 端点里调用 command()：command.js:69-78 的守卫读到 false → 放行
            ├─ cookies.set(...)：这是子请求自己的普通 cookies 对象，无 query 包装 → 放行
            └─ 任何 MUTATIVE_METHODS（POST/PUT/PATCH/DELETE，constants.js:20）端点逻辑 → 执行
   └─ 回到 fetch.js:152-164：子请求响应的 Set-Cookie 被 set_internal 合并进外层 query 请求
      └─ query 响应（remote-functions.js:350-356 的 JSON，cache-control: private, no-store）
         外层 respond.js:551 把合并来的 cookie 作为 Set-Cookie 一并发出
```

要点：

- 只读语义**完全依赖状态标志**，而标志在唯一的子请求分叉点被无条件清零；`event.fetch` 本身没有任何基于方法（GET/HEAD vs 变更方法）或父上下文的限制。
- query 的直接函数体内仍受三道防线保护（标志为真）；绕过需要"一层同源子请求"作为跳板。跨源外部 fetch 不回并 cookie，也不执行本应用代码，因此不构成此绕过，但可作为带外副作用（对外发起 POST）的通道——同样没有方法级限制。
- 分叉清掉 `remote` 缓存还有第二层后果：子请求里发生的远程函数登记不会回流到外层 `collect_remote_data`（`remote-functions.js:396-525`），外层查询的序列化数据看不到子请求内的 query 记录——数据面是隔离的，唯独 cookie 回并通道打通了写入面。
- CSRF 不是补充防线：子请求的 `origin` 被强制设为自身 origin（`fetch.js:39-41`），`is_csrf_forbidden`（`csrf.js:53-60`）与 `is_remote_forbidden`（`csrf.js:79-81`）都会放行。

### 3.3 影响评估

- **机密性/完整性**：只读 GET 语义被破坏。若应用代码在 query 中 fetch 内部写端点（开发者误以为 query 上下文的只读保证会传递），写入会真实落库，且产生的 cookie 会随"只读"响应下发给浏览器持久化。
- **前置条件**：需要应用自身存在"query 内 fetch 内部 URL"的代码模式；框架不直接面对匿名攻击者开放这条路径（远程 query 仍需通过正常的同源 remote 入口与鉴权）。它属于**安全不变量失效/沙箱边界穿孔**，而非直接的未认证 RCE 类漏洞。
- 同样的标志重置也影响 `is_in_remote_prerender`、`is_in_render`、`is_in_server_load`：例如 `command.js:80-82` 的 render 期禁令（`remote_command_render`）在渲染期发起的子请求内同样失效。

---

## 4. 可行修复的安全与兼容代价比较

### 4.1 问题一（凭证注入）

| 方案 | 做法 | 安全代价 | 兼容代价 |
| --- | --- | --- | --- |
| A. 维持现状 + 文档 | 在 `handleFetch` 文档补充 authorization 丢失说明及手动转发示例（cookie 的兄弟域补救已有文档，`20-hooks.md:142-155`） | 无变化；手动转发可能被开发者误用于不该收到凭证的目标，属人为风险 | 零代码变更；但每个受影响应用都要写样板代码，易漏 |
| B. 内部分支逻辑扩展到跨源 | 在 `fetch.js:74` 的外部分支，于 `credentials !== 'omit'` 时同样透传外层 `authorization`，并放宽/参数化 cookie 的子域检查 | **高**：自动向任意外部/内网 origin 发送持有者令牌，一旦 `handleFetch` 被 SSRF 式输入影响即构成凭证泄露；cookie 放宽子域检查会重引入框架当前刻意避免的"不知道 cookie 属于哪个域"问题（`fetch.js:72-73` 注释） | 修复面最广，但改变长期文档化的浏览器模拟语义，可能向原本收不到凭证的第三方端点突然发出凭证 |
| C. 记住"原始同源"身份 | 在外层记录 `original_request` 的 origin 是否与 `event.url` 同源；仅当**原始请求同源**、仅被 `handleFetch` 改址时，按内部分支规则注入凭证 | 中：凭证目标仍由钩子决定，但把自动注入限定在"开发者原本就期望同源凭证"的请求上，泄露面显著小于 B；需要防止钩子用完全无关的新 `info` 套取该待遇（应只对透传/改址的同一请求生效） | 语义可解释为"凭证跟随原始请求模式而非改写后 URL"，与浏览器 `credentials` 模型最接近；边界情形（钩子换 init、显式 credentials）需要细测 |
| D. 显式可信目标配置 | 新增配置（类似 csrf `trusted_origins`）声明允许接收凭证的内部 origin，外部分支对名单内目标注入 cookie+authorization | 低且可控：名单制，默认不放行；审计面清晰 | 新公共配置面、迁移成本；未配置的应用仍需手动处理 |

**倾向**：短期 A（补齐文档，authorization 缺口目前完全未记录）；中期 C 或 D。B 不建议作为默认行为。

### 4.2 问题二（只读绕过）

| 方案 | 做法 | 安全代价 | 兼容代价 |
| --- | --- | --- | --- |
| A. 安全标志跨分叉传播 | 把 `is_in_remote_query` / `is_in_remote_prerender`（以及可能的 `is_in_render`）从 `transient_fields` 移出或在 fork 时显式继承，使子请求内的 command/cookie 守卫继续生效 | 直接关闭命令与 cookie 写入面；缓存隔离（`remote` 对象重置）保持不变，两个关注点解耦 | 可能打破已依赖"query 内 fetch 内部 POST 端点"的应用——但该依赖本身建立在未文档化的绕过行为上；需跑全量集成测试评估 |
| B. fetch 边界方法门控 | 在 `create_fetch` 内读取父 state，只读上下文中对变更方法（`MUTATIVE_METHODS`）直接抛错；GET/HEAD 子请求保留 | 覆盖端点直接写入，且不依赖被调用方是否自觉检查标志；但不阻止 GET 端点产生副作用（HTTP 语义层面无法强制） | 限制更硬，可能误伤 query 中合法的内部 POST 取数模式；错误信息与现有 `remote_command_readonly` 体系需要统一 |
| C. 仅切断回并通道 | 父上下文为只读时，跳过 `fetch.js:152-164` 的 `Set-Cookie` 合并（或对变更方法子请求整体拒绝回并） | 改动最小、定位最准，阻止"写入响应带出 cookie"；但子请求内部的写入副作用本身仍然发生，属于不完整修复，宜作为纵深防御一环 | 对正常同源 fetch 的 cookie 行为无影响（仅只读父上下文生效） |
| D. 重构瞬态字段分层 | 将"缓存/注册簿隔离"与"安全上下文标志"拆成两类字段，fork 只重置前者；安全标志随请求树继承并可在嵌套中单调收紧 | 结构上最干净，顺带修复 render/server_load 标志同类问题 | 改动面最大，需要审计全部六个标志的预期语义与 `query.js`/`prerender.js`/`load_data.js:81`/`render.js:181` 的包装点 |

**倾向**：A + C 组合（继承安全标志堵住命令/cookie API，回并门控兜底响应面），B 作为可选的更强硬策略；D 是长期方向。任何方案都应同步增加针对"query → 同源 POST 子请求"的回归测试（当前 `fetch.spec.js` 仅覆盖重定向，grep 未发现只读/分叉相关测试）。

### 4.3 两个问题的交汇注意点

- 若按 4.1-C 让改址请求保留原始同源凭证，则 3.2 的子请求跳板将同时携带来自外层的真实 cookie/authorization 去访问内部写端点——修复问题一时必须确保问题二的门控先行，否则两个弱点会叠加放大。
- `handleFetch` 的钩子入参 `event` 是外层事件（`fetch.js:32`），钩子内可读到外层全部凭证；任何方案都无法约束钩子本身主动外发凭证，边界应放在"框架自动注入"这一层。

---

## 5. 关键代码索引

| 主题 | 位置 |
| --- | --- |
| server fetch 总分发 | `packages/kit/src/runtime/server/fetch.js:18-179` |
| 跨源 cookie 子域检查（无 authorization） | `packages/kit/src/runtime/server/fetch.js:60-80` |
| 同源 cookie + authorization 注入 | `packages/kit/src/runtime/server/fetch.js:129-149` |
| 子请求 Set-Cookie 回并 | `packages/kit/src/runtime/server/fetch.js:152-164` |
| 内部递归与分叉调用 | `packages/kit/src/runtime/server/fetch.js:199-223` |
| 瞬态字段清零 / depth 递增 | `packages/kit/src/runtime/server/state.js:4-24、51-57` |
| `event.isSubRequest` | `packages/kit/src/runtime/server/respond.js:240` |
| query 只读标志打开 | `packages/kit/src/runtime/app/server/remote/query.js:85、106、168、292、335` |
| command 只读/方法/render 守卫 | `packages/kit/src/runtime/app/server/remote/command.js:69-83` |
| query 的 cookie 禁用与事件遮蔽 | `packages/kit/src/runtime/app/server/remote/shared.js:87-140` |
| 变更方法清单 | `packages/kit/src/constants.js:20` |
| cookie 合成与回并实现 | `packages/kit/src/runtime/server/cookie.js:189-218、228-263、306-326` |
| CSRF / remote origin 校验 | `packages/kit/src/runtime/server/csrf.js:53-81` |
| 文档化的 cookie 限制与手动补救 | `documentation/docs/30-advanced/20-hooks.md:140-155` |

---

## 6. 尚未取得实证的结论（仅静态推演，需运行时验证）

1. **未做任何运行时复现**。第 1.5 节凭证丢失矩阵与第 3.2 节绕过链均由代码走读推出，未构造最小应用实际发起 `handleFetch` 改址与 query→POST 子请求；建议补两类集成测试：(a) 改址跨源请求的发出头抓包断言；(b) query 内同源 POST 子请求后对 command 调用、cookie 下发的断言。
2. **`new Request(url, request)` 的凭证模式继承**依据 Fetch 标准推断（`request` 作为 init 时复制 `credentials`/`mode`），未在各目标运行时（Node undici、Cloudflare workers、Deno）实测；不同运行时对 `Request` 克隆头的不变性处理也未验证。
3. **未深度审计 `handleFetch` 二次调用时 `info !== original_request` 分支**（`fetch.js:43-47`）在各种入参组合（URL 对象、字符串、新 Request）下 `credentials` 的实际取值，仅确认了默认 `'same-origin'` 路径。
4. **无限递归深度**：确认 `depth` 无上限检查，但未实测栈增长曲线与各运行时的失败形态（栈溢出 vs 优雅 500）。
5. **兼容性影响范围未知**：方案 4.2-A/B 是否打破真实应用模式，需依赖全量集成测试（`pnpm test:kit`，10–30 分钟级）与 changeset 生态反馈，本文未运行。
6. **`is_in_render` / `is_in_server_load` 被分叉重置的安全后果**仅做了类比推断（`command.js:80-82` 守卫在子请求内失效是代码事实，但是否存在可利用的应用代码模式未验证）。
7. ** prerender 路径的等价绕过**（`is_in_remote_prerender` 同样被清零、`prerender.js:136`）未结合适配器的预渲染实现验证其可达性。
8. 文档（`20-hooks.md:140-142`）声称遵循"浏览器凭证模型"，但浏览器在跨源 `same-origin` 模式下**根本不会发送 cookie**，而框架在子域场景会发送——文档与实现的这处措辞偏差是否为有意设计，未从 git 历史或 issue 取得佐证（相关文件 `git log` 仅见文档提交，特性引入历史未追溯）。
