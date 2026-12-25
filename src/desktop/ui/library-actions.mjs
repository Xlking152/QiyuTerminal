// Routing only. Each operation retains its own owner, role and version checks.
const library = new Set([
 'select-group','select-group-settings','save-group-workspace',
 'memory-service-status','memory-service-restart',
 'codex-checkpoint','backup','restore-check','restore-preview','restore-commit','save-backup-directory',
 'preview-personal-memory','include-personal-memory','media-settings','media-folder','archive-folder',
 'save-rules','diagnostic-entry',
 'list-role-memory','read-memory','read-memory-retrieval-status','relation-neighbors',
 'read-natural-chat-settings','save-natural-chat-settings','manage-memory-index',
 'read-library-record','read-library-sources','read-soul-sources','list-profile-cards',
 'list-media','media-preview','read-retrieval-trace','list-memory-history',
 'save-assistant-identity','pick-role-avatar','pick-role-portrait','set-role-avatar',
 'set-role-portrait-file','set-role-avatar-from-media','set-role-portrait-from-media',
 'remove-role-portrait','confirm-identity-change','reject-identity-change',
 'preview-profile-card-change','confirm-profile-card-change','reject-profile-card-change',
 'correct-soul-record','promote-observation-card','preview-library-change','confirm-library-change',
 'preview-memory-retrieval','list-memory-topic-associations','change-memory-topic-association',
 'save-memory-retrieval-settings','relation-preview','relation-confirm','save-personal',
 'confirm-memory','set-persona-core','reject-memory','promote-memory','search-history'
]);
export const libraryAction = action => library.has(action);
