# 惰性文件对象（LazyFile）品牌检查与原型代理冲突分析

> 分析对象：`packages/kit/src/runtime/form-utils.js`（远程 `form` 函数的二进制表单序列化/反序列化）
> 运行环境实测：Node v24.23.0（内置 undici 8.x）。workerd / 浏览器 / Bun / Deno 的行为基于 WebIDL/Fetch 标准推断，已在文末「尚未证实的边界」中逐条标注。

## 1. 问题概述

增强表单（`enhance`）提交时，文件不再走浏览器原生的 `multipart/form-data`，而是被打包进 SvelteKit 自定义的 `application/x-sveltekit-formdata` 二进制格式。服务端反序列化时，每个文件被还原成一个**自定义类 `LazyFile` 的实例，再包一层只有 `getPrototypeOf` 陷阱的 `Proxy`**（`form-utils.js:443-448`）：

```js
return new Proxy(new LazyFile(name, type, size, last_modified, get_chunk, offset), {
	getPrototypeOf() {
		// Trick validators into thinking this is a normal File
		return File.prototype;
	}
});
```

这个对象在「自己的方法」上工作正常，但它**不是一个真正的 `File`/`Blob`**——没有 Web 平台要求的内部槽（`[[Blob]]` 状态）。原型代理只能骗过基于原型链的 `instanceof`，骗不过基于内部槽的 WebIDL 品牌检查。一旦用户代码把它当作真实文件**转发**（`fetch`/`Request`/`Response`/`FormData`）或通过**原型方法**读取，不同运行时会出现三类故障：

1. **内容退化为对象文本**：严格运行时不把它识别为 Blob，落入 BodyInit/FormData 的字符串分支，`String(file)` 产出 `"[object Object]"`，文件字节被这 15 个字符替换。
2. **原型方法直接抛 `TypeError`**：`File.prototype.text.call(file)`、`Blob.prototype.stream.call(file)` 等触发 `ERR_INVALID_THIS` / "must be of type Blob"。
3. **`slice()` 产物连 `instanceof File` 都失败**：`LazyFile.slice()` 返回的是**未包代理的裸 `LazyFile`**（`form-utils.js:585-594`），原型链上没有 `File.prototype`，zod/valibot 的 `instanceof File` 校验直接拒绝。

## 2. 完整调用链

### 2.1 增强路径（二进制格式，产出 LazyFile 代理）

```
浏览器 submit 事件
└─ form.svelte.js: handle_submit()
   ├─ new FormData(form, submitter)                         // 浏览器原生 File
   ├─ convert_formdata() → POJO（保留原生 File 实例）
   ├─ serialize_binary_form(data, meta)                     // form-utils.js:196
   │   ├─ devalue.stringify 的 File reducer 记录 [name,type,size,lastModified,index]
   │   ├─ 小文件按 size 排序、生成文件偏移表
   │   └─ new Blob([版本头, 头长度, 偏移表长度, devalue 头, 偏移表, file1, file2, ...])
   └─ remote_request(url, { headers:{'Content-Type': BINARY_FORM_CONTENT_TYPE}, body: blob })
        │
        ▼  HTTP: application/x-sveltekit-formdata
服务端 remote-functions.js
├─ handle_remote_form_post()  / handle_remote_call()(case 'form')
└─ deserialize_binary_form(request, form_id)                // form-utils.js:255
   ├─ content-type === BINARY_FORM_CONTENT_TYPE 分支
   ├─ request.body.getReader() → get_chunk() 分块链（串行读取，见 §3）
   ├─ 读 7 字节定长头 → 读 devalue 头 → 读文件偏移表
   ├─ devalue.parse(..., { File: (meta) => new Proxy(new LazyFile(...), {getPrototypeOf}) })
   └─ 后台 drain 循环把整个 request body 读完（form-utils.js:484-490）
        │
        ▼
用户 form 函数收到的 input.xxx = Proxy<LazyFile>
```

### 2.2 非增强 / 原生路径（产出平台真实 File）

同一份 `deserialize_binary_form` 在 content-type 不匹配时走另一个分支（`form-utils.js:256-262`）：

```js
if (request.headers.get('content-type') !== BINARY_FORM_CONTENT_TYPE) {
	const form_data = await request.formData();       // 平台原生 multipart 解析
	const data = convert_formdata(form_id, form_data);
	check_gaps(data);
	return { data, meta: {}, form_data };              // form_data 非 null
}
```

- 普通浏览器原生提交（无 JS / `enhance` 未接管 / `target="_blank"`）：multipart 由运行时解析，`data` 里是**带真实内部槽的平台 `File`**，同时第三个返回值 `form_data` 是原生 `FormData`。
- 增强路径固定返回 `form_data: null`（`form-utils.js:492`；测试 `form-utils.spec.js:288` 显式断言这一点），用户拿不到可转发的原生 FormData。

两条路径在 `remote-functions.js:278` 与 `:598` 汇合，用户函数签名 `fn(input, meta, form_data)` 对此无感知——同一个 `input.photo` 字段，在两条路径下类型行为不同。

### 2.3 读取链路涉及的关键组件

| 组件 | 位置 | 职责 |
|---|---|---|
| `get_chunk(index)` | `form-utils.js:308-319` | 把 `reader.read()` 串成 Promise 链缓存到 `chunks[]`，保证同一时刻只有一个 pending read（workerd 禁止并发读） |
| `read_range(get_chunk, offset, length)` | `form-utils.js:509-525` | async generator，按字节区间从分块中 `subarray` 出所需片段，数据不足时提前结束 |
| `LazyFile.stream()` | `form-utils.js:596-609` | 用 `read_range` + `stream_from_iterable` 现建 `ReadableStream`；游标不足 size 时抛 `incomplete file data` |
| `LazyFile.arrayBuffer()` | `form-utils.js:559-562` | `new Response(this.stream()).arrayBuffer()`，结果缓存在私有 `#buffer` |
| 后台 drain | `form-utils.js:484-490` | 反序列化返回后继续把 body 全部读完，防止连接挂起 |

## 3. 流式读取机制与「惰性」的真实边界

### 3.1 分块与区间读取

- 网络读取被 `read_chunk()` 合并到至少 `MIN_CHUNK_SIZE = 16 KiB`（`form-utils.js:184, 277-302`），限制缓存块数量与传输分片方式解耦。
- `get_chunk` 通过 `previous.then(read_chunk)` 链接 Promise（`:313-316`），既保证 workerd 要求的串行读，又让任意文件按索引随机访问时自动排队、且已读块被 `chunks[]` 缓存复用。
- `LazyFile` 只持有 `(get_chunk, offset, size)`，**构造时不触碰文件字节**；`stream()` 每次调用都新建一条 `read_range` 流，可重复消费（与原生 File 一致）；`arrayBuffer()/text()/bytes()` 首次读取后缓存于 `#buffer`，之后走缓存。

### 3.2 「惰性」并不等于「不全量缓冲」

需要明确一个容易误解的点：**当前实现避免的是「每个文件各自物化一份字节副本」，而不是避免整个请求体驻留内存。**

- 反序列化尾部的后台 drain（`:484-490`）会无条件把 request body 读完；所有 chunk 都被 `chunks[]` 持有。
- 即使 form 函数完全不碰文件，整个上传体仍会进入内存（否则底层连接无法释放/复用）。
- 真正省下来的是：`LazyFile.arrayBuffer()` 之前没有按文件做拼接/拷贝；多个文件共享同一份 chunk 缓存，`slice()` 只是改 offset/size 的零拷贝视图。

因此「不把文件退化为全量缓冲」的修复约束，准确含义是：**不能在反序列化时（或每次转发时）对每个文件做一次完整字节拼接与额外拷贝**，而不是要求请求体不落内存——后者在现有 drain 架构下本来就做不到。

### 3.3 与真实 File 的行为差异（Node 24 实测）

| 检查 / 操作 | 真实 `File` | `Proxy<LazyFile>`（未 slice） | 裸 `LazyFile`（slice 产物） |
|---|---|---|---|
| `x instanceof File` / `instanceof Blob` | ✅ | ✅（getPrototypeOf 陷阱） | ❌ **false** |
| `Object.getPrototypeOf(x) === File.prototype` | ✅ | ✅ | ❌（LazyFile.prototype） |
| `Object.prototype.toString.call(x)` | `[object File]` | `[object Object]` ❌ | `[object Object]` ❌ |
| 自有属性枚举 `Object.keys` | `[]`（全在原型上） | 10 个自有可枚举属性 ❌ | 同左 |
| `x.text()` / `arrayBuffer()` / `bytes()` | ✅ | ✅（bind 过的自有方法） | ✅ |
| `File.prototype.text.call(x)` | ✅ | ❌ `TypeError: Value of "this" must be of type Blob` | ❌ 同左 |
| `Blob.prototype.stream.call(x)` | ✅ | ❌ `TypeError` | ❌ |
| `x.slice(...)` 的返回类型 | 原生 `Blob`（`instanceof Blob` ✅，`instanceof File` ❌，tag 为 `[object Blob]`） | 裸 `LazyFile`：`instanceof Blob`/`File` **均为 false** ❌ | 同左 |
| `structuredClone(x)` | ✅ | ❌ `DataCloneError: #<LazyFile> could not be cloned.` | ❌ |
| `new Response(x)`（Node undici） | 字节流 | 巧合可用（见 §4.2），但 content-type 取自有 `type` | — |
| `String(x)` / 模板字符串 | 有 `Symbol.toStringTag` 路径 | `"[object Object]"` | `"[object Object]"` |

构造器里的 `this.xxx = this.xxx.bind(this)`（`:550-556`，注释自承 "TODO - hacky, required for private members to be accessed on proxy"）是因为私有字段 `#get_chunk/#offset/#buffer` 必须以真实 LazyFile 为 receiver；Proxy 没有 get 陷阱，方法经原型查找拿到 bind 后的函数后调用才不会把 Proxy 自身作为 receiver。

## 4. 品牌检查与原型代理冲突的机理

### 4.1 两套「是不是 Blob」的判定

Web 平台对 Blob/File 的品牌检查有两种实现流派：

1. **内部槽检查（标准 WebIDL 品牌检查）**：浏览器与 workerd 的原生实现检查对象是否携带 `[[Blob]]` 内部槽。Proxy 包装的普通类实例不可能拥有该槽，检查失败。
2. **`Symbol.hasInstance` / 原型链检查**：Node 的 undici 在 `webidl.is.Blob = MakeTypeAssertion(Blob)` 中实现为 `Function[Symbol.hasInstance](I, O)`（undici 8.10.2 `lib/web/webidl/index.js:113-115, 533-535`），即等价于 `O instanceof Blob`。getPrototypeOf 陷阱正好能骗过它。

这解释了同一对象在不同运行时的分裂表现：代理的「谎言」只对第二流派有效。

### 4.2 转发时的「对象文本」退化路径

以 undici 的 `extractBody`（`lib/web/fetch/body.js:40-64`）为例：

```js
if (webidl.is.ReadableStream(object)) { ... }
else if (webidl.is.Blob(object)) { stream = object.stream(); }   // 真实 Blob 走这里
else {
	// 其它对象：后续 switch 落到字符串/BufferSource 分支，USVString(object) → String(object)
}
```

- **Node undici（实测，宽松流派）**：`instanceof Blob` 被陷阱骗过，走 Blob 分支调用自有 `stream()`，`new Response(proxy)` 与 `new Request(..., {body: proxy})` 能拿到正确字节；`FormData.append('f', proxy)` 同样把它当 Blob 存入（实测 `get()` 返回 LazyFile 且内容正确）。这也是现有单测「LazyFile methods」全绿、问题被掩盖的原因——测试只覆盖自有方法和 Node 下的 `new Response(file.stream())`（注意传的是 `file.stream()` 的返回值，不是 file 本身，`form-utils.spec.js:375`）。
- **严格流派（workerd/浏览器，规范推断）**：内部槽检查失败 → 不当 Blob → BodyInit 走字符串转换，`String(proxy)` 因无 `Symbol.toStringTag` 得到 `"[object Object]"`；`FormData.append` 同理把它转成字符串字段。最终 multipart/请求体里文件位置是 15 字节的对象文本，**静默损坏、不抛错**——这是最危险的模式。
- **跨 realm 场景**：即便在宽松流派里，若代理的 `File.prototype` 与执行品牌检查的 `File` 构造器来自不同 realm（不同 vm/隔离环境），`instanceof` 也会失效。当前 SvelteKit 同进程内 realm 一致，暂未触发。

### 4.3 原型方法调用的必然失败

`LazyFile.prototype` 与 `File.prototype` 是两条原型链，代理只改了**链顶**（`Object.getPrototypeOf(proxy) === File.prototype`），target 自身的方法查找先命中自有属性，所以自有 bind 方法可用；但任何人显式调用 `File.prototype.text.call(file)`、或库内部以 `Blob.prototype.stream` 引用调用时，原生方法以 proxy 为 receiver 做内部槽品牌检查，立即 `TypeError`。实测 Node 24 下 `File.prototype.text.call(proxy)` 与 `Blob.prototype.stream.call(proxy)` 均抛错。

### 4.4 `slice()` 的代理丢失（确定性 bug，与运行时无关）

`LazyFile.slice()`（`:571-595`）`new LazyFile(...)` 后直接返回，没有重新套 Proxy：

```js
const file = new LazyFile(this.name, contentType, size, this.lastModified, this.#get_chunk, this.#offset + start);
return file;   // 裸实例，Object.getPrototypeOf(file) === LazyFile.prototype
```

实测 `file.slice(1,5) instanceof File === false`。而 zod v4 的文件校验编译产物就是裸 `if (!(x instanceof File)) return INVALID;`（zod 4.6.7 `src/v4/core/compile.ts:2144`），valibot 同属 instanceof 流派。也就是说**对切片做 schema 校验在任何运行时都失败**，连 Node 宽松路径也不例外。此外真实 `File` 的 `slice` 返回 Blob（`instanceof Blob` 为 true），当前实现连这一点也不满足。

## 5. 修复方案

设计约束（来自需求与现有架构）：

- 不在反序列化时把每个文件物化为全量字节缓冲、不引入每文件额外拷贝；
- 对用户保持完整 `File` 接口（`name/type/size/lastModified/webkitRelativePath/arrayBuffer/bytes/text/stream/slice` + `instanceof File/Blob` + toStringTag + 可转发 + 可结构化克隆）；
- 兼容 Node ≥ 22.17、workerd、浏览器、Bun、Deno。

先排除两个看似直接、实则不可行的方向（均已实测）：

- ❌ `new File([readableStream], name)`：ReadableStream 不是合法 `BlobPart`。Node 实测会把流字符串化成 `"[object ReadableStream]"`（size 变成 23），规范同样不允许。
- ❌ 给 LazyFile 补上全部 Proxy 陷阱（has/ownKeys/getOwnPropertyDescriptor/Symbol.toStringTag…）：内部槽无法在用户态伪造，严格运行时的品牌检查依旧失败；且 `structuredClone`、平台 multipart 序列化等没有可拦截的 JS 入口。

### 方案 A（推荐）：保留惰性流式主体 + 补齐接口契约 + 显式物化出口

分三层修复，全部维持「按需读字节、不预缓冲」：

1. **修复 `slice()` 的代理丢失（最小、确定性修复）**
   把 Proxy 包装抽成工厂 `lazy_file(...args)`，`slice()` 返回 `lazy_file(...)` 而非裸实例；并让切片原型语义对齐原生（原生 `File.slice` 返回 Blob，可让工厂按 slice 场景选择原型，至少保证 `instanceof Blob/File` 一致）。此改动单独就能消除 §4.4 的跨运行时硬 bug。

2. **补齐可在用户态可靠实现的 File 契约**
   - 定义 `Symbol.toStringTag`（getter 返回 `'File'`），使 `Object.prototype.toString.call(file) === '[object File]'`、`String(file)` 不再是无信息的 `[object Object]`；注意这不会让严格运行时把它当 Blob，但能让错误信息/日志/序列化可辨识。
   - 属性描述符对齐原生：`name/type/size/lastModified/webkitRelativePath` 改为原型/getter 形式而非实例可枚举数据属性（原生 `Object.keys(file)` 为空），避免 `{...file}`、`JSON.stringify(file)` 泄露内部形状。
   - 保留 bind 方案或改用闭合工厂（不依赖私有字段 + bind），消除 "hacky" TODO。

3. **提供显式、按需的真实 File 物化方法，并给转发场景一条流式正路**
   - 新增 `async toFile()`（命名可议，避免与现有接口冲突）：内部 `new File([await this.arrayBuffer()], name, {type, lastModified})` 产出带真实内部槽的平台 File，供 `structuredClone`、严格运行时下的 `FormData.append`/`fetch` body 使用。**只在用户显式调用时物化**，默认路径仍零拷贝惰性；物化结果可缓存（与 `#buffer` 复用同一份字节，不产生第二份副本）。
   - 文档与类型指引中明确两种转发写法：
     - 流式（首选，不缓冲）：`fetch(url, { method:'POST', body: file.stream(), headers:{'content-type': file.type} })`——`stream()` 是 ReadableStream，所有运行时的 BodyInit 都原生支持；
     - 需要 multipart/真实 File 时：`const fd = new FormData(); fd.append('photo', await file.toFile());`。
   - 在严格运行时下，若检测到对象被隐式字符串化的高风险用法无法拦截，至少在 DEV 增加告警（例如通过 `Symbol.toPrimitive` 抛带指引的错误，阻止静默的 `[object Object]` 损坏——把静默 corruption 变成显式报错）。

这套方案的权衡：严格运行时里「拿到一个本身就能直接 `fetch(body=file)` 的对象」与「完全不缓冲字节」在用户态不可兼得（见 §6），方案 A 把选择权显式交给用户，默认保持惰性，需要真实品牌时付一次按需物化成本。

### 方案 B（备选，简化语义）：读取时即物化为真实 File

在 devalue 的 File 还原回调里直接基于区间字节 `new File([bytes], ...)`：

- 优点：得到 100% 平台兼容的真实 File，品牌检查、`structuredClone`、所有转发路径天然正确，可删除整个 LazyFile/Proxy 机制。
- 缺点：每个文件在反序列化阶段就完整拼接一份字节。实测 `new Blob([parts])` 会建立独立快照（构造后再突变源 `Uint8Array`，blob 内容不变），即文件字节与网络 chunk 缓存不再共享存储；多文件场景产生 N 份文件级副本，违背惰性设计初衷，大文件上传的内存峰值回到「按文件全量」模式（快照建立的确切时机——构造时还是首次读取时——随运行时而异，见 §6.6）。
- 适用条件：若团队评估后认为后台 drain 本就让全量 body 驻留内存（§3.2），按文件拷贝的增量成本可接受，则 B 是维护成本最低、兼容性最彻底的选择。

### 方案 C（不推荐）：依赖运行时私有 API 伪造内部槽

利用 Node `Blob` 内部状态或 undici 非公开接口手工构造带槽对象。跨运行时不可移植、随版本破裂，违反框架的多运行时支持目标，仅列出以排除。

### 测试补全（任一方案都应新增）

现有 `form-utils.spec.js:351` 的「LazyFile methods」只测自有方法。应补充：

- `slice()` 产物的 `instanceof File/Blob` 与 toStringTag；
- `Object.prototype.toString.call(file)`、`Object.keys(file)` 形状；
- `File.prototype.text.call(file)` 的预期行为（方案 A 下要么可用要么有明确报错路径）；
- `FormData.append` 后 `get()` 的类型与字节完整性（Node 宽松路径先锁住，严格运行时通过 platform-test 矩阵覆盖）；
- `structuredClone`（方案 A 经 `toFile()` 后）；
- 转发往返：`new Request(url,{body: file.stream()})` 字节一致性。

## 6. 尚未证实的边界

1. **workerd（Cloudflare Workers）的实际退化表现未在本环境实测**：仓库未安装 workerd/wrangler。§4.2 中「严格内部槽检查 → 落入字符串分支 → 静默写入 `[object Object]`」是依据 WebIDL 品牌检查规范与 Fetch/FormData 标准转换算法的推断；具体是静默字符串化还是抛 `TypeError`，需在 workerd 实测确认（也可能随 compatibility-date 变化）。建议用 `packages/kit` 的 platform-test 矩阵补一条 Workers 用例。
2. **Bun / Deno 的品牌检查流派未实测**：CI 含 Bun（adapter-bun，`.github/workflows/ci.yml:72-76`），但其 `Response`/`FormData` 对代理对象是走 hasInstance 还是内部槽，需分别验证；Deno 同理。
3. **浏览器内行为不适用但需确认边界**：LazyFile 只在服务端反序列化产生，浏览器代码不会直接收到它；但 SSR/同构工具库（用户在 `.svelte`/通用模块里跑的校验）若在浏览器侧复现同一对象形状，表现可能不同。
4. **跨 realm 的 `instanceof` 失效未在真实集成链路复现**：vm 实验中把两侧 `File` 显式设为同一构造器时通过；真实多 vm/隔离场景（某些 adapter 的模块隔离、worker_threads 边界）下 getPrototypeOf 陷阱指向的 `File.prototype` 与校验方 realm 不一致时会失败，实际触发概率与框架内 realm 模型需进一步确认。
5. **后台 drain 与文件读取的竞争/背压细节**：drain 与 `LazyFile.stream()` 共享同一 `get_chunk` 链，单读串行约束成立；但在 form 函数长时间不消费文件、drain 已把全部 chunk 缓存后，超大上传的内存上限、以及客户端中断（request.signal abort）后 `read_range` 是否及时取消、`incomplete file data` 与 abort 的交互，未做压力实测。
6. **`toFile()` 物化与 `#buffer` 的拷贝次数及快照时机**：方案 A 设想 `arrayBuffer()` 缓存与 `new File([buffer])` 尽量复用同一份字节。Node 实测 `new Blob([u8])` 后突变源数组，blob 内容不变，说明平台会建立独立快照（不与源共享存储）；但快照是在构造时立即拷贝还是首次读取时才固化，未逐运行时核实，「零额外拷贝」目标在严格运行时下可能仍需至少一次拷贝。
7. **0 长度文件与极端分片**：偏移表允许 0 长度文件（排序时以 size 为次级键，`:467`），空文件的 `stream()`/`toFile()`/转发在各运行时下的行为未实测；`read_range` 在 offset 恰好落在 chunk 边界时的 subarray 边界只经单测间接覆盖。
8. **`Symbol.toPrimitive` 拦截的副作用面**：方案 A 建议在隐式字符串化时抛错，但部分库（日志、querystring 序列化、某些 APM）可能预期对象可字符串化，主动抛错可能带来新的兼容性回归，需要生态验证。
9. **devalue 还原回调中抛错与 400 错误映射**：若在 File 还原回调内做物化/校验失败，错误经 `deserialize_error`（400）还是 500 传播、与现有 `invalid file metadata` 校验的关系，未梳理实测。
