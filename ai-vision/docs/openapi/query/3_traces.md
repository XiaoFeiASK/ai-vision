# OpenAPI Trace 接口

Trace 接口用于查询 Agent 执行轨迹、轨迹详情、Span 列表与 Span 详情。

## 1. 通用路径参数

| 参数 | 说明 |
|---|---|
| `space_id` | Space UUID，必须与 API Key 所属 Space 一致 |
| `agent_product` | Agent 产品标识，例如 `ClaudeCode` |
| `trace_id` | Trace ID，支持接口返回的 trace id |
| `span_id` | Span ID |

通用 Header：

```http
Authorization: Bearer <API_KEY>
Content-Type: application/json
```

## 2. 查询 Trace 列表

```text
POST /openapi/v1/spaces/{space_id}/agents/{agent_product}/traces/list
```

常用 body：

```json
{
  "page": 1,
  "limit": 20,
  "from": "2026-06-29T00:00:00+08:00",
  "to": "2026-06-30T23:59:59+08:00",
  "env": "Default",
  "username": "100001",
  "filters": [
    {"field": "resource.attributes.ant.agent.scene", "op": "=", "value": "chat"}
  ]
}
```

curl：

```bash
curl -sS -X POST "${BASE_URL}${OPENAPI_PREFIX}/spaces/${SPACE_ID}/agents/${AGENT_PRODUCT}/traces/list" \
  -H "Authorization: Bearer ${API_KEY}" \
  -H "Content-Type: application/json" \
  --data @- <<JSON
{
  "page": 1,
  "limit": 20,
  "from": "${FROM_TIME}",
  "to": "${TO_TIME}",
  "env": "Default"
}
JSON
```

### 2.1 原生列表的预览与后台准备

原生自动模式下，普通列表只返回本页摘要和 `ioPreview`。输入与输出预览各最多 1,024 个字符，`inputTruncated` 和 `outputTruncated` 标记对应内容是否截断。关键词可能命中预览以外的内容。需要完整内容时，可打开单条 Trace 详情，或按第 3 节显式请求批量补充。

单条 Trace 超过读取或摘要额度时，支持此功能的原生数据源会在可确认归属后返回 `summaryPartial=true` 和原因 `summaryReason`。此行保留所选字段中可核实的 ID、时间和 Span 数等信息。名称和状态仅作展示参考，不可用的字段可能为 `null`，不返回 `ioPreview`。

后台准备结果时，字符串排序最多比较前 990 个 UTF-8 字节。超过此长度且前缀相同的值按 Trace ID 同向排序。筛选仍使用完整值，排序键超长不会丢掉命中项或预览。若筛选已经确认命中，只有展示行或候选值超限，核对归属与数据版本后该行仍计入总数。

授权时间窗内的部分摘要数量见 `meta.partialItems`。如果筛选依赖无法读取的内容，`meta.incompleteItems` 表示无法判断是否命中的条数，此时 `meta.complete=false`，分页和 `totalItems` 只包含已确认命中项。若刷新后当前页超过 `totalPages` 且 `totalItems` 大于零，请保留筛选条件并请求最后一页。某个维度的候选值达到 500 个时，`meta.unavailableFacets` 列出暂停提供建议的维度，已指定的条件仍生效。

索引暂时无法回答查询时，服务端会在后台准备结果。例如，首次提交 `{"env":"Default"}` 时未指定起止时间，可能收到以下响应。

```http
HTTP/1.1 503 Service Unavailable
Retry-After: 2
Content-Type: application/json

{"code":3039,"message":"Trace summaries are being prepared","data":{"from":1790980000000,"to":1790990000000,"reason":"preparing"}}
```

至少等待 `Retry-After` 指定的秒数，向相同路径再次 POST。保留原筛选、排序、分页和 URL 参数，将返回的 `data.from` 和 `data.to` 同时写入请求体，单位为毫秒。即使首次只省略一个边界，重试时也应使用这两个固定值。

```json
{"env":"Default","from":1790980000000,"to":1790990000000}
```

设置轮询次数或等待时间上限。当前查询完成前不要把结束时间推进到“现在”，也不要用响应中的 `query_id` 替换原条件。探测新数据时，等本轮拿到成功的空列表后再推进时间窗口。切换 Space 或 Agent 时开始新查询。

| HTTP 与业务码 | 调用方处理 |
|---|---|
| 503 / `3039` | 准备中，按上面的步骤等待并复用时间窗口。其他 503 不能据此判定为准备中。 |
| 429 / `3037` | 查询繁忙，最多自动重试一次；有 `Retry-After` 时按该值等待，缺失时使用通用重试提示。保留已固定的窗口。凭据限流另用 `4029`。 |
| 409 / `3040` | 本轮准备失败，停止自动轮询并检查 `data.reason`。此时没有可用的部分结果。 |
| 400 / `3041` | 后台准备跨度超过 31 天。缩短到 31 天以内（含 31 天）再提交。可直接由索引回答的查询仍使用服务端配置的跨度。 |

## 3. 查询 Trace 列表并内联 I/O / usage

列表接口可通过 query 参数额外加载 I/O 与 usage：

```text
POST /openapi/v1/spaces/{space_id}/agents/{agent_product}/traces/list?io=true&usage=true
```

说明：

- 两种补充查询均跳过标有 `summaryPartial=true` 的行，每种最多读取本页前 50 条有标识的普通 Trace。其余详情读取仍受单次响应和累计读取额度限制。
- `io=true` 在列表成功后额外查询输入和输出，分别放入 `input` 和 `output`。
- `usage=true`：服务端会尝试额外查询并在 view 层组装 provider 支持的 Token usage；当前 provider 无可用 trace usage 数据时不会伪造 usage 字段。
- 过滤条件与普通 Trace 列表保持一致。

## 4. 查询 Trace 详情

```text
GET /openapi/v1/spaces/{space_id}/agents/{agent_product}/trace/{trace_id}/detail
```

curl：

```bash
curl -sS -G "${BASE_URL}${OPENAPI_PREFIX}/spaces/${SPACE_ID}/agents/${AGENT_PRODUCT}/trace/${TRACE_ID}/detail" \
  -H "Authorization: Bearer ${API_KEY}" \
  --data-urlencode "from=${FROM_TIME}" \
  --data-urlencode "to=${TO_TIME}"
```

如需在详情中内联 I/O：

```text
GET /openapi/v1/spaces/{space_id}/agents/{agent_product}/trace/{trace_id}/detail?io=true
```

## 5. 批量查询 Trace 下的 Span

```text
POST /openapi/v1/spaces/{space_id}/agents/{agent_product}/trace/{trace_id}/spans
```

body：

```json
{
  "spanIds": ["span-id-1", "span-id-2"],
  "from": "2026-06-29T00:00:00+08:00",
  "to": "2026-06-30T23:59:59+08:00"
}
```

说明：

- `spanIds` 必填，必须是非空数组。
- `spanIds` 最多 200 个。
- `spanIds` 缺失、不是数组、为空数组或超过 200 个时，返回 HTTP `400`，响应 `code=3026`。

## 6. 查询单个 Span 详情

```text
GET /openapi/v1/spaces/{space_id}/agents/{agent_product}/trace/{trace_id}/span/{span_id}
```

curl：

```bash
curl -sS -G "${BASE_URL}${OPENAPI_PREFIX}/spaces/${SPACE_ID}/agents/${AGENT_PRODUCT}/trace/${TRACE_ID}/span/${SPAN_ID}" \
  -H "Authorization: Bearer ${API_KEY}" \
  --data-urlencode "from=${FROM_TIME}" \
  --data-urlencode "to=${TO_TIME}"
```

## 7. 响应结构

所有接口响应使用统一 envelope：`{"code": 0, "message": "success", "data": <payload>}`。以下是各接口 `data` 字段的结构。

本期对外响应结构以本节定义为准。

### Trace 列表 (`TraceListResponse`)

```json
{
  "data": [
    {
      "trace_id": "abc123",
      "span_id": "span001",
      "parent_span_id": null,
      "name": "root-span",
      "kind": 2,
      "status_code": "OK",
      "start_time_unix_nano": "1719648000000000000",
      "end_time_unix_nano": "1719648001000000000",
      "span_count": 5,
      "input": "hello",
      "output": "world"
    }
  ],
  "meta": {
    "page": 1,
    "limit": 20,
    "totalItems": 100,
    "totalPages": 5
  }
}
```

- `input` / `output` 仅在 `?io=true` 时返回。
- `usage` 仅在 `?usage=true` 时返回。
- `data[]` 中的字段取决于请求中的 `fields` 参数，默认返回核心字段。

### Trace 详情 (`TraceDetailResponse`)

```json
{
  "traceId": "abc123",
  "sofaTraceId": null,
  "sessionId": "session-001",
  "spans": [
    {
      "trace_id": "abc123",
      "span_id": "span001",
      "parent_span_id": null,
      "name": "root-span",
      "kind": 2,
      "start_time_unix_nano": "1719648000000000000",
      "end_time_unix_nano": "1719648001000000000",
      "status": {"code": "OK", "message": ""},
      "attributes": {},
      "resource": {},
      "events": [],
      "links": []
    }
  ],
  "input": "hello",
  "output": "world"
}
```

- `input` / `output` 仅在 `?io=true` 时返回。

### Span 批量查询 (`SpanBatchResponse`)

```json
{
  "spans": [<Span>, ...]
}
```

### 单个 Span 详情 (`Span`)

直接返回单个 Span 对象作为 `data`。结构同上面 spans 数组中的元素。

## 8. 过滤说明

Trace 列表支持快捷过滤参数和通用 `filters` 数组。详见 [过滤条件](./2_filters.md)。
