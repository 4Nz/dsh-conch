import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDingTalkWorkBuddyChannelPlaceholder,
  createFeishuWorkBuddyChannel,
  createWorkBuddyAccess,
  extractFeishuMessageContent,
  inspectWorkBuddyFeishuChannel,
} from "../../lib/providers/workbuddy/index.js";

function writeWorkBuddySettings(homeDir, payload) {
  const dir = join(homeDir, ".workbuddy");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "settings.json");
  writeFileSync(file, JSON.stringify(payload, null, 2), "utf8");
  return file;
}

function buildSchema2CardContent(text, streamingMode = false) {
  const inner = {
    schema: "2.0",
    config: { streamingMode, updateMulti: true },
    body: {
      property: {
        elements: [
          {
            tag: "markdown",
            property: {
              content: text,
            },
          },
        ],
      },
    },
  };
  return JSON.stringify({
    json_card: JSON.stringify(inner),
    card_schema: "2.0",
  });
}

test("inspectWorkBuddyFeishuChannel：只读提取启用状态与 appId，严禁泄露任何 secret/encryptKey/token", (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), "wb-settings-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));

  const secretValues = [
    "SUPER_SECRET_FEISHU_APP_SECRET_999",
    "SUPER_SECRET_ENCRYPT_KEY_888",
    "SUPER_SECRET_VERIFICATION_TOKEN_777",
    "https://open.feishu.cn/hook/SECRET_WEBHOOK_666",
    "$wbEncrypted:abc123encryptedsecret",
  ];
  const file = writeWorkBuddySettings(homeDir, {
    claw: {
      users: {
        "uid-1": {
          channels: {
            feishu: {
              enabled: true,
              connectionMode: "webhook",
              appId: "cli_a944dd677eb89cca",
              appSecret: secretValues[0],
              encryptKey: secretValues[1],
              verificationToken: secretValues[2],
              webhookUrl: secretValues[3],
              modeConfigs: {
                webhook: {
                  appId: "cli_a944dd677eb89cca",
                  appSecret: secretValues[4],
                },
              },
            },
          },
        },
      },
    },
  });

  const inspected = inspectWorkBuddyFeishuChannel(file);
  assert.equal(inspected.found, true);
  assert.equal(inspected.enabled, true);
  assert.equal(inspected.connection_mode, "webhook");
  assert.equal(inspected.app_id, "cli_a944dd677eb89cca");

  const serialized = JSON.stringify(inspected);
  for (const s of secretValues) {
    assert.equal(serialized.includes(s), false, `不应包含敏感值 ${s}`);
  }
});

test("extractFeishuMessageContent：解析 Schema 2.0/1.0 interactive raw_card_content、streamingMode、text 与 post", () => {
  const streaming = extractFeishuMessageContent(
    buildSchema2CardContent("正在思考...", true),
    "interactive",
  );
  assert.equal(streaming.text, "正在思考...");
  assert.equal(streaming.streaming, true);

  const done = extractFeishuMessageContent(
    buildSchema2CardContent("WB_OK_123456", false),
    "interactive",
  );
  assert.equal(done.text, "WB_OK_123456");
  assert.equal(done.streaming, false);

  const schema1 = extractFeishuMessageContent(
    JSON.stringify({
      header: { title: { content: "助理回复" } },
      elements: [{ tag: "div", text: { tag: "lark_md", content: "第一行结论" } }],
    }),
    "interactive",
  );
  assert.match(schema1.text, /助理回复/);
  assert.match(schema1.text, /第一行结论/);
  assert.equal(schema1.streaming, false);

  const plain = extractFeishuMessageContent(JSON.stringify({ text: "纯文本消息" }), "text");
  assert.equal(plain.text, "纯文本消息");
});

test("extractFeishuMessageContent：完整解析飞书编译后 raw_card_content AST（list、table、code_span、link、heading、br、code_block、blockquote）", () => {
  // 复现真实 bug：整张卡片正文仅由 list + table 构成、无顶层 plain_text 时，必须提取完整内容而非返回空串。
  const listAndTableOnlyCard = JSON.stringify({
    json_card: JSON.stringify({
      schema: "2.0",
      config: { convertVersion: 1, enableForwardInteraction: false, streamingMode: false },
      body: {
        id: "_1",
        tag: "body",
        property: {
          elements: [
            {
              id: "_2",
              tag: "markdown",
              property: {
                originTag: "markdown",
                elements: [
                  {
                    id: "_2_0",
                    tag: "list",
                    property: {
                      items: [
                        {
                          type: "ol",
                          level: 0,
                          order: 1,
                          elements: [
                            { tag: "plain_text", property: { content: "Comfy Agent 主要能力" } },
                          ],
                        },
                      ],
                    },
                  },
                  {
                    id: "_2_1",
                    tag: "list",
                    property: {
                      items: [
                        {
                          type: "ul",
                          level: 0,
                          elements: [
                            { tag: "plain_text", property: { content: "报错可一键 " } },
                            { tag: "code_span", property: { content: "Ask agent" } },
                            { tag: "plain_text", property: { content: " 附带上下文" } },
                          ],
                        },
                        {
                          type: "ul",
                          level: 1,
                          elements: [
                            { tag: "plain_text", property: { content: "嵌套子项 " } },
                            {
                              tag: "link",
                              property: {
                                content: "官方文档",
                                url: { url: "https://docs.comfy.org/agent" },
                              },
                            },
                          ],
                        },
                      ],
                    },
                  },
                  {
                    id: "_2_2",
                    tag: "table",
                    property: {
                      columns: [
                        { name: "0", displayName: "来源", dataType: "markdown" },
                        { name: "1", displayName: "URL", dataType: "markdown" },
                      ],
                      rows: [
                        {
                          0: {
                            data: {
                              tag: "markdown",
                              property: {
                                elements: [
                                  { tag: "plain_text", property: { content: "官方产品页" } },
                                ],
                              },
                            },
                          },
                          1: {
                            data: {
                              tag: "markdown",
                              property: {
                                elements: [
                                  {
                                    tag: "link",
                                    property: {
                                      content: "https://www.comfy.org/agent",
                                      url: { url: "https://www.comfy.org/agent" },
                                    },
                                  },
                                ],
                              },
                            },
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    }),
    card_schema: 2,
  });

  const parsed = extractFeishuMessageContent(listAndTableOnlyCard, "interactive");
  assert.equal(parsed.streaming, false);
  assert.match(parsed.text, /1\. Comfy Agent 主要能力/);
  assert.match(parsed.text, /- 报错可一键 `Ask agent` 附带上下文/);
  assert.match(parsed.text, /  - 嵌套子项 \[官方文档\]\(https:\/\/docs\.comfy\.org\/agent\)/);
  assert.match(parsed.text, /\| 来源 \| URL \|/);
  assert.match(parsed.text, /\| 官方产品页 \| https:\/\/www\.comfy\.org\/agent \|/);

  // 验证行内元素不再被错误拆行，且支持 heading / br / code_block / blockquote / div.fields。
  const richCard = JSON.stringify({
    json_card: JSON.stringify({
      schema: "2.0",
      config: { streamingMode: false },
      body: {
        tag: "body",
        property: {
          elements: [
            {
              tag: "markdown",
              property: {
                elements: [
                  {
                    tag: "heading",
                    property: {
                      level: 2,
                      elements: [{ tag: "plain_text", property: { content: "结论" } }],
                    },
                  },
                  { tag: "plain_text", property: { content: "使用 " } },
                  { tag: "code_span", property: { content: "comfy-agent" } },
                  { tag: "plain_text", property: { content: " 启动。" } },
                  { tag: "br", property: {} },
                  { tag: "plain_text", property: { content: "第二行内容" } },
                  {
                    tag: "code_block",
                    property: { language: "bash", content: "comfy --enable-agent\n" },
                  },
                  {
                    tag: "blockquote",
                    property: {
                      elements: [{ tag: "plain_text", property: { content: "注意 Credits 消耗" } }],
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    }),
    card_schema: 2,
  });
  const richParsed = extractFeishuMessageContent(richCard, "interactive");
  assert.equal(richParsed.streaming, false);
  assert.match(richParsed.text, /## 结论/);
  assert.match(richParsed.text, /使用 `comfy-agent` 启动。\n第二行内容/);
  assert.match(richParsed.text, /```bash\ncomfy --enable-agent\n```/);
  assert.match(richParsed.text, /> 注意 Credits 消耗/);
});

test("飞书远程通道：自动发现（含 needs_refresh 有效态、未登录、appId 不一致、无历史单聊）与一键连通测试", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wb-feishu-"));
  const homeDir = join(dir, "home");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const settingsFile = writeWorkBuddySettings(homeDir, {
    claw: {
      users: {
        u1: {
          channels: {
            feishu: {
              enabled: true,
              connectionMode: "webhook",
              appId: "cli_a944dd677eb89cca",
              appSecret: "NEVER_LEAK_THIS_SECRET",
            },
          },
        },
      },
    },
  });

  const nowMs = Date.parse("2026-12-30T10:00:00+08:00");
  const cliCalls = [];
  let authStatusPayload = {
    identity: "user",
    tokenStatus: "needs_refresh",
    refreshExpiresAt: "2027-01-06T14:02:24+08:00",
    appId: "cli_a944dd677eb89cca",
    userName: "测试用户",
  };
  let dmMessages = [{ message_id: "om_hist_1" }];
  let listPollCount = 0;
  let replyStreamingFirst = true;

  const fakeRunCli = async (_cmd, args) => {
    cliCalls.push([...args]);
    if (args[0] === "auth" && args[1] === "status") {
      return { code: 0, stdout: JSON.stringify(authStatusPayload), stderr: "", timedOut: false };
    }
    if (args[0] === "api" && args[2] === "/open-apis/bot/v3/info") {
      return {
        code: 0,
        stdout: JSON.stringify({
          code: 0,
          bot: { open_id: "ou_bot_wb_01", app_name: "藿藿" },
        }),
        stderr: "",
        timedOut: false,
      };
    }
    if (args[0] === "im" && args[1] === "+chat-messages-list") {
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, data: { messages: dmMessages } }),
        stderr: "",
        timedOut: false,
      };
    }
    if (args[0] === "api" && args[2] === "/open-apis/im/v1/messages/om_hist_1") {
      return {
        code: 0,
        stdout: JSON.stringify({
          code: 0,
          data: { items: [{ message_id: "om_hist_1", chat_id: "oc_dm_workbuddy_01" }] },
        }),
        stderr: "",
        timedOut: false,
      };
    }
    if (args[0] === "im" && args[1] === "+messages-send") {
      assert.equal(args.includes("--chat-id"), true);
      assert.equal(args[args.indexOf("--chat-id") + 1], "oc_dm_workbuddy_01");
      assert.equal(args.includes("--as"), true);
      assert.equal(args[args.indexOf("--as") + 1], "user");
      assert.equal(args.includes("--idempotency-key"), true);
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, data: { message_id: "om_sent_probe_1" } }),
        stderr: "",
        timedOut: false,
      };
    }
    if (args[0] === "api" && args[2] === "/open-apis/im/v1/messages") {
      const params = JSON.parse(args[args.indexOf("--params") + 1]);
      assert.equal(params.card_msg_content_type, "raw_card_content");
      assert.equal(params.container_id, "oc_dm_workbuddy_01");
      listPollCount++;
      const streaming = replyStreamingFirst && listPollCount === 1;
      return {
        code: 0,
        stdout: JSON.stringify({
          code: 0,
          data: {
            items: [
              {
                message_id: "om_reply_1",
                chat_id: "oc_dm_workbuddy_01",
                msg_type: "interactive",
                create_time: String(nowMs + 1000),
                sender: { sender_type: "app", id: "cli_a944dd677eb89cca" },
                body: {
                  content: buildSchema2CardContent(
                    streaming ? "思考中" : "WB_OK_000000",
                    streaming,
                  ),
                },
              },
              {
                message_id: "om_sent_probe_1",
                chat_id: "oc_dm_workbuddy_01",
                msg_type: "text",
                create_time: String(nowMs),
                sender: { sender_type: "user", id: "ou_user_1" },
                body: { content: JSON.stringify({ text: "probe" }) },
              },
            ],
          },
        }),
        stderr: "",
        timedOut: false,
      };
    }
    return { code: 1, stdout: "", stderr: "unexpected command", timedOut: false };
  };

  const feishu = createFeishuWorkBuddyChannel({
    homeDir,
    workbuddySettingsFile: settingsFile,
    env: { DSH_LARK_CLI_BIN: "/fake/lark-cli" },
    existsFile: (p) => p === "/fake/lark-cli" || p === settingsFile,
    runCli: fakeRunCli,
    now: () => nowMs,
    probeTimeoutMs: 500,
    probePollIntervalMs: 15,
  });

  // 1) needs_refresh 且 refreshExpiresAt 未过期视为已登录并自动定位单聊。
  const info = await feishu.discover({ fresh: true });
  assert.equal(info.ready, true);
  assert.equal(info.state, "ready");
  assert.equal(info.workbuddy_channel.app_id, "cli_a944dd677eb89cca");
  assert.equal(info.cli_tool.logged_in, true);
  assert.equal(info.cli_tool.user_name, "测试用户");
  assert.equal(info.target.bot_name, "藿藿");
  assert.equal(info.target.chat_id, "oc_dm_workbuddy_01");
  assert.equal(JSON.stringify(info).includes("NEVER_LEAK_THIS_SECRET"), false);

  // 2) 一键连通测试：先遇到 streamingMode=true 继续等待，下一次轮询取到最终回复成功返回。
  const probeRes = await feishu.testConnection({ timeoutMs: 400, pollIntervalMs: 15 });
  assert.equal(probeRes.ok, true);
  assert.equal(probeRes.mode, "remote-channel");
  assert.equal(probeRes.channel, "feishu");
  assert.match(probeRes.reply_preview, /WB_OK/);
  assert.equal(listPollCount, 2);

  // 3) appId 不一致明确诊断 app_mismatch。
  authStatusPayload = {
    ...authStatusPayload,
    tokenStatus: "valid",
    appId: "cli_other_app_999999",
  };
  const mismatch = await feishu.discover({ fresh: true });
  assert.equal(mismatch.ready, false);
  assert.equal(mismatch.state, "app_mismatch");

  // 4) refresh 过期时识别为 cli_not_logged_in。
  authStatusPayload = {
    identity: "user",
    tokenStatus: "needs_refresh",
    refreshExpiresAt: "2026-01-01T00:00:00+08:00",
    appId: "cli_a944dd677eb89cca",
  };
  const expiredCli = await feishu.discover({ fresh: true });
  assert.equal(expiredCli.ready, false);
  assert.equal(expiredCli.state, "cli_not_logged_in");

  // 5) 钉钉占位通道契约完整且安全拒绝。
  const dt = createDingTalkWorkBuddyChannelPlaceholder();
  assert.equal(dt.kind, "dingtalk");
  assert.equal((await dt.discover()).ready, false);
  await assert.rejects(() => dt.sendMessage({ content: "hi", requestId: "r1" }), /暂未接入/);
});

test("WorkBuddy 双模式持久化与切换：默认 remote-channel，0o600 mode.json，切换绝不清空另一模式配置", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wb-dual-mode-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fakeFeishu = {
    kind: "feishu",
    label: "飞书",
    async discover() {
      return {
        channel: "feishu",
        channel_label: "飞书",
        ready: true,
        state: "ready",
        message: "已自动接通飞书远程通道",
        workbuddy_channel: {
          found: true,
          enabled: true,
          connection_mode: "webhook",
          app_id: "cli_a944dd677eb89cca",
        },
        cli_tool: {
          name: "lark-cli",
          installed: true,
          command: "/opt/homebrew/bin/lark-cli",
          logged_in: true,
          token_status: "valid",
          app_id: "cli_a944dd677eb89cca",
          user_name: "Owner",
          login_command: "lark-cli auth login",
        },
        target: {
          bot_name: "藿藿",
          bot_open_id: "ou_bot_1",
          chat_id: "oc_dm_1",
        },
        checked_at: Date.now(),
      };
    },
    async sendMessage() {
      return { message_id: "om_1", chat_id: "oc_dm_1", created_at_ms: Date.now() };
    },
    async listMessages() {
      return [];
    },
    async testConnection() {
      return {
        ok: true,
        mode: "remote-channel",
        channel: "feishu",
        duration_ms: 42,
        reply_preview: "WB_OK",
        message: "飞书远程通道连通正常（耗时 0.0 秒）",
        checked_at: Date.now(),
      };
    },
  };

  const access = createWorkBuddyAccess({
    directory: dir,
    feishuChannel: fakeFeishu,
  });
  t.after(() => access.dispose());

  // 默认模式为 remote-channel
  assert.equal(access.mode(), "remote-channel");
  const discovered = await access.discoverRemote(true);
  assert.equal(discovered.mode, "remote-channel");
  assert.equal(discovered.state, "authorized");

  // 切到 openapi 模式并保存开放平台凭据
  const switchedOpenApi = access.setMode("openapi");
  assert.equal(switchedOpenApi.mode, "openapi");
  assert.equal(switchedOpenApi.state, "unconfigured");
  if (process.platform !== "win32") {
    assert.equal(statSync(join(dir, "mode.json")).mode & 0o777, 0o600);
  }
  access.saveConfig({
    client_id: "wb_dual_id",
    client_secret: "wb_dual_secret",
    redirect_uri: "http://127.0.0.1:18765/workbuddy/callback",
  });
  assert.equal(access.status().config.configured, true);

  // 切回 remote-channel 绝不清空 OpenAPI 凭据；重新实例化后从磁盘恢复模式
  const backRemote = access.setMode("remote-channel");
  assert.equal(backRemote.mode, "remote-channel");
  assert.equal(backRemote.state, "authorized");
  assert.equal(backRemote.config.configured, true);
  assert.equal(backRemote.config.client_id, "wb_dual_id");

  const reloaded = createWorkBuddyAccess({
    directory: dir,
    feishuChannel: fakeFeishu,
  });
  t.after(() => reloaded.dispose());
  assert.equal(reloaded.mode(), "remote-channel");
  assert.equal(reloaded.status().config.client_id, "wb_dual_id");
});
