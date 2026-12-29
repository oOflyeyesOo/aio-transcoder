'use strict';

const dns = require('node:dns').promises;
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { URL } = require('node:url');

const IMAGE_PROXY_MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_PROXY_TIMEOUT_MS = 10000;
const JSON_REWRITE_MAX_BYTES = 4 * 1024 * 1024;

function redactSensitiveText(text) {
  return String(text || '')
    .replace(/-headers\s+[\s\S]*?(?=\s+https?:\/\/|$)/gi, '-headers [REDACTED]')
    .replace(/(\bToken=)"[^"]*"/gi, '$1"[REDACTED]"')
    .replace(/(\bToken=)[^,\s]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:api_key|apikey|token)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/(authorization|x-emby-authorization|x-emby-token|x-mediabrowser-token|cookie):\s*[^\r\n]+/gi, '$1: [REDACTED]')
    .replace(/(Bearer\s+)\S+/gi, '$1[REDACTED]');
}

function formatAuthHeadersForFfmpeg(authHeaders = {}) {
  return Object.entries(authHeaders)
    .filter(([k, v]) => /^(authorization|x-emby-authorization|x-emby-token|x-mediabrowser-token|cookie)$/i.test(k) && typeof v === 'string')
    .map(([k, v]) => `${k}: ${v}`)
    .join('\r\n');
}

function isPrivateOrLocalIp(rawIp) {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return true;
  if (ip === '::1' || ip === '::' || ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd')) return true;
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const parts = v4.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return !net.isIPv6(ip);
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

async function isAllowedImageRedirectTarget(targetUrl, aiometadataUrl = null) {
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch (_) {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (aiometadataUrl && parsed.origin === aiometadataUrl.origin) return true;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (net.isIP(host)) return !isPrivateOrLocalIp(host);
  try {
    const records = await dns.lookup(host, { all: true, verbatim: true });
    return records.length > 0 && records.every((r) => !isPrivateOrLocalIp(r.address));
  } catch (_) {
    return false;
  }
}

function buildPosterOrigin(req) {
  const hostHeader = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').split(',')[0].trim();
  if (!hostHeader || !/^[A-Za-z0-9.:[\]-]+$/.test(hostHeader)) return '';
  const protoRaw = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const proto = protoRaw === 'https' || protoRaw === 'http' ? protoRaw : (req?.socket?.encrypted ? 'https' : 'http');
  return `${proto}://${hostHeader}`;
}

function rewritePosterUrlsInJson(rawText, req, aiometadataUrl = null) {
  if (!aiometadataUrl || !rawText) return rawText;
  const metaPort = aiometadataUrl.port || (aiometadataUrl.protocol === 'https:' ? '443' : '80');
  const origin = buildPosterOrigin(req);
  const plainReplacement = origin ? `${origin}/poster/` : '/poster/';
  const escapedReplacement = plainReplacement.replace(/\//g, '\\/');
  const posterRe = new RegExp(
    `https?:(?:\\\\/\\\\/|\\/\\/)(?:localhost|127\\.0\\.0\\.1|aiometadata|10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}|192\\.168\\.\\d{1,3}\\.\\d{1,3}|172\\.(?:1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3}):${metaPort}(?:\\\\/|\\/)poster(?:\\\\/|\\/)`,
    'gi'
  );
  return rawText.replace(posterRe, (match) => (match.includes('\\/') ? escapedReplacement : plainReplacement));
}

function shouldRewriteJsonPath(reqUrl) {
  const u = String(reqUrl || '');
  if (!/^\/(?:jellyfin|stremio)\//i.test(u)) return false;
  if (/\/stream(\?|$)/i.test(u)) return false;
  if (/\/configure(\?|$|\/)/i.test(u)) return false;
  return true;
}

function createProxyHandlers({
  upstreamUrl,
  upstreamAgent,
  aiometadataUrl = null,
  aiometadataAgent = null,
  imageProxyEnabled = true,
}) {
  const upstreamTransport = upstreamUrl.protocol === 'https:' ? https : http;
  const aiometadataTransport = aiometadataUrl?.protocol === 'https:' ? https : http;

  function proxyToAiometadata(req, res, targetPath) {
    if (!aiometadataUrl || !aiometadataAgent) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'AIOMetadata proxy is not configured' }));
    }
    const port = aiometadataUrl.port || (aiometadataUrl.protocol === 'https:' ? 443 : 80);
    const options = {
      hostname: aiometadataUrl.hostname,
      port,
      path: targetPath,
      method: req.method,
      agent: aiometadataAgent,
      headers: {
        ...req.headers,
        host: `${aiometadataUrl.hostname}:${port}`,
      },
    };
    const upstreamReq = aiometadataTransport.request(options, (upstreamRes) => {
      const headers = { ...upstreamRes.headers };
      const ct = String(headers['content-type'] || '').toLowerCase();
      if (ct.startsWith('image/') || targetPath.startsWith('/poster/')) {
        headers['access-control-allow-origin'] = '*';
      }
      res.writeHead(upstreamRes.statusCode || 502, headers);
      upstreamRes.pipe(res);
    });
    upstreamReq.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Upstream aiometadata unreachable', detail: redactSensitiveText(err.message) }));
    });
    const abortUpstream = () => {
      if (!res.writableEnded) upstreamReq.destroy();
    };
    req.on('aborted', abortUpstream);
    res.on('close', abortUpstream);
    req.pipe(upstreamReq);
  }

  async function fetchExternalImageSafe(initialUrl, maxRedirects = 3) {
    let current = initialUrl;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const allowed = await isAllowedImageRedirectTarget(current, aiometadataUrl);
      if (!allowed) return null;
      const parsed = new URL(current);
      const transport = parsed.protocol === 'https:' ? https : http;
      const outcome = await new Promise((resolve) => {
        const req = transport.request(
          {
            hostname: parsed.hostname,
            port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
            path: `${parsed.pathname}${parsed.search}`,
            method: 'GET',
            timeout: IMAGE_PROXY_TIMEOUT_MS,
            headers: { 'User-Agent': 'aio-transcoder/image-proxy', Accept: 'image/*,*/*;q=0.8' },
          },
          (res) => {
            const code = res.statusCode || 0;
            if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
              res.resume();
              return resolve({ redirect: new URL(res.headers.location, current).toString() });
            }
            const ct = String(res.headers['content-type'] || '').toLowerCase();
            if (code !== 200 || !ct.startsWith('image/')) {
              res.resume();
              return resolve({ fail: true });
            }
            const len = Number(res.headers['content-length'] || 0);
            if (len > IMAGE_PROXY_MAX_BYTES) {
              res.resume();
              return resolve({ fail: true });
            }
            const chunks = [];
            let total = 0;
            res.on('data', (c) => {
              total += c.length;
              if (total > IMAGE_PROXY_MAX_BYTES) {
                req.destroy();
                return resolve({ fail: true });
              }
              chunks.push(c);
            });
            res.on('end', () => resolve({
              status: 200,
              headers: {
                'content-type': res.headers['content-type'],
                'cache-control': res.headers['cache-control'] || 'public, max-age=86400',
                'access-control-allow-origin': '*',
              },
              body: Buffer.concat(chunks),
            }));
          }
        );
        req.on('timeout', () => { req.destroy(); resolve({ fail: true }); });
        req.on('error', () => resolve({ fail: true }));
        req.end();
      });
      if (outcome.redirect) {
        current = outcome.redirect;
        continue;
      }
      return outcome.status === 200 ? outcome : null;
    }
    return null;
  }

  function proxyRequest(req, res) {
    const isGetImage = imageProxyEnabled && req.method === 'GET' && /\/Items\/[^/]+\/Images\//i.test(req.url || '');
    const isRewriteJson = Boolean(aiometadataUrl) && req.method === 'GET' && shouldRewriteJsonPath(req.url);
    const reqHeaders = {
      ...req.headers,
      host: req.headers.host || `${upstreamUrl.hostname}:${upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? 443 : 80)}`,
    };
    if (isRewriteJson) reqHeaders['accept-encoding'] = 'identity';

    const options = {
      hostname: upstreamUrl.hostname,
      port: upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? 443 : 80),
      path: req.url,
      method: req.method,
      agent: upstreamAgent,
      headers: reqHeaders,
    };
    const upstreamReq = upstreamTransport.request(options, (upstreamRes) => {
      const code = upstreamRes.statusCode || 502;
      if (isGetImage && [301, 302, 303, 307, 308].includes(code) && upstreamRes.headers.location) {
        const targetLoc = new URL(upstreamRes.headers.location, upstreamUrl).toString();
        upstreamRes.resume();
        fetchExternalImageSafe(targetLoc).then((img) => {
          if (res.writableEnded) return;
          if (img) {
            res.writeHead(200, { ...img.headers, 'content-length': img.body.length });
            res.end(img.body);
            return;
          }
          res.writeHead(code, upstreamRes.headers);
          res.end();
        });
        return;
      }

      const ct = String(upstreamRes.headers['content-type'] || '').toLowerCase();
      const ce = String(upstreamRes.headers['content-encoding'] || '').toLowerCase();
      if (isRewriteJson && code === 200 && ct.includes('application/json') && (!ce || ce === 'identity')) {
        const chunks = [];
        let total = 0;
        let overflow = false;
        const onData = (c) => {
          total += c.length;
          if (total > JSON_REWRITE_MAX_BYTES) {
            overflow = true;
            upstreamRes.removeListener('data', onData);
            const headers = { ...upstreamRes.headers };
            res.writeHead(code, headers);
            for (const prev of chunks) res.write(prev);
            chunks.length = 0;
            res.write(c);
            upstreamRes.pipe(res);
            return;
          }
          chunks.push(c);
        };
        upstreamRes.on('data', onData);
        upstreamRes.on('end', () => {
          if (overflow || res.writableEnded) return;
          const origText = Buffer.concat(chunks).toString('utf8');
          const nextText = rewritePosterUrlsInJson(origText, req, aiometadataUrl);
          const out = Buffer.from(nextText, 'utf8');
          const headers = { ...upstreamRes.headers };
          delete headers['content-length'];
          delete headers['transfer-encoding'];
          headers['content-length'] = out.length;
          res.writeHead(code, headers);
          res.end(out);
        });
        return;
      }

      res.writeHead(code, upstreamRes.headers);
      upstreamRes.pipe(res);
    });
    upstreamReq.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Upstream aiostreams unreachable', detail: redactSensitiveText(err.message) }));
    });
    const abortUpstream = () => {
      if (!res.writableEnded) upstreamReq.destroy();
    };
    req.on('aborted', abortUpstream);
    res.on('close', abortUpstream);
    req.pipe(upstreamReq);
  }

  return {
    fetchExternalImageSafe,
    proxyRequest,
    proxyToAiometadata,
  };
}

module.exports = {
  buildPosterOrigin,
  createProxyHandlers,
  formatAuthHeadersForFfmpeg,
  isAllowedImageRedirectTarget,
  isPrivateOrLocalIp,
  redactSensitiveText,
  rewritePosterUrlsInJson,
  shouldRewriteJsonPath,
};
