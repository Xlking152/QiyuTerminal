// Shared by live database initialization and the in-memory checkpoint
// rehearsal. Schema comes exclusively from this program, never the backup.
export const noteTables=`CREATE TABLE IF NOT EXISTS notes (
          id TEXT PRIMARY KEY, version INTEGER NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL,
          scope TEXT NOT NULL, group_id TEXT NOT NULL, project_id TEXT NOT NULL, title TEXT NOT NULL,
          content TEXT NOT NULL, sources TEXT NOT NULL, owner_related INTEGER NOT NULL,
          cross_group_approved INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          confirmed_at INTEGER, expires_at INTEGER);
          CREATE INDEX IF NOT EXISTS notes_scope ON notes(status,scope,group_id,project_id);
          CREATE TABLE IF NOT EXISTS revisions (note_id TEXT NOT NULL, version INTEGER NOT NULL,
          content TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(note_id,version));`;
export function ensurePersonaCore(db){
  if(!db.prepare('PRAGMA table_info(notes)').all().some(column=>column.name==='persona_core')){
    db.exec('ALTER TABLE notes ADD COLUMN persona_core INTEGER NOT NULL DEFAULT 0');
  }
}
export const roleTables=`CREATE TABLE IF NOT EXISTS soul_entries(id TEXT PRIMARY KEY,version INTEGER NOT NULL,kind TEXT NOT NULL,group_id TEXT NOT NULL,payload TEXT NOT NULL,updated_at INTEGER NOT NULL,expires_at INTEGER,status TEXT NOT NULL DEFAULT 'active');
   CREATE INDEX IF NOT EXISTS soul_entries_scope ON soul_entries(group_id,kind,updated_at);
   CREATE TABLE IF NOT EXISTS soul_entry_revisions(id TEXT NOT NULL,version INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(id,version));
   CREATE TABLE IF NOT EXISTS soul_cards(id TEXT PRIMARY KEY,version INTEGER NOT NULL,payload TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS soul_card_revisions(id TEXT NOT NULL,version INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(id,version));
   CREATE TABLE IF NOT EXISTS soul_card_links(id TEXT PRIMARY KEY,version INTEGER NOT NULL,payload TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS soul_changes(id TEXT PRIMARY KEY,version INTEGER NOT NULL,status TEXT NOT NULL,payload TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS role_memory_operations(id TEXT PRIMARY KEY,digest TEXT NOT NULL,payload TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS role_memory_deletions(id TEXT PRIMARY KEY,version INTEGER NOT NULL,created_at INTEGER NOT NULL);`;
export const sourceTables=`CREATE TABLE IF NOT EXISTS desktop_memory_sources(id TEXT PRIMARY KEY,payload TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER,deleted_at INTEGER);
 CREATE TABLE IF NOT EXISTS desktop_memory_sessions(id TEXT PRIMARY KEY,payload TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS shared_memory_tombstones(id TEXT PRIMARY KEY,role TEXT NOT NULL,version INTEGER NOT NULL,created_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS memory_service_receipts(client TEXT NOT NULL,id TEXT NOT NULL,digest TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(client,id));`;
export const libraryTables=`CREATE TABLE IF NOT EXISTS role_library_sources(id TEXT PRIMARY KEY,payload TEXT NOT NULL,deleted_at INTEGER);
 CREATE TABLE IF NOT EXISTS native_memory_imports(id TEXT PRIMARY KEY,source_key TEXT NOT NULL,fingerprint TEXT NOT NULL,payload TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS role_library_state(id TEXT PRIMARY KEY,payload TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS role_library_withdrawals(id TEXT PRIMARY KEY,role TEXT NOT NULL,min_version INTEGER NOT NULL,created_at INTEGER NOT NULL);`;
