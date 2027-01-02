export const savedTables = `CREATE TABLE IF NOT EXISTS saved_chats (
  project TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, title TEXT NOT NULL, updated TEXT NOT NULL, PRIMARY KEY(project,id)
) STRICT;
CREATE TABLE IF NOT EXISTS saved_messages (
  project TEXT NOT NULL, chat TEXT NOT NULL, seq INTEGER NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL,
  body TEXT NOT NULL, created TEXT NOT NULL, PRIMARY KEY(project,chat,seq),
  FOREIGN KEY(project,chat) REFERENCES saved_chats(project,id) ON DELETE CASCADE
) STRICT`

export const archivedTable =
  'CREATE TABLE IF NOT EXISTS archived_runs(run_id TEXT PRIMARY KEY REFERENCES runs(id),archived_at TEXT NOT NULL) STRICT'

export const user_settings = `CREATE TABLE IF NOT EXISTS user_settings (
      id INTEGER PRIMARY KEY CHECK (id=1),
      work_mode TEXT NOT NULL DEFAULT 'self' CHECK(work_mode IN ('self','workers')),
      chat_permissions TEXT CHECK (chat_permissions IN ('ask','auto')),
      notify TEXT CHECK (notify IS NULL OR (json_valid(notify) AND json_type(notify)='object'))
    ) STRICT`

export const notification_credentials =
  'CREATE TABLE IF NOT EXISTS notification_credentials (scope TEXT PRIMARY KEY, sealed BLOB NOT NULL) STRICT'

export const notification_channels = `CREATE TABLE IF NOT EXISTS notification_channels (
    channel TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), revision TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS notification_contacts (
    channel TEXT NOT NULL REFERENCES notification_channels(channel) ON DELETE CASCADE,
    alias TEXT NOT NULL, member TEXT NOT NULL, PRIMARY KEY(channel,alias)
  ) STRICT`

export const notification_history = `CREATE TABLE IF NOT EXISTS notification_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, channel TEXT NOT NULL,
      kind TEXT NOT NULL, outcome TEXT NOT NULL
    ) STRICT`

export const discardedRequests =
  'CREATE TABLE IF NOT EXISTS discarded_requests(caller_fingerprint TEXT NOT NULL, request_id TEXT NOT NULL, PRIMARY KEY(caller_fingerprint,request_id)) STRICT'

export const retiredRevisions = 'CREATE TABLE IF NOT EXISTS retired_revisions(revision INTEGER PRIMARY KEY) STRICT'

export const deviceBotsTable = `CREATE TABLE IF NOT EXISTS device_bots (
  workspace TEXT NOT NULL,
  device TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL COLLATE NOCASE,
  role TEXT NOT NULL,
  route TEXT NOT NULL,
  storage TEXT NOT NULL,
  home TEXT UNIQUE REFERENCES conversations(id),
  PRIMARY KEY(workspace,device,id),
  UNIQUE(workspace,device,name)
) STRICT;
CREATE TABLE IF NOT EXISTS device_bot_history (
  workspace TEXT NOT NULL,
  device TEXT NOT NULL,
  bot TEXT NOT NULL,
  home TEXT PRIMARY KEY REFERENCES conversations(id),
  FOREIGN KEY(workspace,device,bot) REFERENCES device_bots(workspace,device,id)
) STRICT`

export const deviceBotEdits = `CREATE TABLE IF NOT EXISTS device_bot_edits (
  workspace TEXT NOT NULL,
  device TEXT NOT NULL,
  bot TEXT NOT NULL,
  revision TEXT NOT NULL,
  base TEXT NOT NULL,
  home TEXT,
  PRIMARY KEY(workspace,device,bot),
  FOREIGN KEY(workspace,device,bot) REFERENCES device_bots(workspace,device,id)
) STRICT;
CREATE TABLE IF NOT EXISTS device_bot_labels (
  home TEXT PRIMARY KEY REFERENCES device_bot_history(home),
  name TEXT NOT NULL,
  role TEXT NOT NULL
) STRICT`
