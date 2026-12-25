const TYPES = { image: 'image', mface: 'image', face: 'image', video: 'video', record: 'audio', audio: 'audio', file: 'file' };
const label = value => typeof value === 'string' ? value.slice(0, 500).replace(/https?:\/\/\S+/gi, '[链接已省略]').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) : '';
const faceId = value => /^\d{1,10}$/.test(String(value ?? '')) && Number(value) <= 2147483647 ? String(Number(value)) : null;
const emojiId = value => /^[0-9a-f]{32}$/i.test(String(value ?? '')) ? String(value).toLowerCase() : null;

export const oneBotMediaType = segment => typeof segment?.type === 'string' && Object.hasOwn(TYPES, segment.type) ? TYPES[segment.type] : null;

/** An incoming QQ sticker is not an entry in either assistant's saved collection. */
export function qqStickerInfo(segment) {
  const data = segment?.data || {};
  let kind, id;
  if (segment?.type === 'face') { kind = 'system'; id = faceId(data.id); }
  else if (segment?.type === 'mface' || segment?.type === 'image' && emojiId(data.emoji_id)) { kind = 'market'; id = emojiId(data.emoji_id); }
  else if (segment?.type === 'image' && String(data.sub_type) === '1') kind = 'custom';
  else return null;
  const name = label(data.summary || data.name || data.text);
  return { kind, ...(id ? { id } : {}), ...(name ? { label: name } : {}) };
}

export function publicQqSticker(value) {
  if (!value || !['system', 'market', 'custom'].includes(value.kind)) return null;
  const id = value.kind === 'system' ? faceId(value.id) : value.kind === 'market' ? emojiId(value.id) : null;
  const name = label(value.label);
  return { kind: value.kind, ...(id ? { id } : {}), ...(name ? { label: name } : {}) };
}

// OneBot may return the same market sticker as mface or image+emoji_id.
// Canonicalize only the identity type; keep the private original descriptor.
export const mediaIdentityType = segment => segment?.type === 'mface' ? 'image' : segment?.type;

/** Keep only the small locator schema needed by the host's read-only service. */
export function safeMediaSegment(segment) {
  if (!oneBotMediaType(segment) || !segment.data || typeof segment.data !== 'object' || Array.isArray(segment.data)) throw new Error('资源占位来源无效。');
  const data = {};
  for (const key of ['url', 'file', 'file_id', 'name']) if (typeof segment.data[key] === 'string') data[key] = segment.data[key].slice(0, key === 'url' ? 8192 : 4096);
  if (segment.type === 'video' && typeof segment.data.thumb === 'string') data.thumb = segment.data.thumb.slice(0, 8192);
  for (const key of ['size', 'busid', 'sub_type']) if (segment.data[key] != null && segment.data[key] !== '' && Number.isSafeInteger(Number(segment.data[key])) && Number(segment.data[key]) >= 0) data[key] = Number(segment.data[key]);
  if (segment.type === 'face' && faceId(segment.data.id) !== null) data.id = faceId(segment.data.id);
  if (emojiId(segment.data.emoji_id)) data.emoji_id = emojiId(segment.data.emoji_id);
  const info = qqStickerInfo(segment);
  if (info?.label) data.summary = info.label;
  return { type: segment.type, data };
}

/** Market CDN format used by OneBot's native mface codec; no guessed face map. */
export function marketStickerUrl(segment) {
  if (qqStickerInfo(segment)?.kind !== 'market') return null;
  const id = emojiId(segment.data?.emoji_id) || emojiId(String(segment.data?.file || '').match(/^(?:[0-9a-f]{2}-)?([0-9a-f]{32})\.(?:gif|png|webp)$/i)?.[1]);
  return id ? `https://gxh.vip.qq.com/club/item/parcel/item/${id.slice(0, 2)}/${id}/raw300.gif` : null;
}
