/** Session-scoped model surface for ordinary QQ conversation. */
export const name = 'aichatroom-casual-surface';
export const inject = ['systemPrompt'];

export const CASUAL_SYSTEM_PROMPT = '你正在通过栖羽终端与对方自由聊天，按你的日常习惯和已加载的资料自然交流即可，不需要套话。';

export function apply(ctx, config = {}) {
  // The native waterfall result is the model's system text/tool schema surface.
  // Prepending makes this wrapper transform the final result after other layers.
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const assembly = await next();
    const sessionId = context?.agent?.session?.id;
    if (typeof sessionId !== 'string' || !sessionId.startsWith('qq-casual-')) return assembly;
    return {
      ...assembly,
      sections: [{ name: 'aichatroom:casual', order: 0, text: config.loungeSystem || CASUAL_SYSTEM_PROMPT, interpolate: false }],
      contexts: [],
      tools: [],
    };
  }, { prepend: true });
  // Report the installed native schema restriction, without starting inference.
  // The client requires this exact protocol before allowing an external turn.
  ctx.effect?.(() => {
    (config.write ?? (line => process.stdout.write(line)))(`${JSON.stringify({ jsonrpc: '2.0', method: 'aichatroom.capabilities', params: { casualToolsDisabled: 1 } })}\n`);
  }, 'aichatroom: native empty casual tool surface');
}
