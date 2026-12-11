const time = (name: string, nullable = false) =>
  `${name} INTEGER ${nullable ? "" : "NOT NULL"} CHECK(${name} BETWEEN 0 AND 9007199254740991)`;
export const migrations = [
  `
CREATE TABLE relay_subscription (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(id))>0), owner TEXT NOT NULL CHECK(length(trim(owner))>0),
 type TEXT NOT NULL CHECK(type IN ('poll','push')), agent TEXT NOT NULL CHECK(agent IN ('claude','codex')),
 external_session_id TEXT NOT NULL CHECK(length(trim(external_session_id))>0), external_session_title TEXT, external_cwd TEXT,
 dsh_session_id TEXT CHECK(dsh_session_id IS NULL OR length(trim(dsh_session_id))>0),
 status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','ended')),
 end_reason TEXT CHECK(end_reason IN ('completed','failed','idle_timeout','expired','session_closed','unreachable','delivered','user_stopped')),
 check_interval_seconds INTEGER CHECK(check_interval_seconds IS NULL OR check_interval_seconds>=60),
 idle_timeout_seconds INTEGER NOT NULL CHECK(idle_timeout_seconds>0),
 max_lifetime_seconds INTEGER NOT NULL CHECK(max_lifetime_seconds>0),
 max_consecutive_failures INTEGER NOT NULL CHECK(max_consecutive_failures>0),
 schedule_task_id TEXT, cursor TEXT CHECK(cursor IS NULL OR json_valid(cursor)),
 ${time("expires_at")}, ${time("hard_expires_at")},
 ${time("last_activity_at", true)}, ${time("last_checked_at", true)},
 last_check_status TEXT CHECK(last_check_status IN ('success','error')),last_check_error TEXT,
 consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK(consecutive_failures>=0),
 ${time("notification_recorded_at", true)}, ${time("created_at")},${time("updated_at")},${time("ended_at", true)},
 CHECK((status='ended' AND end_reason IS NOT NULL AND ended_at IS NOT NULL) OR (status!='ended' AND end_reason IS NULL AND ended_at IS NULL)),
 CHECK(hard_expires_at=created_at+max_lifetime_seconds*1000 AND expires_at<=hard_expires_at),
 CHECK((type='poll' AND dsh_session_id IS NOT NULL AND check_interval_seconds IS NOT NULL) OR (type='push' AND check_interval_seconds IS NULL))
) STRICT;
CREATE TABLE relay_notification (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(id))>0), subscription_id TEXT NOT NULL UNIQUE REFERENCES relay_subscription(id),
 source TEXT NOT NULL CHECK(source IN ('poll','push')), result TEXT NOT NULL CHECK(result IN ('completed','failed','idle_timeout','expired','session_closed','unreachable')),
 summary TEXT NOT NULL, external_ref TEXT,
 delivery_status TEXT NOT NULL DEFAULT 'pending' CHECK(delivery_status IN ('pending','delivering','delivered','failed','unknown')),
 delivery_attempts INTEGER NOT NULL DEFAULT 0 CHECK(delivery_attempts BETWEEN 0 AND 3), max_delivery_attempts INTEGER NOT NULL DEFAULT 3 CHECK(max_delivery_attempts=3),
 delivery_key TEXT NOT NULL UNIQUE CHECK(delivery_key=id),${time("next_attempt_at", true)},${time("delivered_at", true)},delivery_error TEXT,${time("created_at")},
 CHECK((delivery_status='delivered' AND delivered_at IS NOT NULL) OR (delivery_status!='delivered' AND delivered_at IS NULL)),
 CHECK(next_attempt_at IS NULL OR (delivery_status='failed' AND delivery_attempts<3))
) STRICT;
CREATE TABLE relay_message (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(id))>0),agent TEXT NOT NULL CHECK(agent IN ('claude','codex')),
 external_session_id TEXT NOT NULL CHECK(length(trim(external_session_id))>0),subscription_id TEXT REFERENCES relay_subscription(id),
 content TEXT NOT NULL CHECK(length(trim(content))>0),status TEXT NOT NULL DEFAULT 'sending' CHECK(status IN ('sending','sent','rejected','failed','unknown')),
 error TEXT,external_ref TEXT,${time("created_at")},${time("sent_at", true)},
 CHECK((status='sent' AND sent_at IS NOT NULL) OR (status!='sent' AND sent_at IS NULL))
) STRICT;
CREATE TRIGGER message_route_insert BEFORE INSERT ON relay_message WHEN NEW.subscription_id IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM relay_subscription WHERE id=NEW.subscription_id AND agent=NEW.agent AND external_session_id=NEW.external_session_id) THEN RAISE(ABORT,'消息路由不匹配') END; END;
CREATE TRIGGER message_route_update BEFORE UPDATE ON relay_message WHEN NEW.subscription_id IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM relay_subscription WHERE id=NEW.subscription_id AND agent=NEW.agent AND external_session_id=NEW.external_session_id) THEN RAISE(ABORT,'消息路由不匹配') END; END;
CREATE TRIGGER notification_source BEFORE INSERT ON relay_notification BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM relay_subscription WHERE id=NEW.subscription_id AND type=NEW.source) THEN RAISE(ABORT,'通知来源不匹配') END; END;
CREATE TRIGGER notification_marker BEFORE UPDATE OF notification_recorded_at ON relay_subscription WHEN OLD.notification_recorded_at IS NOT NULL AND NEW.notification_recorded_at IS NOT OLD.notification_recorded_at BEGIN SELECT RAISE(ABORT,'通知标记不可清空或修改'); END;
CREATE INDEX subscription_list ON relay_subscription(created_at DESC,id DESC);
CREATE INDEX subscription_filter ON relay_subscription(owner,agent,type,status);
CREATE INDEX subscription_expiry ON relay_subscription(status,expires_at);
CREATE INDEX notification_due ON relay_notification(delivery_status,next_attempt_at);
CREATE INDEX notification_cleanup ON relay_notification(created_at);
CREATE INDEX message_list ON relay_message(created_at DESC,id DESC);
CREATE INDEX message_route ON relay_message(agent,external_session_id,subscription_id);
`,
  `CREATE TABLE relay_codex_session (
 session_id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(session_id))>0),
 endpoint TEXT NOT NULL CHECK(length(trim(endpoint))>0),
 created_at INTEGER NOT NULL CHECK(created_at BETWEEN 0 AND 9007199254740991)
) STRICT;`,
  // Claude channel 投递：新增 queued（等会话空闲）状态和 ack 字段。SQLite 不能修改 CHECK，按新结构重建表。
  `
CREATE TABLE relay_message_v3 (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(id))>0),agent TEXT NOT NULL CHECK(agent IN ('claude','codex')),
 external_session_id TEXT NOT NULL CHECK(length(trim(external_session_id))>0),subscription_id TEXT REFERENCES relay_subscription(id),
 content TEXT NOT NULL CHECK(length(trim(content))>0),status TEXT NOT NULL DEFAULT 'sending' CHECK(status IN ('queued','sending','sent','rejected','failed','unknown')),
 error TEXT,external_ref TEXT,${time("created_at")},${time("sent_at", true)},${time("acked_at", true)},ack_summary TEXT,
 CHECK((status='sent' AND sent_at IS NOT NULL) OR (status!='sent' AND sent_at IS NULL)),
 CHECK(acked_at IS NULL OR status='sent')
) STRICT;
INSERT INTO relay_message_v3 (id,agent,external_session_id,subscription_id,content,status,error,external_ref,created_at,sent_at)
 SELECT id,agent,external_session_id,subscription_id,content,status,error,external_ref,created_at,sent_at FROM relay_message;
DROP TABLE relay_message;
ALTER TABLE relay_message_v3 RENAME TO relay_message;
CREATE TRIGGER message_route_insert BEFORE INSERT ON relay_message WHEN NEW.subscription_id IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM relay_subscription WHERE id=NEW.subscription_id AND agent=NEW.agent AND external_session_id=NEW.external_session_id) THEN RAISE(ABORT,'消息路由不匹配') END; END;
CREATE TRIGGER message_route_update BEFORE UPDATE ON relay_message WHEN NEW.subscription_id IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM relay_subscription WHERE id=NEW.subscription_id AND agent=NEW.agent AND external_session_id=NEW.external_session_id) THEN RAISE(ABORT,'消息路由不匹配') END; END;
CREATE INDEX message_list ON relay_message(created_at DESC,id DESC);
CREATE INDEX message_route ON relay_message(agent,external_session_id,subscription_id);
CREATE INDEX message_queue ON relay_message(status,agent,external_session_id,created_at);
`,
  `
ALTER TABLE relay_subscription ADD COLUMN topic TEXT NOT NULL DEFAULT '定期汇报新的进展或回复';
ALTER TABLE relay_subscription ADD COLUMN planning_state TEXT NOT NULL DEFAULT 'ready';
ALTER TABLE relay_subscription ADD COLUMN decision_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE relay_subscription ADD COLUMN selected_interval_seconds INTEGER;
UPDATE relay_subscription SET selected_interval_seconds=check_interval_seconds, planning_state='ready';
CREATE TABLE relay_bridge (
 id TEXT PRIMARY KEY, agent TEXT NOT NULL, external_session_id TEXT NOT NULL,
 dsh_session_id TEXT UNIQUE, muted INTEGER NOT NULL DEFAULT 0,
 UNIQUE(agent,external_session_id)
) STRICT;
CREATE TABLE relay_bridge_event (
 seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, bridge_id TEXT NOT NULL REFERENCES relay_bridge(id),
 subscription_id TEXT, kind TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL,
 batch_id TEXT, processed_at INTEGER
) STRICT;
CREATE TABLE relay_bridge_batch (
 id TEXT PRIMARY KEY, bridge_id TEXT NOT NULL REFERENCES relay_bridge(id), subscription_id TEXT, dsh_session_id TEXT,
 version INTEGER NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
 retry_at INTEGER, created_at INTEGER NOT NULL, error TEXT
) STRICT;
CREATE INDEX bridge_event_pending ON relay_bridge_event(bridge_id,processed_at,seq);
CREATE UNIQUE INDEX bridge_open_batch ON relay_bridge_batch(bridge_id) WHERE state IN ('pending','delivering','unknown','delivered','exhausted');
-- 确定性采用最早未结束记录；其余活跃重复保留历史并结束。已送通知不转成新事件。
UPDATE relay_subscription AS s SET status='ended',end_reason='user_stopped',ended_at=updated_at
 WHERE status!='ended' AND EXISTS(SELECT 1 FROM relay_subscription AS x WHERE x.agent=s.agent AND x.external_session_id=s.external_session_id AND x.status!='ended' AND (x.created_at<s.created_at OR (x.created_at=s.created_at AND x.id<s.id)));
INSERT INTO relay_bridge(id,agent,external_session_id,dsh_session_id)
 WITH ranked AS (SELECT s.*,row_number() OVER(PARTITION BY agent,external_session_id ORDER BY CASE WHEN status!='ended' THEN 0 ELSE 1 END,CASE WHEN status!='ended' THEN created_at ELSE -created_at END,CASE WHEN status!='ended' THEN id END ASC,id DESC) n FROM relay_subscription s),
 chosen AS (SELECT *,row_number() OVER(PARTITION BY dsh_session_id ORDER BY CASE WHEN status!='ended' THEN 0 ELSE 1 END,created_at,id) d FROM ranked WHERE n=1)
 SELECT id,agent,external_session_id,CASE WHEN d=1 THEN dsh_session_id ELSE NULL END FROM chosen;
UPDATE relay_subscription AS s SET status='ended',end_reason='user_stopped',ended_at=updated_at
 WHERE status!='ended' AND NOT EXISTS(SELECT 1 FROM relay_bridge b WHERE b.agent=s.agent AND b.external_session_id=s.external_session_id AND b.dsh_session_id=s.dsh_session_id);
-- 旧直接push请求保留全局幂等键；投递仍由旧通知事实恢复，不再重放为新批次。
INSERT OR IGNORE INTO relay_bridge_event(id,bridge_id,subscription_id,kind,body,created_at,processed_at)
 SELECT s.id,b.id,s.id,'legacy_push',n.summary,n.created_at,s.updated_at FROM relay_subscription s
 JOIN relay_notification n ON n.subscription_id=s.id JOIN relay_bridge b ON b.agent=s.agent AND b.external_session_id=s.external_session_id
 WHERE s.type='push' AND s.id LIKE 'push:%';
CREATE UNIQUE INDEX subscription_one_live_bridge ON relay_subscription(agent,external_session_id) WHERE status!='ended';
`,
  `ALTER TABLE relay_bridge_batch ADD COLUMN recovery_schedule_id TEXT;
ALTER TABLE relay_bridge_batch ADD COLUMN suspended_state TEXT;`,
  `ALTER TABLE relay_bridge_batch ADD COLUMN watch_context TEXT;
UPDATE relay_bridge_batch SET watch_context=(SELECT json_object('topic',s.topic,'subscription_status',s.status,'planning_state',s.planning_state,'selected_interval_seconds',s.selected_interval_seconds,'hard_expires_at',s.hard_expires_at) FROM relay_subscription s WHERE s.id=relay_bridge_batch.subscription_id);`,
  `
-- 同一接收会话允许多个外部路由。引用均为 NO ACTION，在同一事务内延迟检查，
-- 备份后按原表名重建并重新插入原 ID；不重命名父表，避免改写子表外键目标。
PRAGMA defer_foreign_keys=ON;
CREATE TEMP TABLE relay_bridge_v7_backup AS SELECT * FROM relay_bridge;
DROP TABLE relay_bridge;
CREATE TABLE relay_bridge (
 id TEXT PRIMARY KEY, agent TEXT NOT NULL, external_session_id TEXT NOT NULL,
 dsh_session_id TEXT, muted INTEGER NOT NULL DEFAULT 0,
 UNIQUE(agent,external_session_id)
) STRICT;
INSERT INTO relay_bridge SELECT * FROM relay_bridge_v7_backup;
DROP TABLE relay_bridge_v7_backup;
CREATE INDEX bridge_receiver ON relay_bridge(dsh_session_id);
`,
  `
-- 只记录升级后确认投递的消息；历史没有用户阅读事实，不批量补未读。
CREATE TABLE relay_receipt (
 sequence INTEGER PRIMARY KEY AUTOINCREMENT,
 dsh_session_id TEXT NOT NULL,
 delivery_key TEXT NOT NULL,
 UNIQUE(dsh_session_id,delivery_key)
) STRICT;
CREATE INDEX receipt_receiver ON relay_receipt(dsh_session_id,sequence);
CREATE TABLE relay_read_cursor (
 dsh_session_id TEXT PRIMARY KEY NOT NULL,
 sequence INTEGER NOT NULL CHECK(sequence>0)
) STRICT;
`,
  `
-- 定向消息逐条固定目标，与外部来源的默认路由和关注期独立。
CREATE TABLE relay_targeted_notification (
 request_id TEXT PRIMARY KEY NOT NULL,
 agent TEXT NOT NULL CHECK(agent IN ('claude','codex')),
 external_session_id TEXT NOT NULL,
 dsh_session_id TEXT NOT NULL,
 summary TEXT NOT NULL, result TEXT NOT NULL, external_ref TEXT,
 delivery_key TEXT NOT NULL UNIQUE,
 state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','delivering','delivered','unknown','failed')),
 attempts INTEGER NOT NULL DEFAULT 0,
 retry_at INTEGER, error TEXT, created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX targeted_notification_due ON relay_targeted_notification(state,retry_at,created_at);
`,
  `
CREATE TABLE relay_team_run (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(id))>0),
 owner TEXT NOT NULL CHECK(length(trim(owner))>0),
 preset_version INTEGER NOT NULL CHECK(preset_version>0),
 preset TEXT NOT NULL CHECK(json_valid(preset)),
 status TEXT NOT NULL CHECK(status IN ('planned','running','waiting_user','partially_completed','succeeded','failed','cancelled','unknown')),
 max_parallel INTEGER NOT NULL CHECK(max_parallel BETWEEN 1 AND 16),
 ${time("created_at")},${time("updated_at")},${time("hard_expires_at")}
) STRICT;
CREATE TABLE relay_team_task (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(id))>0),
 run_id TEXT NOT NULL REFERENCES relay_team_run(id) ON DELETE CASCADE,
 route_id TEXT NOT NULL CHECK(length(trim(route_id))>0),
 target_kind TEXT NOT NULL CHECK(target_kind IN ('dsh','provider','session')),
 target_id TEXT NOT NULL CHECK(length(trim(target_id))>0),
 prompt TEXT NOT NULL CHECK(length(trim(prompt))>0),
 status TEXT NOT NULL CHECK(status IN ('pending','runnable','queued','running','waiting_user','succeeded','failed','cancel_requested','cancelled','unknown')),
 resource_key TEXT,
 external_ref TEXT,
 result TEXT,
 error TEXT,
 ${time("created_at")},${time("updated_at")}
) STRICT;
CREATE TABLE relay_team_dependency (
 run_id TEXT NOT NULL REFERENCES relay_team_run(id) ON DELETE CASCADE,
 task_id TEXT NOT NULL REFERENCES relay_team_task(id) ON DELETE CASCADE,
 depends_on_task_id TEXT NOT NULL REFERENCES relay_team_task(id) ON DELETE CASCADE,
 PRIMARY KEY(run_id,task_id,depends_on_task_id),
 CHECK(task_id!=depends_on_task_id)
) STRICT;
CREATE TABLE relay_team_result (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(id))>0),
 run_id TEXT NOT NULL REFERENCES relay_team_run(id) ON DELETE CASCADE,
 task_id TEXT NOT NULL REFERENCES relay_team_task(id) ON DELETE CASCADE,
 kind TEXT NOT NULL CHECK(length(trim(kind))>0),
 summary TEXT NOT NULL,
 body TEXT,
 ${time("created_at")},
 UNIQUE(task_id,kind)
) STRICT;
CREATE INDEX team_run_status ON relay_team_run(status,updated_at);
CREATE INDEX team_task_run ON relay_team_task(run_id,created_at,id);
CREATE INDEX team_task_dispatch ON relay_team_task(status,resource_key,created_at,id);
CREATE INDEX team_dependency_task ON relay_team_dependency(run_id,task_id);
CREATE INDEX team_result_run ON relay_team_result(run_id,created_at,id);
`,
  `
-- 扩展 Agent 枚举以支持 Antigravity（agy）。同一事务内延迟外键检查，按原表名重建以保持子表外键目标不变。
PRAGMA defer_foreign_keys=ON;
CREATE TEMP TABLE relay_subscription_v11_backup AS SELECT * FROM relay_subscription;
CREATE TEMP TABLE relay_message_v11_backup AS SELECT * FROM relay_message;
CREATE TEMP TABLE relay_targeted_notification_v11_backup AS SELECT * FROM relay_targeted_notification;
DROP TABLE relay_message;
DROP TABLE relay_targeted_notification;
DROP TABLE relay_subscription;
CREATE TABLE relay_subscription (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(id))>0), owner TEXT NOT NULL CHECK(length(trim(owner))>0),
 type TEXT NOT NULL CHECK(type IN ('poll','push')), agent TEXT NOT NULL CHECK(agent IN ('claude','codex','agy')),
 external_session_id TEXT NOT NULL CHECK(length(trim(external_session_id))>0), external_session_title TEXT, external_cwd TEXT,
 dsh_session_id TEXT CHECK(dsh_session_id IS NULL OR length(trim(dsh_session_id))>0),
 status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','ended')),
 end_reason TEXT CHECK(end_reason IN ('completed','failed','idle_timeout','expired','session_closed','unreachable','delivered','user_stopped')),
 check_interval_seconds INTEGER CHECK(check_interval_seconds IS NULL OR check_interval_seconds>=60),
 idle_timeout_seconds INTEGER NOT NULL CHECK(idle_timeout_seconds>0),
 max_lifetime_seconds INTEGER NOT NULL CHECK(max_lifetime_seconds>0),
 max_consecutive_failures INTEGER NOT NULL CHECK(max_consecutive_failures>0),
 schedule_task_id TEXT, cursor TEXT CHECK(cursor IS NULL OR json_valid(cursor)),
 ${time("expires_at")}, ${time("hard_expires_at")},
 ${time("last_activity_at", true)}, ${time("last_checked_at", true)},
 last_check_status TEXT CHECK(last_check_status IN ('success','error')),last_check_error TEXT,
 consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK(consecutive_failures>=0),
 ${time("notification_recorded_at", true)}, ${time("created_at")},${time("updated_at")},${time("ended_at", true)},
 topic TEXT NOT NULL DEFAULT '定期汇报新的进展或回复',
 planning_state TEXT NOT NULL DEFAULT 'ready',
 decision_version INTEGER NOT NULL DEFAULT 0,
 selected_interval_seconds INTEGER,
 CHECK((status='ended' AND end_reason IS NOT NULL AND ended_at IS NOT NULL) OR (status!='ended' AND end_reason IS NULL AND ended_at IS NULL)),
 CHECK(hard_expires_at=created_at+max_lifetime_seconds*1000 AND expires_at<=hard_expires_at),
 CHECK((type='poll' AND dsh_session_id IS NOT NULL AND check_interval_seconds IS NOT NULL) OR (type='push' AND check_interval_seconds IS NULL))
) STRICT;
CREATE TABLE relay_message (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(id))>0),agent TEXT NOT NULL CHECK(agent IN ('claude','codex','agy')),
 external_session_id TEXT NOT NULL CHECK(length(trim(external_session_id))>0),subscription_id TEXT REFERENCES relay_subscription(id),
 content TEXT NOT NULL CHECK(length(trim(content))>0),status TEXT NOT NULL DEFAULT 'sending' CHECK(status IN ('queued','sending','sent','rejected','failed','unknown')),
 error TEXT,external_ref TEXT,${time("created_at")},${time("sent_at", true)},${time("acked_at", true)},ack_summary TEXT,
 CHECK((status='sent' AND sent_at IS NOT NULL) OR (status!='sent' AND sent_at IS NULL)),
 CHECK(acked_at IS NULL OR status='sent')
) STRICT;
CREATE TABLE relay_targeted_notification (
 request_id TEXT PRIMARY KEY NOT NULL,
 agent TEXT NOT NULL CHECK(agent IN ('claude','codex','agy')),
 external_session_id TEXT NOT NULL,
 dsh_session_id TEXT NOT NULL,
 summary TEXT NOT NULL, result TEXT NOT NULL, external_ref TEXT,
 delivery_key TEXT NOT NULL UNIQUE,
 state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','delivering','delivered','unknown','failed')),
 attempts INTEGER NOT NULL DEFAULT 0,
 retry_at INTEGER, error TEXT, created_at INTEGER NOT NULL
) STRICT;
INSERT INTO relay_subscription SELECT * FROM relay_subscription_v11_backup;
INSERT INTO relay_message SELECT * FROM relay_message_v11_backup;
INSERT INTO relay_targeted_notification SELECT * FROM relay_targeted_notification_v11_backup;
DROP TABLE relay_subscription_v11_backup;
DROP TABLE relay_message_v11_backup;
DROP TABLE relay_targeted_notification_v11_backup;
DROP TRIGGER IF EXISTS notification_source;
CREATE TRIGGER notification_source BEFORE INSERT ON relay_notification BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM relay_subscription WHERE id=NEW.subscription_id AND type=NEW.source) THEN RAISE(ABORT,'通知来源不匹配') END; END;
CREATE TRIGGER notification_marker BEFORE UPDATE OF notification_recorded_at ON relay_subscription WHEN OLD.notification_recorded_at IS NOT NULL AND NEW.notification_recorded_at IS NOT OLD.notification_recorded_at BEGIN SELECT RAISE(ABORT,'通知标记不可清空或修改'); END;
CREATE TRIGGER message_route_insert BEFORE INSERT ON relay_message WHEN NEW.subscription_id IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM relay_subscription WHERE id=NEW.subscription_id AND agent=NEW.agent AND external_session_id=NEW.external_session_id) THEN RAISE(ABORT,'消息路由不匹配') END; END;
CREATE TRIGGER message_route_update BEFORE UPDATE ON relay_message WHEN NEW.subscription_id IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM relay_subscription WHERE id=NEW.subscription_id AND agent=NEW.agent AND external_session_id=NEW.external_session_id) THEN RAISE(ABORT,'消息路由不匹配') END; END;
CREATE INDEX subscription_list ON relay_subscription(created_at DESC,id DESC);
CREATE INDEX subscription_filter ON relay_subscription(owner,agent,type,status);
CREATE INDEX subscription_expiry ON relay_subscription(status,expires_at);
CREATE UNIQUE INDEX subscription_one_live_bridge ON relay_subscription(agent,external_session_id) WHERE status!='ended';
CREATE INDEX message_list ON relay_message(created_at DESC,id DESC);
CREATE INDEX message_route ON relay_message(agent,external_session_id,subscription_id);
CREATE INDEX message_queue ON relay_message(status,agent,external_session_id,created_at);
CREATE INDEX targeted_notification_due ON relay_targeted_notification(state,retry_at,created_at);
`,
  `
-- 解除静态 Agent 枚举锁死，改用格式约束；合法 Agent 白名单由运行期 AdapterRegistry 统一校验，
-- 后续接入新 Agent 无需再做数据库表重建迁移。
PRAGMA defer_foreign_keys=ON;
CREATE TEMP TABLE relay_subscription_v12_backup AS SELECT * FROM relay_subscription;
CREATE TEMP TABLE relay_message_v12_backup AS SELECT * FROM relay_message;
CREATE TEMP TABLE relay_targeted_notification_v12_backup AS SELECT * FROM relay_targeted_notification;
DROP TABLE relay_message;
DROP TABLE relay_targeted_notification;
DROP TABLE relay_subscription;
CREATE TABLE relay_subscription (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(id))>0), owner TEXT NOT NULL CHECK(length(trim(owner))>0),
 type TEXT NOT NULL CHECK(type IN ('poll','push')), agent TEXT NOT NULL CHECK(length(agent) BETWEEN 1 AND 32 AND agent GLOB '[a-z0-9_-]*' AND agent NOT GLOB '*[^a-z0-9_-]*'),
 external_session_id TEXT NOT NULL CHECK(length(trim(external_session_id))>0), external_session_title TEXT, external_cwd TEXT,
 dsh_session_id TEXT CHECK(dsh_session_id IS NULL OR length(trim(dsh_session_id))>0),
 status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','ended')),
 end_reason TEXT CHECK(end_reason IN ('completed','failed','idle_timeout','expired','session_closed','unreachable','delivered','user_stopped')),
 check_interval_seconds INTEGER CHECK(check_interval_seconds IS NULL OR check_interval_seconds>=60),
 idle_timeout_seconds INTEGER NOT NULL CHECK(idle_timeout_seconds>0),
 max_lifetime_seconds INTEGER NOT NULL CHECK(max_lifetime_seconds>0),
 max_consecutive_failures INTEGER NOT NULL CHECK(max_consecutive_failures>0),
 schedule_task_id TEXT, cursor TEXT CHECK(cursor IS NULL OR json_valid(cursor)),
 ${time("expires_at")}, ${time("hard_expires_at")},
 ${time("last_activity_at", true)}, ${time("last_checked_at", true)},
 last_check_status TEXT CHECK(last_check_status IN ('success','error')),last_check_error TEXT,
 consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK(consecutive_failures>=0),
 ${time("notification_recorded_at", true)}, ${time("created_at")},${time("updated_at")},${time("ended_at", true)},
 topic TEXT NOT NULL DEFAULT '定期汇报新的进展或回复',
 planning_state TEXT NOT NULL DEFAULT 'ready',
 decision_version INTEGER NOT NULL DEFAULT 0,
 selected_interval_seconds INTEGER,
 CHECK((status='ended' AND end_reason IS NOT NULL AND ended_at IS NOT NULL) OR (status!='ended' AND end_reason IS NULL AND ended_at IS NULL)),
 CHECK(hard_expires_at=created_at+max_lifetime_seconds*1000 AND expires_at<=hard_expires_at),
 CHECK((type='poll' AND dsh_session_id IS NOT NULL AND check_interval_seconds IS NOT NULL) OR (type='push' AND check_interval_seconds IS NULL))
) STRICT;
CREATE TABLE relay_message (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(id))>0),agent TEXT NOT NULL CHECK(length(agent) BETWEEN 1 AND 32 AND agent GLOB '[a-z0-9_-]*' AND agent NOT GLOB '*[^a-z0-9_-]*'),
 external_session_id TEXT NOT NULL CHECK(length(trim(external_session_id))>0),subscription_id TEXT REFERENCES relay_subscription(id),
 content TEXT NOT NULL CHECK(length(trim(content))>0),status TEXT NOT NULL DEFAULT 'sending' CHECK(status IN ('queued','sending','sent','rejected','failed','unknown')),
 error TEXT,external_ref TEXT,${time("created_at")},${time("sent_at", true)},${time("acked_at", true)},ack_summary TEXT,
 CHECK((status='sent' AND sent_at IS NOT NULL) OR (status!='sent' AND sent_at IS NULL)),
 CHECK(acked_at IS NULL OR status='sent')
) STRICT;
CREATE TABLE relay_targeted_notification (
 request_id TEXT PRIMARY KEY NOT NULL,
 agent TEXT NOT NULL CHECK(length(agent) BETWEEN 1 AND 32 AND agent GLOB '[a-z0-9_-]*' AND agent NOT GLOB '*[^a-z0-9_-]*'),
 external_session_id TEXT NOT NULL,
 dsh_session_id TEXT NOT NULL,
 summary TEXT NOT NULL, result TEXT NOT NULL, external_ref TEXT,
 delivery_key TEXT NOT NULL UNIQUE,
 state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','delivering','delivered','unknown','failed')),
 attempts INTEGER NOT NULL DEFAULT 0,
 retry_at INTEGER, error TEXT, created_at INTEGER NOT NULL
) STRICT;
INSERT INTO relay_subscription SELECT * FROM relay_subscription_v12_backup;
INSERT INTO relay_message SELECT * FROM relay_message_v12_backup;
INSERT INTO relay_targeted_notification SELECT * FROM relay_targeted_notification_v12_backup;
DROP TABLE relay_subscription_v12_backup;
DROP TABLE relay_message_v12_backup;
DROP TABLE relay_targeted_notification_v12_backup;
DROP TRIGGER IF EXISTS notification_source;
CREATE TRIGGER notification_source BEFORE INSERT ON relay_notification BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM relay_subscription WHERE id=NEW.subscription_id AND type=NEW.source) THEN RAISE(ABORT,'通知来源不匹配') END; END;
CREATE TRIGGER notification_marker BEFORE UPDATE OF notification_recorded_at ON relay_subscription WHEN OLD.notification_recorded_at IS NOT NULL AND NEW.notification_recorded_at IS NOT OLD.notification_recorded_at BEGIN SELECT RAISE(ABORT,'通知标记不可清空或修改'); END;
CREATE TRIGGER message_route_insert BEFORE INSERT ON relay_message WHEN NEW.subscription_id IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM relay_subscription WHERE id=NEW.subscription_id AND agent=NEW.agent AND external_session_id=NEW.external_session_id) THEN RAISE(ABORT,'消息路由不匹配') END; END;
CREATE TRIGGER message_route_update BEFORE UPDATE ON relay_message WHEN NEW.subscription_id IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM relay_subscription WHERE id=NEW.subscription_id AND agent=NEW.agent AND external_session_id=NEW.external_session_id) THEN RAISE(ABORT,'消息路由不匹配') END; END;
CREATE INDEX subscription_list ON relay_subscription(created_at DESC,id DESC);
CREATE INDEX subscription_filter ON relay_subscription(owner,agent,type,status);
CREATE INDEX subscription_expiry ON relay_subscription(status,expires_at);
CREATE UNIQUE INDEX subscription_one_live_bridge ON relay_subscription(agent,external_session_id) WHERE status!='ended';
CREATE INDEX message_list ON relay_message(created_at DESC,id DESC);
CREATE INDEX message_route ON relay_message(agent,external_session_id,subscription_id);
CREATE INDEX message_queue ON relay_message(status,agent,external_session_id,created_at);
CREATE INDEX targeted_notification_due ON relay_targeted_notification(state,retry_at,created_at);
`,
  `
-- 豆包单向外部 Agent 本地登记会话与轮次记录表（仅管理本插件创建的豆包会话）。
CREATE TABLE relay_doubao_session (
 conversation_id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(conversation_id))>0),
 title TEXT,
 last_section_id TEXT,
 last_message_index INTEGER,
 ${time("created_at")},
 ${time("updated_at")}
) STRICT;
CREATE INDEX doubao_session_updated ON relay_doubao_session(updated_at DESC, conversation_id DESC);
CREATE TABLE relay_doubao_turn (
 message_id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(message_id))>0),
 conversation_id TEXT NOT NULL REFERENCES relay_doubao_session(conversation_id) ON DELETE CASCADE,
 question_id TEXT,
 reply_message_id TEXT,
 section_id TEXT,
 deep_think INTEGER NOT NULL DEFAULT 0 CHECK(deep_think IN (0,1)),
 status TEXT NOT NULL CHECK(status IN ('running','completed','failed','unknown')),
 reply TEXT,
 error TEXT,
 ${time("created_at")},
 ${time("updated_at")}
) STRICT;
CREATE INDEX doubao_turn_session ON relay_doubao_turn(conversation_id, created_at DESC, message_id DESC);
`,
  `
-- T9 跨设备接力 v14 迁移：
-- 1) 按 v7/v12 模板开启 defer_foreign_keys，重建 relay_bridge / relay_subscription / relay_message / relay_targeted_notification，
--    全量引入 device_id (DEFAULT 'local')，升级唯一约束、部分索引、触发器与 end_reason('credential_revoked')。
-- 2) 新增远程连接(最多3条)、授权(最多5条活跃)、入站请求归属、按设备独立连续 seq 的 Outbox 与安全审计表。
PRAGMA defer_foreign_keys=ON;
CREATE TEMP TABLE relay_bridge_v14_backup AS SELECT * FROM relay_bridge;
CREATE TEMP TABLE relay_subscription_v14_backup AS SELECT * FROM relay_subscription;
CREATE TEMP TABLE relay_message_v14_backup AS SELECT * FROM relay_message;
CREATE TEMP TABLE relay_targeted_notification_v14_backup AS SELECT * FROM relay_targeted_notification;
DROP TABLE relay_message;
DROP TABLE relay_targeted_notification;
DROP TABLE relay_subscription;
DROP TABLE relay_bridge;
CREATE TABLE relay_bridge (
 id TEXT PRIMARY KEY,
 device_id TEXT NOT NULL DEFAULT 'local' CHECK(length(trim(device_id))>0 AND length(device_id)<=128),
 agent TEXT NOT NULL,
 external_session_id TEXT NOT NULL,
 dsh_session_id TEXT,
 muted INTEGER NOT NULL DEFAULT 0,
 UNIQUE(device_id,agent,external_session_id)
) STRICT;
CREATE TABLE relay_subscription (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(id))>0),
 device_id TEXT NOT NULL DEFAULT 'local' CHECK(length(trim(device_id))>0 AND length(device_id)<=128),
 owner TEXT NOT NULL CHECK(length(trim(owner))>0),
 type TEXT NOT NULL CHECK(type IN ('poll','push')),
 agent TEXT NOT NULL CHECK(length(agent) BETWEEN 1 AND 32 AND agent GLOB '[a-z0-9_-]*' AND agent NOT GLOB '*[^a-z0-9_-]*'),
 external_session_id TEXT NOT NULL CHECK(length(trim(external_session_id))>0), external_session_title TEXT, external_cwd TEXT,
 dsh_session_id TEXT CHECK(dsh_session_id IS NULL OR length(trim(dsh_session_id))>0),
 status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','ended')),
 end_reason TEXT CHECK(end_reason IN ('completed','failed','idle_timeout','expired','session_closed','unreachable','delivered','user_stopped','credential_revoked')),
 check_interval_seconds INTEGER CHECK(check_interval_seconds IS NULL OR check_interval_seconds>=60),
 idle_timeout_seconds INTEGER NOT NULL CHECK(idle_timeout_seconds>0),
 max_lifetime_seconds INTEGER NOT NULL CHECK(max_lifetime_seconds>0),
 max_consecutive_failures INTEGER NOT NULL CHECK(max_consecutive_failures>0),
 schedule_task_id TEXT, cursor TEXT CHECK(cursor IS NULL OR json_valid(cursor)),
 ${time("expires_at")}, ${time("hard_expires_at")},
 ${time("last_activity_at", true)}, ${time("last_checked_at", true)},
 last_check_status TEXT CHECK(last_check_status IN ('success','error')),last_check_error TEXT,
 consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK(consecutive_failures>=0),
 ${time("notification_recorded_at", true)}, ${time("created_at")},${time("updated_at")},${time("ended_at", true)},
 topic TEXT NOT NULL DEFAULT '定期汇报新的进展或回复',
 planning_state TEXT NOT NULL DEFAULT 'ready',
 decision_version INTEGER NOT NULL DEFAULT 0,
 selected_interval_seconds INTEGER,
 CHECK((status='ended' AND end_reason IS NOT NULL AND ended_at IS NOT NULL) OR (status!='ended' AND end_reason IS NULL AND ended_at IS NULL)),
 CHECK(hard_expires_at=created_at+max_lifetime_seconds*1000 AND expires_at<=hard_expires_at),
 CHECK((type='poll' AND dsh_session_id IS NOT NULL AND check_interval_seconds IS NOT NULL) OR (type='push' AND check_interval_seconds IS NULL))
) STRICT;
CREATE TABLE relay_message (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(id))>0),
 device_id TEXT NOT NULL DEFAULT 'local' CHECK(length(trim(device_id))>0 AND length(device_id)<=128),
 agent TEXT NOT NULL CHECK(length(agent) BETWEEN 1 AND 32 AND agent GLOB '[a-z0-9_-]*' AND agent NOT GLOB '*[^a-z0-9_-]*'),
 external_session_id TEXT NOT NULL CHECK(length(trim(external_session_id))>0),subscription_id TEXT REFERENCES relay_subscription(id),
 content TEXT NOT NULL CHECK(length(trim(content))>0),status TEXT NOT NULL DEFAULT 'sending' CHECK(status IN ('queued','sending','sent','rejected','failed','unknown')),
 error TEXT,external_ref TEXT,${time("created_at")},${time("sent_at", true)},${time("acked_at", true)},ack_summary TEXT,
 CHECK((status='sent' AND sent_at IS NOT NULL) OR (status!='sent' AND sent_at IS NULL)),
 CHECK(acked_at IS NULL OR status='sent')
) STRICT;
CREATE TABLE relay_targeted_notification (
 device_id TEXT NOT NULL DEFAULT 'local' CHECK(length(trim(device_id))>0 AND length(device_id)<=128),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 agent TEXT NOT NULL CHECK(length(agent) BETWEEN 1 AND 32 AND agent GLOB '[a-z0-9_-]*' AND agent NOT GLOB '*[^a-z0-9_-]*'),
 external_session_id TEXT NOT NULL,
 dsh_session_id TEXT NOT NULL,
 summary TEXT NOT NULL, result TEXT NOT NULL, external_ref TEXT,
 delivery_key TEXT NOT NULL UNIQUE,
 state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','delivering','delivered','unknown','failed')),
 attempts INTEGER NOT NULL DEFAULT 0,
 retry_at INTEGER, error TEXT, created_at INTEGER NOT NULL,
 PRIMARY KEY(device_id, request_id)
) STRICT;
INSERT INTO relay_bridge (id, device_id, agent, external_session_id, dsh_session_id, muted)
 SELECT id, 'local', agent, external_session_id, dsh_session_id, muted FROM relay_bridge_v14_backup;
INSERT INTO relay_subscription (
 id, device_id, owner, type, agent, external_session_id, external_session_title, external_cwd, dsh_session_id,
 status, end_reason, check_interval_seconds, idle_timeout_seconds, max_lifetime_seconds, max_consecutive_failures,
 schedule_task_id, cursor, expires_at, hard_expires_at, last_activity_at, last_checked_at, last_check_status,
 last_check_error, consecutive_failures, notification_recorded_at, created_at, updated_at, ended_at,
 topic, planning_state, decision_version, selected_interval_seconds
)
 SELECT
 id, 'local', owner, type, agent, external_session_id, external_session_title, external_cwd, dsh_session_id,
 status, end_reason, check_interval_seconds, idle_timeout_seconds, max_lifetime_seconds, max_consecutive_failures,
 schedule_task_id, cursor, expires_at, hard_expires_at, last_activity_at, last_checked_at, last_check_status,
 last_check_error, consecutive_failures, notification_recorded_at, created_at, updated_at, ended_at,
 topic, planning_state, decision_version, selected_interval_seconds
 FROM relay_subscription_v14_backup;
INSERT INTO relay_message (
 id, device_id, agent, external_session_id, subscription_id, content, status, error, external_ref,
 created_at, sent_at, acked_at, ack_summary
)
 SELECT
 id, 'local', agent, external_session_id, subscription_id, content, status, error, external_ref,
 created_at, sent_at, acked_at, ack_summary
 FROM relay_message_v14_backup;
INSERT INTO relay_targeted_notification (
 device_id, request_id, agent, external_session_id, dsh_session_id, summary, result, external_ref,
 delivery_key, state, attempts, retry_at, error, created_at
)
 SELECT
 'local', request_id, agent, external_session_id, dsh_session_id, summary, result, external_ref,
 delivery_key, state, attempts, retry_at, error, created_at
 FROM relay_targeted_notification_v14_backup;
DROP TABLE relay_bridge_v14_backup;
DROP TABLE relay_subscription_v14_backup;
DROP TABLE relay_message_v14_backup;
DROP TABLE relay_targeted_notification_v14_backup;
DROP TRIGGER IF EXISTS notification_source;
CREATE TRIGGER notification_source BEFORE INSERT ON relay_notification BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM relay_subscription WHERE id=NEW.subscription_id AND type=NEW.source) THEN RAISE(ABORT,'通知来源不匹配') END; END;
CREATE TRIGGER notification_marker BEFORE UPDATE OF notification_recorded_at ON relay_subscription WHEN OLD.notification_recorded_at IS NOT NULL AND NEW.notification_recorded_at IS NOT OLD.notification_recorded_at BEGIN SELECT RAISE(ABORT,'通知标记不可清空或修改'); END;
CREATE TRIGGER message_route_insert BEFORE INSERT ON relay_message WHEN NEW.subscription_id IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM relay_subscription WHERE id=NEW.subscription_id AND device_id=NEW.device_id AND agent=NEW.agent AND external_session_id=NEW.external_session_id) THEN RAISE(ABORT,'消息路由不匹配') END; END;
CREATE TRIGGER message_route_update BEFORE UPDATE ON relay_message WHEN NEW.subscription_id IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM relay_subscription WHERE id=NEW.subscription_id AND device_id=NEW.device_id AND agent=NEW.agent AND external_session_id=NEW.external_session_id) THEN RAISE(ABORT,'消息路由不匹配') END; END;
CREATE INDEX bridge_receiver ON relay_bridge(dsh_session_id);
CREATE INDEX subscription_list ON relay_subscription(created_at DESC,id DESC);
CREATE INDEX subscription_filter ON relay_subscription(owner,device_id,agent,type,status);
CREATE INDEX subscription_expiry ON relay_subscription(status,expires_at);
CREATE UNIQUE INDEX subscription_one_live_bridge ON relay_subscription(device_id,agent,external_session_id) WHERE status!='ended';
CREATE INDEX message_list ON relay_message(created_at DESC,id DESC);
CREATE INDEX message_route ON relay_message(device_id,agent,external_session_id,subscription_id);
CREATE INDEX message_queue ON relay_message(status,device_id,agent,external_session_id,created_at);
CREATE INDEX targeted_notification_due ON relay_targeted_notification(state,retry_at,created_at);

-- 主控端 A：远程连接配置（最多 3 条，按 remote_device_id 唯一防同机重复占槽，不含私钥与 e2ee_key）
CREATE TABLE relay_remote_peer (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(id))>0),
 name TEXT NOT NULL CHECK(length(trim(name))>0 AND length(name)<=100),
 endpoint_url TEXT NOT NULL CHECK(length(trim(endpoint_url))>0 AND length(endpoint_url)<=1000),
 endpoint_generation INTEGER NOT NULL DEFAULT 1 CHECK(endpoint_generation>=1),
 remote_device_id TEXT NOT NULL UNIQUE CHECK(length(trim(remote_device_id))>0 AND length(remote_device_id)<=128 AND remote_device_id!='local'),
 remote_sign_public_key TEXT NOT NULL CHECK(length(trim(remote_sign_public_key))>0),
 grant_generation INTEGER NOT NULL DEFAULT 1 CHECK(grant_generation>=1),
 allow_local_skill_relay INTEGER NOT NULL DEFAULT 0 CHECK(allow_local_skill_relay IN (0,1)),
 tls_ca_or_pin TEXT,
 status TEXT NOT NULL DEFAULT 'connected' CHECK(status IN ('connected','unreachable','disconnected','credential_revoked')),
 permissions_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(permissions_json)),
 agents_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(agents_json)),
 outbox_epoch TEXT,
 outbox_seq INTEGER NOT NULL DEFAULT 0 CHECK(outbox_seq>=0),
 last_error_code TEXT,
 last_error TEXT,
 ${time("last_seen_at", true)},
 ${time("created_at")},
 ${time("updated_at")}
) STRICT;
CREATE TRIGGER remote_peer_max_3 BEFORE INSERT ON relay_remote_peer BEGIN
 SELECT CASE WHEN (SELECT COUNT(*) FROM relay_remote_peer)>=3 THEN RAISE(ABORT,'最多保存 3 个远程连接配置') END;
END;

-- 被访问端 B：已授权远端主控列表（活跃/待确认最多 5 台；revoked 保留轻量墓碑用于返回签名拒绝）
CREATE TABLE relay_remote_grant (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(id))>0),
 peer_device_id TEXT NOT NULL UNIQUE CHECK(length(trim(peer_device_id))>0 AND length(peer_device_id)<=128 AND peer_device_id!='local'),
 peer_name TEXT NOT NULL CHECK(length(trim(peer_name))>0 AND length(peer_name)<=100),
 peer_sign_public_key TEXT NOT NULL CHECK(length(trim(peer_sign_public_key))>0),
 key_fingerprint TEXT NOT NULL CHECK(length(trim(key_fingerprint))>0),
 grant_generation INTEGER NOT NULL DEFAULT 1 CHECK(grant_generation>=1),
 status TEXT NOT NULL DEFAULT 'pending_confirm' CHECK(status IN ('pending_confirm','active','revoked')),
 permissions_json TEXT NOT NULL DEFAULT '{"read":true,"notify":true,"send":false}' CHECK(json_valid(permissions_json)),
 session_scope TEXT NOT NULL DEFAULT 'all' CHECK(session_scope IN ('all','allowlist')),
 session_allowlist_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(session_allowlist_json)),
 mask_cwd INTEGER NOT NULL DEFAULT 1 CHECK(mask_cwd IN (0,1)),
 ${time("last_seen_at", true)},
 ${time("revoked_at", true)},
 ${time("created_at")},
 ${time("updated_at")}
) STRICT;
CREATE TRIGGER remote_grant_max_5_insert BEFORE INSERT ON relay_remote_grant WHEN NEW.status!='revoked' BEGIN
 SELECT CASE WHEN (SELECT COUNT(*) FROM relay_remote_grant WHERE status!='revoked')>=5 THEN RAISE(ABORT,'最多授权 5 台远程主控设备') END;
END;
CREATE TRIGGER remote_grant_max_5_update BEFORE UPDATE OF status ON relay_remote_grant WHEN OLD.status='revoked' AND NEW.status!='revoked' BEGIN
 SELECT CASE WHEN (SELECT COUNT(*) FROM relay_remote_grant WHERE status!='revoked')>=5 THEN RAISE(ABORT,'最多授权 5 台远程主控设备') END;
END;

-- 被访问端 B：跨机入站发送请求归属表（按发起设备 + request_id 幂等防重与 unknown 对账）
CREATE TABLE relay_remote_inbound (
 peer_device_id TEXT NOT NULL CHECK(length(trim(peer_device_id))>0),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 agent TEXT NOT NULL CHECK(length(agent) BETWEEN 1 AND 32 AND agent GLOB '[a-z0-9_-]*' AND agent NOT GLOB '*[^a-z0-9_-]*'),
 external_session_id TEXT NOT NULL CHECK(length(trim(external_session_id))>0),
 content_hash TEXT NOT NULL CHECK(length(trim(content_hash))>0),
 message_id TEXT,
 status TEXT NOT NULL DEFAULT 'sending' CHECK(status IN ('queued','sending','sent','rejected','failed','unknown')),
 external_ref TEXT,
 error TEXT,
 ${time("acked_at", true)},
 ack_summary TEXT,
 ${time("created_at")},
 ${time("updated_at")},
 PRIMARY KEY(peer_device_id, request_id)
) STRICT;
CREATE INDEX remote_inbound_created ON relay_remote_inbound(created_at);

-- 被访问端 B：按目标设备独立连续递增 seq 的 Outbox 状态与条目
CREATE TABLE relay_remote_outbox_state (
 grant_id TEXT PRIMARY KEY NOT NULL REFERENCES relay_remote_grant(id) ON DELETE CASCADE,
 epoch TEXT NOT NULL CHECK(length(trim(epoch))>0),
 acked_seq INTEGER NOT NULL DEFAULT 0 CHECK(acked_seq>=0),
 next_seq INTEGER NOT NULL DEFAULT 1 CHECK(next_seq>=1),
 ${time("updated_at")}
) STRICT;
CREATE TABLE relay_remote_outbox_item (
 grant_id TEXT NOT NULL REFERENCES relay_remote_grant(id) ON DELETE CASCADE,
 epoch TEXT NOT NULL CHECK(length(trim(epoch))>0),
 seq INTEGER NOT NULL CHECK(seq>=1),
 event_id TEXT NOT NULL CHECK(length(trim(event_id))>0),
 origin_device_id TEXT NOT NULL DEFAULT 'local' CHECK(origin_device_id='local'),
 agent TEXT NOT NULL CHECK(length(agent) BETWEEN 1 AND 32 AND agent GLOB '[a-z0-9_-]*' AND agent NOT GLOB '*[^a-z0-9_-]*'),
 external_session_id TEXT NOT NULL CHECK(length(trim(external_session_id))>0),
 summary TEXT NOT NULL,
 result TEXT NOT NULL,
 external_ref TEXT,
 ${time("created_at")},
 PRIMARY KEY(grant_id, epoch, seq),
 UNIQUE(grant_id, event_id)
) STRICT;
CREATE INDEX remote_outbox_created ON relay_remote_outbox_item(created_at);

-- 被访问端 B：轻量安全审计记录（不含标题、cwd、正文与密钥）
CREATE TABLE relay_remote_audit (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 event_type TEXT NOT NULL CHECK(length(trim(event_type))>0),
 peer_device_id TEXT,
 result TEXT NOT NULL CHECK(length(trim(result))>0),
 detail_code TEXT,
 ${time("created_at")}
) STRICT;
CREATE INDEX remote_audit_created ON relay_remote_audit(created_at DESC, id DESC);
`,
];
