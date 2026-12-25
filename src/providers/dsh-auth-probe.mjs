/** A DSH extension that exposes only native account presence, never its grant. */
export const name = 'aichatroom-account-presence';
export const inject = ['deepseekAccount'];

export function apply(ctx) {
  ctx.effect(async () => {
    let status = 'unavailable';
    try {
      const state = await ctx.deepseekAccount.getState();
      status = state.status === 'credential-stored' ? 'credential-stored' : 'signed-out';
    } catch {
      // Native credential errors must not reveal the credential document.
    }
    process.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0', method: 'aichatroom.auth', params: { status },
    })}\n`);
  }, 'aichatroom: native account presence');
}
