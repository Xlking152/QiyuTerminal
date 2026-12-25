export const DEFAULT_SIDEBAR_WIDTH=208;
export const MIN_SIDEBAR_WIDTH=180;
export const MAX_SIDEBAR_WIDTH=320;
export function sidebarWidth(value){return Number.isFinite(value)?Math.max(MIN_SIDEBAR_WIDTH,Math.min(MAX_SIDEBAR_WIDTH,Math.round(value))):DEFAULT_SIDEBAR_WIDTH;}
export function validateSidebarWidth(value){if(!Number.isInteger(value)||value<MIN_SIDEBAR_WIDTH||value>MAX_SIDEBAR_WIDTH)throw new Error('导航栏宽度应为180至320像素的整数。');return value;}
