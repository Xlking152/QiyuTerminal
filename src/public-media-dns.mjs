import https from 'node:https';
import { isIP } from 'node:net';

// Only consulted for allowlisted media hosts when the system resolver returns
// the benchmark range used by local proxy Fake-IP. Never connect to that range.
export const isProxyFakeAddress = address => /^198\.(18|19)\./.test(address);

export async function resolveRealMediaAddresses(hostname, { deadline, isPublic }) {
  for (const resolver of ['223.5.5.5', '223.6.6.6']) {
    const remaining = Math.min(4000, deadline - Date.now());
    if (remaining <= 0) break;
    try {
      const report = await new Promise((resolve, reject) => {
        const url = new URL('https://dns.alidns.com/resolve');
        url.searchParams.set('name', hostname); url.searchParams.set('type', 'A');
        const request = https.get(url, {
          // Pin the documented resolver IP; a Fake-IP DNS answer cannot redirect it.
          agent: false, servername: 'dns.alidns.com', headers: { Accept: 'application/dns-json' },
          lookup: (_host, options, callback) => options?.all
            ? callback(null, [{ address: resolver, family: 4 }]) : callback(null, resolver, 4),
        }, response => {
          if (response.statusCode !== 200) { response.resume(); reject(new Error('DNS response unavailable')); return; }
          let size = 0; const chunks = [];
          response.on('data', chunk => { size += chunk.length; if (size > 16384) response.destroy(new Error('DNS response too large')); else chunks.push(chunk); });
          response.on('error', reject);
          response.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('DNS response invalid')); } });
        });
        const timer = setTimeout(() => request.destroy(new Error('DNS query timeout')), remaining); timer.unref?.();
        request.on('close', () => clearTimeout(timer)); request.on('error', reject);
      });
      // AliDNS returns one Question object; other DoH implementations use an array.
      const questions=Array.isArray(report.Question)?report.Question:report.Question&&typeof report.Question==='object'?[report.Question]:[];
      if (report.Status !== 0 || report.TC === true ||
          !questions.some(q => q&&String(q.name).replace(/\.$/, '').toLowerCase() === hostname.toLowerCase() && Number(q.type) === 1)) continue;
      const values = (Array.isArray(report.Answer) ? report.Answer : []).filter(row => Number(row.type) === 1).map(row => row.data);
      if (values.length && values.length <= 32 && values.every(address => isIP(address) === 4 && isPublic(address)))
        return [...new Set(values)].map(address => ({ address, family: 4 }));
    } catch { /* Try the other fixed public resolver, within the original budget. */ }
  }
  throw new Error('代理DNS返回虚拟地址，安全获取真实公网地址失败；请检查代理DNS或媒体网络。');
}
