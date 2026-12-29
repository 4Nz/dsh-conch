/** 接力路由只用于关联展示，不从正文推断执行权限。 */
export interface RelaySource {
  request_id: string | null;
  source_agent: string | null;
  source_session_id: string | null;
  trace_id: string | null;
  trace_title: string | null;
  parent_request_id: string | null;
}

const marker = "\n\n[接力来源]\n";

export function field(value: unknown, max = 500) {
  return typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null;
}

// 仅用于入库时已核验来源的记录。列表刷新时无需再解析路由 JSON。
export function relayBody(raw: string) {
  const offset = raw.lastIndexOf(marker);
  return offset < 0 ? raw : raw.slice(0, offset).trim();
}

export function parseRelayMessageContent(raw: string) {
  const offset = raw.lastIndexOf(marker);
  if (offset >= 0) {
    const json = raw.slice(offset + marker.length).split("\n", 1)[0];
    try {
      const value = JSON.parse(json);
      const agent = field(value?.agent);
      const session = field(value?.session_id);
      const request = field(value?.request_id);
      if (agent && session && request) {
        const trace = field(value.trace_id, 128);
        return {
          body: raw.slice(0, offset).trim(),
          source_agent: agent, source_session_id: session, request_id: request,
          trace_id: trace,
          trace_title: trace && field(value.trace_title, 120),
          parent_request_id: trace && field(value.parent_request_id),
        };
      }
    } catch { /* 格式不完整的历史正文原样保留。 */ }
  }
  return {
    body: raw.trim(), source_agent: null, source_session_id: null, request_id: null,
    trace_id: null, trace_title: null, parent_request_id: null,
  };
}
