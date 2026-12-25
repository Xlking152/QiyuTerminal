export const RPG_HOST_API_VERSION = 1;

/**
 * 跑团 UI 访问终端宿主能力的唯一边界封装（hostApiVersion: 1）。
 * 跑团工作台与状态存储仅通过此接口与宿主通信，不直接依赖宿主内部实现。
 */
export function createRpgHostClient(request) {
  const canInvoke = typeof request === 'function';

  return Object.freeze({
    hostApiVersion: RPG_HOST_API_VERSION,
    available: canInvoke,

    storage: Object.freeze({
      loadState: (opts = {}) => (canInvoke ? request('rpg', 'loadState', opts) : Promise.resolve({ exists: false, state: null })),
      saveState: (state, opts = {}) => (canInvoke ? request('rpg', 'saveState', { state, ...opts }) : Promise.resolve({ ok: false })),
      migrateLegacy: legacyState => (canInvoke ? request('rpg', 'migrateLegacy', { legacyState }) : Promise.resolve({ ok: false, migrated: false })),
      savePortrait: ({ cardId, formId = '', dataUrl }) => (
        canInvoke ? request('rpg', 'savePortrait', { cardId, formId, dataUrl }) : Promise.resolve({ ok: false })
      ),
      readPortrait: avatarPath => (
        canInvoke ? request('rpg', 'readPortrait', { path: avatarPath }) : Promise.resolve({ ok: false })
      ),
    }),

    lounge: Object.freeze({
      getContext: roomId => (canInvoke ? request('rpg', 'loungeContext', { roomId }) : Promise.resolve({ injected: false, systemContext: '' })),
    }),

    bridge: Object.freeze({
      discover: (opts = {}) => (canInvoke ? request('rpgmap', 'discover', opts) : Promise.resolve({ ok: false, tier: 'L3', status: 'manual-required' })),
      launchAndConnect: (opts = {}) => (canInvoke ? request('rpgmap', 'launchAndConnect', opts) : Promise.resolve({ ok: false, tier: 'L2', status: 'unavailable' })),
      pickExe: () => (canInvoke ? request('rpgmap', 'pickExe', {}) : Promise.resolve({ canceled: true, exePath: '' })),
      ping: opts => (canInvoke ? request('rpgmap', 'ping', opts) : Promise.resolve({ ok: false })),
      initialize: opts => (canInvoke ? request('rpgmap', 'initialize', opts) : Promise.resolve({ ok: false })),
      listTools: opts => (canInvoke ? request('rpgmap', 'listTools', opts) : Promise.resolve({ ok: false, tools: [] })),
      callTool: (name, args = {}, opts = {}) => (canInvoke ? request('rpgmap', 'callTool', { ...opts, name, arguments: args }) : Promise.resolve({ ok: false })),
      disconnect: () => (canInvoke ? request('rpgmap', 'disconnect', {}) : Promise.resolve({ ok: true, connected: false })),
      getCachedCapabilities: () => (canInvoke ? request('rpgmap', 'getCachedCapabilities', {}) : Promise.resolve({ ok: false })),
      setLoungeTools: opts => (canInvoke ? request('rpgmap', 'setLoungeTools', opts) : Promise.resolve({ ok: false })),
      getMapState: opts => (canInvoke ? request('rpgmap', 'getMapState', opts) : Promise.resolve({ ok: false })),
      rollDice: opts => (canInvoke ? request('rpgmap', 'rollDice', opts) : Promise.resolve({ ok: false })),
    }),

    memory: Object.freeze({
      writeCampaignMemory: payload => (canInvoke ? request('rpg', 'writeCampaignMemory', payload) : Promise.resolve({ ok: false })),
      listCampaignMemories: campaignId => (canInvoke ? request('rpg', 'listCampaignMemories', { campaignId }) : Promise.resolve({ ok: true, entries: [] })),
    }),
  });
}
