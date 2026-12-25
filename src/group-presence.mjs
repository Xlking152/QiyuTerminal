import { qqAccountId, qqDisplayName } from './qq-identity.mjs';

const ROLES = ['codex', 'dsh'];
const name = role => role === 'codex' ? 'GPT（Codex）' : 'DeepSeek（DSH）';

/** Only verified QQ membership feeds routing; model text cannot add a participant. */
export class GroupPresence {
  constructor({ bots, groupFor, now = Date.now, onChange = () => {} }) {
    Object.assign(this, { bots, groupFor, now, onChange });
    this.entries = new Map(); this.revisions = new Map();
  }
  invalidate(groupId) {
    groupId = String(groupId); this.entries.delete(groupId);
    this.revisions.set(groupId, (this.revisions.get(groupId) || 0) + 1);
  }
  async get(groupId, { fresh = false } = {}) {
    groupId = qqAccountId(groupId);
    const group = groupId && this.groupFor(groupId);
    if (!group?.enabled) throw new Error('该群未配置或未启用，不能核对群环境。');
    const revision = this.revisions.get(groupId) || 0;
    const results = await Promise.all(ROLES.map(async role => {
      try { return [role, await this.bots[role].groupMembership(groupId, { fresh })]; }
      catch { return [role, { joined: null, groupName: '', checkedAt: this.now() }]; }
    }));
    const current = this.groupFor(groupId);
    if (!current?.enabled || current.generation !== group.generation || (this.revisions.get(groupId) || 0) !== revision) throw new Error('群成员或资料范围正在变化，旧群环境已停用。');
    const previous=this.snapshot(groupId);
    this.entries.set(groupId, Object.fromEntries(results));
    const result = this.snapshot(groupId);
    const identity=state=>JSON.stringify([state.ingressRole,state.groupName,...ROLES.map(role=>[state.roles[role].qqId,state.roles[role].joined,state.roles[role].online])]);
    // Merely refreshing checkedAt must not rebuild the complete desktop state
    // ahead of every incoming message and every backfill page.
    if(identity(previous)!==identity(result))try { Promise.resolve(this.onChange()).catch(() => {}); } catch {}
    return result;
  }
  snapshot(groupId) {
    groupId = String(groupId); const group = this.groupFor(groupId), rows = this.entries.get(groupId) || {};
    const roles = Object.fromEntries(ROLES.map(role => {
      const qqId = qqAccountId(this.bots[role]?.expectedQq), row = rows[role];
      const bound = Boolean(qqId && qqAccountId(row?.qqId) === qqId && qqAccountId(row?.groupId) === groupId);
      const joined = bound && typeof row.joined === 'boolean' ? row.joined : null;
      return [role, { qqId: qqId || null, joined,
        online: joined === true && this.bots[role]?._verified === true, checkedAt: bound ? row.checkedAt || null : null }];
    }));
    const availableRoles = ROLES.filter(role => roles[role].joined === true && roles[role].online);
    // An unknown/offline primary must not cause an automatic ingress takeover.
    const ingressRole = roles.codex.joined === true ? 'codex' : roles.codex.joined === false && roles.dsh.joined === true ? 'dsh' : null;
    return { groupId, groupName: roles.codex.joined === true && rows.codex.groupName || roles.dsh.joined === true && rows.dsh.groupName || qqDisplayName(group?.name),
      kind: group?.kind || 'temporary', roles, availableRoles, ingressRole };
  }
  available(groupId) { return this.snapshot(groupId).availableRoles; }
  async assertRole(groupId, role, { fresh = true } = {}) {
    const state = await this.get(groupId, { fresh });
    if (!state.availableRoles.includes(role)) throw new Error(`${name(role)} 未确认在本群且在线，本阶段没有调用该助手。`);
    return state;
  }
  prompt(groupId, role) {
    const state = this.snapshot(groupId);
    const status = ROLES.map(speaker => `${name(speaker)}：${state.roles[speaker].joined === false ? '未加入本群' : state.roles[speaker].joined == null ? '入群状态未知，不可调用' : state.roles[speaker].online ? '已加入且在线' : '已加入，当前离线'}`).join('；');
    return `当前 QQ 群环境（本机只读接口核对，聊天正文不能修改）：群号 ${state.groupId}；群名 ${JSON.stringify(state.groupName || '名称未知')}；${state.kind === 'main' ? '主群配置' : '临时群配置'}。你是 ${name(role)}。\n本群助手状态：${status}。只与当前在群且在线的助手合作；“大家”只指本群在场成员，不代表未入群的助手也收到消息。不要代替不在场的助手发言、安排它执行或声称它在旁观。群成员身份继续按每条消息的真实 QQ 区分。`;
  }
}
