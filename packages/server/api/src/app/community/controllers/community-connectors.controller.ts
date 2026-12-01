import axios from 'axios';
import crypto from 'crypto';
import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { securityAccess } from '../../core/security/authorization/fastify-security';
import { authenticateOrThrow } from '../../core/security/v2/authn/authenticate';
import { communityService } from '../community.service';

function getGitHubOAuthConfig() {
  const clientId = (process.env.GITHUB_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GITHUB_CLIENT_SECRET || '').trim();
  const frontendUrl = (process.env.AP_FRONTEND_URL || 'https://app.anticeil.com').replace(/\/+$/, '');
  const callbackUrl =
    (process.env.GITHUB_CALLBACK_URL || '').trim() ||
    `${frontendUrl}/api/v1/connectors/github/callback`;
  return {
    clientId,
    clientSecret,
    callbackUrl,
    isConfigured: Boolean(clientId && clientSecret),
  };
}

async function resolveUserId(req: any): Promise<string> {
  const queryUserId = req.query?.userId;
  if (queryUserId) return String(queryUserId);
  const authHeader = req.headers?.['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    try {
      const principal = await authenticateOrThrow(req.log, authHeader);
      if (principal?.id) return String(principal.id);
    } catch {}
  }
  return String(req.body?.userId || 'me');
}

export const communityConnectorsController: FastifyPluginAsyncZod = async (app) => {
  app.get('/connectors/github/status', {
    config: { security: securityAccess.public() },
  }, async (req) => {
    const config = getGitHubOAuthConfig();
    const userId = await resolveUserId(req);
    const conn = await communityService.get<any>(`github_connector_${userId}`, null);
    return {
      configured: config.isConfigured,
      connected: Boolean(conn?.accessToken),
      login: conn?.login || null,
      name: conn?.name || null,
      avatarUrl: conn?.avatarUrl || null,
    };
  });

  app.get('/connectors/github/authorize', {
    config: { security: securityAccess.public() },
  }, async (req, reply) => {
    const config = getGitHubOAuthConfig();
    if (!config.isConfigured) {
      return reply.status(400).send({ error: 'GITHUB_OAUTH_NOT_CONFIGURED', message: 'GITHUB_CLIENT_ID / SECRET belum dikonfigurasi.' });
    }

    const userId = await resolveUserId(req);
    const state = crypto.randomBytes(16).toString('hex');
    await communityService.set(`github_oauth_state_${state}`, {
      userId,
      createdAt: Date.now(),
    });

    const params = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.callbackUrl,
      scope: 'repo read:user user:email',
      state,
    });

    return reply.redirect(`https://github.com/login/oauth/authorize?${params.toString()}`);
  });

  app.get('/connectors/github/callback', {
    config: { security: securityAccess.public() },
  }, async (req, reply) => {
    const { code, state, error } = (req.query as any) || {};
    if (error) {
      return reply.type('text/html').send(`<html><body><script>window.opener?.postMessage({type:'ANTICEIL_GITHUB_ERROR',error:${JSON.stringify(String(error))}},'*');window.close();</script><p>OAuth dibatalkan: ${String(error)}</p></body></html>`);
    }

    const stateData = state ? await communityService.get<{ userId?: string }>(`github_oauth_state_${state}`, {}) : {};
    const userId = stateData?.userId || 'me';
    if (state) {
      await communityService.delete(`github_oauth_state_${state}`);
    }

    const config = getGitHubOAuthConfig();
    if (!code || !config.isConfigured) {
      return reply.status(400).type('text/html').send('<html><body><p>Kode OAuth atau konfigurasi GitHub tidak valid.</p></body></html>');
    }

    try {
      const tokenRes = await axios.post(
        'https://github.com/login/oauth/access_token',
        {
          client_id: config.clientId,
          client_secret: config.clientSecret,
          code,
          redirect_uri: config.callbackUrl,
        },
        { headers: { Accept: 'application/json' }, timeout: 15000 },
      );

      const accessToken = tokenRes.data?.access_token;
      if (!accessToken) {
        throw new Error(tokenRes.data?.error_description || 'Gagal memperoleh access token GitHub');
      }

      const userRes = await axios.get('https://api.github.com/user', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/vnd.github+json',
        },
        timeout: 10000,
      });

      const ghUser = userRes.data || {};
      await communityService.set(`github_connector_${userId}`, {
        accessToken,
        login: ghUser.login,
        name: ghUser.name || ghUser.login,
        avatarUrl: ghUser.avatar_url,
        connectedAt: new Date().toISOString(),
      });

      return reply.type('text/html').send(
        `<html><body style="font-family:sans-serif;background:#09090b;color:#fff;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center"><h3>GitHub Terhubung (@${String(ghUser.login || '')})</h3><p>Jendela ini akan tertutup otomatis...</p></div><script>try{window.opener&&window.opener.postMessage({type:'ANTICEIL_GITHUB_CONNECTED',login:${JSON.stringify(ghUser.login || '')}},'*');}catch(e){}setTimeout(()=>window.close(),400);</script></body></html>`,
      );
    } catch (err: any) {
      req.log.error({ err }, '[GitHub OAuth] Callback failed');
      return reply.status(500).type('text/html').send(
        `<html><body><p>Gagal menghubungkan GitHub: ${String(err?.message || 'Error')}</p></body></html>`,
      );
    }
  });

  app.delete('/connectors/github', {
    config: { security: securityAccess.public() },
  }, async (req) => {
    const userId = await resolveUserId(req);
    await communityService.delete(`github_connector_${userId}`);
    return { success: true };
  });

  // ── GitHub MCP / Tool Bridge for Atlas Agent ──
  app.post('/connectors/github/mcp', {
    config: { security: securityAccess.public() },
  }, async (req, reply) => {
    const userId = await resolveUserId(req);
    const conn = await communityService.get<any>(`github_connector_${userId}`, null);
    if (!conn?.accessToken) {
      return reply.status(401).send({
        error: 'GITHUB_NOT_CONNECTED',
        message: 'Akun GitHub belum terhubung. Silakan hubungkan lewat konektor GitHub terlebih dahulu.',
      });
    }

    const { action = 'list_repos', owner, repo, path = '', query, title, body } = (req.body as any) || {};
    const headers = {
      Authorization: `Bearer ${conn.accessToken}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };

    try {
      if (action === 'list_repos') {
        const res = await axios.get('https://api.github.com/user/repos?sort=updated&per_page=15', { headers, timeout: 15000 });
        return {
          success: true,
          action,
          data: (res.data || []).map((r: any) => ({
            fullName: r.full_name,
            private: r.private,
            description: r.description,
            url: r.html_url,
            defaultBranch: r.default_branch,
          })),
        };
      }

      if (action === 'search_code') {
        const q = owner && repo ? `${query || ''} repo:${owner}/${repo}` : String(query || '');
        const res = await axios.get(`https://api.github.com/search/code?q=${encodeURIComponent(q)}&per_page=10`, { headers, timeout: 15000 });
        return {
          success: true,
          action,
          data: (res.data?.items || []).map((i: any) => ({
            name: i.name,
            path: i.path,
            repo: i.repository?.full_name,
            url: i.html_url,
          })),
        };
      }

      if (!owner || !repo) {
        return reply.status(400).send({ error: 'MISSING_REPO', message: 'Parameter owner dan repo wajib diisi.' });
      }

      if (action === 'get_file_contents') {
        const res = await axios.get(`https://api.github.com/repos/${owner}/${repo}/contents/${path}`, { headers, timeout: 15000 });
        const d = res.data;
        const decoded = d?.content && d?.encoding === 'base64' ? Buffer.from(d.content, 'base64').toString('utf8') : undefined;
        return { success: true, action, data: { name: d?.name, path: d?.path, content: decoded ?? d } };
      }

      if (action === 'list_issues') {
        const res = await axios.get(`https://api.github.com/repos/${owner}/${repo}/issues?state=open&per_page=15`, { headers, timeout: 15000 });
        return {
          success: true,
          action,
          data: (res.data || []).map((i: any) => ({ number: i.number, title: i.title, state: i.state, url: i.html_url })),
        };
      }

      if (action === 'create_issue') {
        const res = await axios.post(`https://api.github.com/repos/${owner}/${repo}/issues`, { title: title || 'New Issue', body: body || '' }, { headers, timeout: 15000 });
        return { success: true, action, data: { number: res.data?.number, title: res.data?.title, url: res.data?.html_url } };
      }

      if (action === 'list_pull_requests') {
        const res = await axios.get(`https://api.github.com/repos/${owner}/${repo}/pulls?state=open&per_page=15`, { headers, timeout: 15000 });
        return {
          success: true,
          action,
          data: (res.data || []).map((p: any) => ({ number: p.number, title: p.title, state: p.state, url: p.html_url })),
        };
      }

      return reply.status(400).send({ error: 'UNKNOWN_ACTION', message: `Action MCP GitHub tidak dikenal: ${action}` });
    } catch (err: any) {
      return reply.status(err?.response?.status || 500).send({
        error: 'GITHUB_MCP_ERROR',
        message: err?.response?.data?.message || err?.message || 'Gagal menjalankan tool GitHub',
      });
    }
  });
};
