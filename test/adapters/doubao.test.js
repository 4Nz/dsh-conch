import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRelayStore } from "../../lib/storage/index.js";
import { createDoubaoHttpTransport } from "../../lib/providers/doubao/transport.js";
import { createDoubaoAdapter } from "../../lib/adapters/doubao/index.js";

const cookie = "sessionid=fake-private-session; msToken=fake-private-token";
const block = (text, id = "answer", parent_id = "", block_type = 10000) => ({
  block_id: id,
  block_type,
  parent_id,
  content: { text_block: { text } },
});
const sseEvent = (name, value = {}, id) =>
  `${id ? `id: ${id}\n` : ""}event: ${name}\ndata: ${JSON.stringify(value)}\n\n`;
const sseResponse = (body) =>
  new Response(body, { headers: { "content-type": "text/event-stream" } });

function createStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "relay-doubao-adapter-"));
  const store = openRelayStore({ dataDir: dir });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return store;
}

test("豆包 HTTP 传输层支持同会话续聊参数与深度思考开关（3/1）", async () => {
  const calls = [];
  const transport = createDoubaoHttpTransport({
    credentials: {
      read: () => ({ cookie, generation: "gen-1" }),
      renew() {},
    },
    fetch: async (_url, options) => {
      const body = JSON.parse(options.body);
      calls.push(body);
      const isSecond = calls.length === 2;
      const bodyStream =
        sseEvent("SSE_ACK", {
          ack_client_meta: {
            conversation_id: "38459609482613250",
            section_id: "38459609482613506",
          },
          query_list: [{ question_id: isSecond ? "q-2" : "q-1" }],
        }) +
        sseEvent("STREAM_MSG_NOTIFY", {
          meta: {
            conversation_id: "38459609482613250",
            section_id: "38459609482613506",
            message_id: isSecond ? "r-2" : "r-1",
            user_type: 2,
            index_in_conv: isSecond ? 7 : 2,
          },
          content: {
            content_block: isSecond
              ? [
                  block("", "think-root", "", 10040),
                  block("先分析一下步骤", "think-child", "think-root", 10000),
                  block("海螺42", "ans-2", "", 10000),
                ]
              : [block("已记住", "ans-1", "", 10000)],
          },
        }) +
        sseEvent("SSE_REPLY_END");
      return sseResponse(bodyStream);
    },
  });

  const acks = [];
  const metas = [];
  const r1 = await transport.chat({
    prompt: "记住暗号海螺42",
    model_item_key: "0",
    thinking: false,
    tools: [],
    onAck: (ack) => acks.push(ack),
    onMeta: (meta) => metas.push(meta),
  });
  assert.deepEqual(r1, { output: "已记住", external_ref: "38459609482613250" });
  assert.equal(calls[0].option.need_create_conversation, true);
  assert.equal(calls[0].option.need_deep_think, 0);
  assert.equal(calls[0].ext.use_deep_think, "0");
  assert.equal(calls[0].client_meta.conversation_id, "");
  assert.deepEqual(acks[0], {
    conversation_id: "38459609482613250",
    section_id: "38459609482613506",
    question_id: "q-1",
  });

  const r2 = await transport.chat({
    prompt: "刚才的暗号是什么？",
    model_item_key: "0",
    thinking: true,
    tools: [],
    conversation_id: "38459609482613250",
    last_section_id: "38459609482613506",
    last_message_index: 2,
    onAck: (ack) => acks.push(ack),
    onMeta: (meta) => metas.push(meta),
  });
  assert.deepEqual(r2, { output: "海螺42", external_ref: "38459609482613250" });
  assert.equal(calls[1].option.need_create_conversation, false);
  assert.equal(calls[1].option.conversation_init_option, undefined);
  assert.equal(calls[1].option.need_deep_think, 3);
  assert.equal(calls[1].ext.use_deep_think, "1");
  assert.equal(calls[1].client_meta.conversation_id, "38459609482613250");
  assert.equal(calls[1].client_meta.last_section_id, "38459609482613506");
  assert.equal(calls[1].client_meta.last_message_index, 2);
  assert.equal(metas[1].reply_message_id, "r-2");
  assert.equal(metas[1].message_index, 7);
});

test("DoubaoAdapter：新建会话后支持多轮续聊、拒绝未登记会话并支持深度思考与进度查询", async (t) => {
  const store = createStore(t);
  const requests = [];
  const transport = {
    async chat(input) {
      requests.push(input);
      const turn = requests.length;
      const convId = input.conversation_id || "38459609482613250";
      input.onAck?.({
        conversation_id: convId,
        section_id: "sec-1",
        question_id: `q-${turn}`,
      });
      input.onMeta?.({
        conversation_id: convId,
        section_id: "sec-1",
        question_id: `q-${turn}`,
        reply_message_id: `r-${turn}`,
        message_index: turn * 2,
      });
      return {
        output: turn === 1 ? "首轮回答" : input.thinking ? "深度思考后的第二轮回答" : "普通第二轮回答",
        external_ref: convId,
      };
    },
  };
  const adapter = createDoubaoAdapter({
    sessions: store.doubaoSessions,
    transport,
  });
  t.after(() => adapter.dispose?.());

  // 未登记的外部豆包会话不允许直接续聊。
  const rejected = await adapter.sendMessage("99999999999999999", "你好");
  assert.equal(rejected.status, "rejected");
  assert.match(rejected.reason, /本插件创建/);

  // 首轮新建会话（默认不开启深度思考）。
  const started = await adapter.startVisibleSession({
    content: "帮我查一个问题",
    title: "豆包调研",
    messageId: "msg-1",
  });
  assert.equal(started.status, "started");
  assert.equal(started.session_id, "38459609482613250");
  assert.equal(started.title, "豆包调研");
  assert.equal(requests[0].thinking, false);

  // 等待后台微任务落盘后查询首轮进度。
  await new Promise((r) => setTimeout(r, 10));
  const p1 = await adapter.messageProgress("38459609482613250", {
    message_id: "msg-1",
    content: "帮我查一个问题",
    external_ref: "q-1",
    created_at: Date.now(),
  });
  assert.equal(p1.status, "completed");
  assert.equal(p1.reply, "首轮回答");

  // 第 2 轮复用同一豆包会话并开启深度思考。
  const sent = await adapter.sendMessage("38459609482613250", "展开推理", {
    deepThink: true,
    messageId: "msg-2",
  });
  assert.equal(sent.status, "sent");
  assert.equal(requests[1].conversation_id, "38459609482613250");
  assert.equal(requests[1].last_section_id, "sec-1");
  assert.equal(requests[1].last_message_index, 2);
  assert.equal(requests[1].thinking, true);

  await new Promise((r) => setTimeout(r, 10));
  const p2 = await adapter.messageProgress("38459609482613250", {
    message_id: "msg-2",
    content: "展开推理",
    external_ref: "q-2",
    created_at: Date.now(),
  });
  assert.equal(p2.status, "completed");
  assert.equal(p2.reply, "深度思考后的第二轮回答");
  assert.match(p2.note, /深度思考/);

  // 本地会话列表与快照只查本地登记表。
  const list = await adapter.listSessions({ limit: 10 });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "38459609482613250");
  assert.equal(list[0].title, "豆包调研");
  assert.equal(list[0].cwd, null);
  assert.equal(list[0].runtime, "idle");

  const snap = await adapter.snapshot("38459609482613250");
  assert.equal(snap.closed, false);
  assert.equal(snap.last_reply, "深度思考后的第二轮回答");
});

test("DoubaoAdapter：同会话生成中拒绝并发续聊，宿主重启恢复 running 轮次为 unknown", async (t) => {
  const store = createStore(t);
  let releaseStream;
  const streamReady = new Promise((resolve) => {
    releaseStream = resolve;
  });
  const transport = {
    async chat(input) {
      input.onAck?.({
        conversation_id: "38459609482613250",
        section_id: "sec-1",
        question_id: "q-slow",
      });
      await streamReady;
      return { output: "慢速回复", external_ref: "38459609482613250" };
    },
  };
  const adapter = createDoubaoAdapter({
    sessions: store.doubaoSessions,
    transport,
  });
  t.after(async () => {
    releaseStream();
    await adapter.dispose?.();
  });

  const started = await adapter.startVisibleSession({
    content: "长问题",
    messageId: "msg-slow",
  });
  assert.equal(started.status, "started");

  // 仍在流式生成时：进度为 observed，且同会话并发续聊被拒绝。
  const mid = await adapter.messageProgress("38459609482613250", {
    message_id: "msg-slow",
    content: "长问题",
    external_ref: "q-slow",
    created_at: Date.now(),
  });
  assert.equal(mid.status, "observed");
  const busyReject = await adapter.sendMessage("38459609482613250", "插队消息");
  assert.equal(busyReject.status, "rejected");
  assert.match(busyReject.reason, /仍在生成中/);

  // 模拟重启中断恢复：将残留 running 轮次收敛为 unknown。
  store.recoverInterrupted({ now: Date.now() });
  const recovered = store.doubaoSessions.getTurn("msg-slow");
  assert.equal(recovered.status, "unknown");

  releaseStream();
  await adapter.dispose?.();
});

test("DoubaoAdapter：未登录豆包时明确拒绝并引导去 TeamRelay 设置页登录", async (t) => {
  const store = createStore(t);
  const transport = createDoubaoHttpTransport({
    credentials: { read: () => null, renew() {} },
  });
  const adapter = createDoubaoAdapter({
    sessions: store.doubaoSessions,
    transport,
  });
  const res = await adapter.startVisibleSession({
    content: "你好",
    messageId: "msg-unauth",
  });
  assert.equal(res.status, "rejected");
  assert.match(res.reason, /Conch 海螺 → 配置/);
  assert.match(res.reason, /TeamRelay/);
});
