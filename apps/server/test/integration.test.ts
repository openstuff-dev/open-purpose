import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createPool, migrate, withScope, type Pool } from '../src/db.js';
import { bootstrap } from '../src/service/admin.js';
import { createSession, issueAuthCode } from '../src/service/signin.js';
import {
  type ExternalIdentity,
  registerProvider,
  SignInError,
} from '../src/auth/providers/index.js';
import { beginRequest, hashToken } from '../src/auth.js';
import { buildGraph, relatedTo, type Related } from '../src/service/graph.js';
import { sectionActivitySql } from '../src/service/activity.js';
import { createServer } from 'node:http';
import { BILLING_SWAGGER_YAML, ORDER_API } from '../src/demo-specs.js';
import { makeConnectionString, type ServerIntegration, vaultFor } from '@openstuff-dev/server';
import {
  type StandIn,
  standInOpenAnnounce,
  standInOpenVersion,
} from '@openstuff-dev/server/testing';
import { verifyUser } from '@openstuff-dev/announce/server';

const DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  'postgres://openpurpose:openpurpose@localhost:5432/openpurpose_test';
const ADMIN = 'chr_test_admin_token_0123456789';

let pool: Pool;
let app: FastifyInstance;
let base: string;

interface Who {
  token: string;
  group?: string;
  org?: string;
  agent?: boolean;
}
const root: Who = { token: ADMIN };

async function api<T = any>(
  method: string,
  path: string,
  body?: unknown,
  who: Who = root,
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${who.token}`,
      ...(who.group ? { 'x-openpurpose-group': who.group } : {}),
      ...(who.org ? { 'x-openpurpose-org': who.org } : {}),
      ...(who.agent ? { 'x-openpurpose-agent-view': '1' } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : undefined };
}

/** The queries a request sends to the database, one per round trip, including the commit. */
async function queriesSent(run: () => Promise<void>): Promise<string[]> {
  // Every trip to the database costs 25-40 ms in production, so count them.
  const sent: string[] = [];
  const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const query = proto.query;
  proto.query = function (this: pg.Client, ...args: unknown[]) {
    const q = args[0];
    sent.push(typeof q === 'string' ? q : String((q as { text?: string }).text));
    return query.apply(this, args);
  };
  try {
    await run();
    await new Promise((r) => setTimeout(r, 50)); // reads commit after the response
  } finally {
    proto.query = query;
  }
  return sent;
}

async function mcp(token: string) {
  const client = new Client({ name: 'test-agent', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    return {
      text: (r.content as { text: string }[]).map((c) => c.text).join('\n'),
      isError: !!r.isError,
    };
  };
  return { client, call };
}

/** Delete a section for good: only archived sections can be deleted. */
async function removeSection(id: string) {
  await api('POST', `/sections/${id}/archive`, {});
  expect((await api('DELETE', `/sections/${id}`)).status).toBe(204);
}

const FRONTEND_PKG = JSON.stringify({ dependencies: { '@angular/core': '^20.0.0' } });
const API_CSPROJ = '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>';
const HTTPS_REMOTE = 'https://acme@dev.azure.com/acme/Platform/_git/customer-portal';
const SSH_REMOTE = 'git@ssh.dev.azure.com:v3/acme/Platform/customer-portal';

async function resetSchema() {
  const owner = new pg.Client({ connectionString: DATABASE_URL });
  await owner.connect();
  // Dropping the schema erases everything, so only ever do it to a test database.
  const { rows } = await owner.query<{ name: string }>('SELECT current_database() AS name');
  const name = rows.at(0)?.name ?? '';
  if (!name.endsWith('_test')) {
    await owner.end();
    throw new Error(`Refusing to wipe "${name}": TEST_DATABASE_URL must name a *_test database`);
  }
  await owner.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await owner.end();
}

beforeAll(async () => {
  await resetSchema();
  // The spec-URL tests serve from 127.0.0.1, which is refused unless allowed.
  const config = {
    ...loadConfig({ OPENPURPOSE_API_FETCH_ALLOW: '127.0.0.1' }),
    databaseUrl: DATABASE_URL,
    webDir: '/nonexistent',
    // The connection tests seal secrets with this key, so the server can open them.
    secretKey: 'test-key-for-openpurpose-server-connections',
  };
  await migrate(DATABASE_URL, config.migrationsDir);
  pool = createPool(DATABASE_URL);
  await bootstrap(pool, { groupName: 'Acme Group', orgName: 'Acme Logistics', token: ADMIN });
  process.env.LOG_LEVEL = 'warn';
  app = await buildApp(pool, config);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

afterAll(async () => {
  // Unset when beforeAll failed early.
  await (app as FastifyInstance | undefined)?.close();
  await (pool as Pool | undefined)?.end();
});

// Keep this block before 'upgrade from v1': that block drops the schema, so the shared admin
// token above no longer exists after it and every request would answer 401.
describe('UC-5 server connections', () => {
  it('UC-6/S5 never returns a saved signing secret, on the page or in an export', async () => {
    const secret = 'sig_test_signing_secret_7d31a9c4';
    const sealed = vaultFor('test-key-for-openpurpose-server-connections').seal(secret);
    await pool.query(
      `INSERT INTO server_integrations (kind, url, public_key, signing_secret_encrypted)
       VALUES ('openannounce', 'https://announce.example.com', 'pk_test_public', $1)
       ON CONFLICT (kind) DO UPDATE SET signing_secret_encrypted = EXCLUDED.signing_secret_encrypted`,
      [sealed],
    );
    const list = await api('GET', '/admin/integrations');
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.data)).not.toContain(secret);
    expect(JSON.stringify(list.data)).toContain('pk_test_public');

    const exported = await api('GET', '/export');
    expect(exported.status).toBe(200);
    expect(JSON.stringify(exported.data)).not.toContain(secret);
    expect(JSON.stringify(exported.data)).not.toContain('signing_secret');
  });

  it('UC-5/S6 never returns a saved deploy token, on the page or in an export', async () => {
    const token = 'ov_purpose_saved_deploy_token_3e9b';
    const sealed = vaultFor('test-key-for-openpurpose-server-connections').seal(token);
    await pool.query(
      `INSERT INTO server_integrations (kind, url, public_key, deploy_token_encrypted)
       VALUES ('openversion', 'https://versions.example.com', 'pk_versions_public', $1)
       ON CONFLICT (kind) DO UPDATE SET deploy_token_encrypted = EXCLUDED.deploy_token_encrypted`,
      [sealed],
    );
    try {
      const list = await api('GET', '/admin/integrations');
      expect(list.status).toBe(200);
      expect(JSON.stringify(list.data)).toContain('"hasDeployToken":true');
      expect(JSON.stringify(list.data)).not.toContain(token);

      const exported = await api('GET', '/export');
      expect(exported.status).toBe(200);
      expect(JSON.stringify(exported.data)).not.toContain(token);
      expect(JSON.stringify(exported.data)).not.toContain('deploy_token');
    } finally {
      await pool.query("DELETE FROM server_integrations WHERE kind = 'openversion'");
    }
  });

  it('UC-5/S6 UC-6/S5 refuses a request with no sign-in', async () => {
    const res = await fetch(`${base}/api/admin/integrations`);
    expect(res.status).toBe(401);
  });

  it('UC-5/S6 UC-6/S5 refuses an organization admin, who is not a server admin', async () => {
    const me = await api('GET', '/me');
    const orgId = me.data.organizations[0].id as string;
    const made = await api('POST', '/members', {
      name: 'Org Admin',
      kind: 'human',
      organization_id: orgId,
      role: 'admin',
    });
    expect(made.status).toBe(201);
    const orgAdmin: Who = { token: made.data.token };
    try {
      expect((await api('GET', '/admin/integrations', undefined, orgAdmin)).status).toBe(403);
      expect(
        (
          await api(
            'PUT',
            '/admin/integrations/openannounce',
            { url: 'https://announce.example.com', publicKey: 'pk_x' },
            orgAdmin,
          )
        ).status,
      ).toBe(403);
    } finally {
      // Later tests count the members, so take this one back out.
      await pool.query(
        `DELETE FROM api_tokens WHERE actor_id IN (SELECT id FROM actors WHERE name = 'Org Admin');
         DELETE FROM memberships WHERE actor_id IN (SELECT id FROM actors WHERE name = 'Org Admin');
         DELETE FROM actors WHERE name = 'Org Admin';`,
      );
    }
  });
});

// Before 'upgrade from v1' too: it needs the admin token. A second server on the same database
// may reach the stand-ins on 127.0.0.1, as a self-hosted one with OPENPURPOSE_FETCH=private would.
describe('UC-5 and UC-6 connecting by pasting a connection string', () => {
  const PURPOSE = 'https://purpose.example.com';
  const KEY = 'pk_purpose_app_12345678';
  const DEPLOY = 'ov_purpose_deploy_12345678';
  const FEED_KEY = 'pk_purpose_feed_12345678';
  const SIGNING = 'sig_purpose_paste_secret_4c7e';
  let wired: FastifyInstance;
  let wiredBase: string;
  let ov: StandIn;
  let oa: StandIn;

  const send = (method: string, path: string, body?: unknown) =>
    fetch(`${wiredBase}/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${ADMIN}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  const put = async (kind: string, connectionString: string) => {
    const res = await send('PUT', `/admin/integrations/${kind}`, { connectionString });
    const text = await res.text();
    return { status: res.status, text, card: JSON.parse(text) as ServerIntegration };
  };

  beforeAll(async () => {
    ov = await standInOpenVersion({
      publicKey: KEY,
      deployToken: DEPLOY,
      allowedOrigins: [PURPOSE],
    });
    oa = await standInOpenAnnounce({ publicKey: FEED_KEY, allowedOrigins: [PURPOSE] });
    wired = await buildApp(pool, {
      ...loadConfig({ OPENPURPOSE_FETCH: 'private', OPENPURPOSE_PUBLIC_URL: PURPOSE }),
      databaseUrl: DATABASE_URL,
      webDir: '/nonexistent',
      secretKey: 'test-key-for-openpurpose-server-connections',
    });
    await wired.listen({ port: 0, host: '127.0.0.1' });
    const addr = wired.server.address();
    wiredBase = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  });

  afterAll(async () => {
    await pool.query('DELETE FROM server_integrations');
    await wired.close();
    await ov.close();
    await oa.close();
  });

  it('UC-5/S1 one paste of an OpenVersion string connects it, tested with this server’s origin', async () => {
    ov.requests.length = 0;
    const saved = await put(
      'openversion',
      makeConnectionString('openversion', { url: ov.url, publicKey: KEY, deployToken: DEPLOY }),
    );
    expect(saved.status).toBe(200);
    expect(saved.card).toMatchObject({
      status: 'connected',
      hasDeployToken: true,
      source: 'database',
    });
    expect(saved.text).not.toContain(DEPLOY);
    const versionCheck = ov.requests.find((r) => r.path.startsWith('/api/v1/version'));
    expect(versionCheck?.headers.origin).toBe(PURPOSE);
  });

  it('UC-5/S2 an unknown key, a blocked origin or a silent address says what to fix', async () => {
    const unknown = await put(
      'openversion',
      makeConnectionString('openversion', { url: ov.url, publicKey: 'pk_unknown_12345678' }),
    );
    expect(unknown.card.message).toContain('OpenVersion doesn’t recognise this public key');

    const strict = await standInOpenVersion({
      publicKey: KEY,
      allowedOrigins: ['https://else.example.com'],
    });
    const blocked = await put(
      'openversion',
      makeConnectionString('openversion', { url: strict.url, publicKey: KEY }),
    );
    await strict.close();
    expect(blocked.card.message).toContain(`Add ${PURPOSE} to allowed origins in OpenVersion`);
    expect(blocked.card.copy).toBe(PURPOSE);

    const down = await put(
      'openversion',
      makeConnectionString('openversion', { url: strict.url, publicKey: KEY }),
    );
    expect(down.card.message).toContain('That address didn’t answer');
  });

  it('UC-5/S2 UC-6/S2 a connection string from the other product is refused by name', async () => {
    const intoVersion = await put(
      'openversion',
      makeConnectionString('openannounce', { url: oa.url, publicKey: FEED_KEY }),
    );
    expect(intoVersion.status).toBe(400);
    expect(intoVersion.text).toContain(
      'That’s a connection string from OpenAnnounce. Paste one from OpenVersion.',
    );
    const intoAnnounce = await put(
      'openannounce',
      makeConnectionString('openversion', { url: ov.url, publicKey: KEY }),
    );
    expect(intoAnnounce.status).toBe(400);
    expect(intoAnnounce.text).toContain(
      'That’s a connection string from OpenVersion. Paste one from OpenAnnounce.',
    );
  });

  it('UC-6/S1 one paste of an OpenAnnounce string connects it, and the web app gets it without a restart', async () => {
    const saved = await put(
      'openannounce',
      makeConnectionString('openannounce', {
        url: oa.url,
        publicKey: FEED_KEY,
        signingSecret: SIGNING,
      }),
    );
    expect(saved.card).toMatchObject({ status: 'connected', hasSigningSecret: true });
    const client = await fetch(`${wiredBase}/api/client-config`);
    const text = await client.text();
    expect(JSON.parse(text)).toMatchObject({ openannounce: { url: oa.url, publicKey: FEED_KEY } });
    expect(text).not.toContain(SIGNING);
  });

  it('UC-6/S2 a key OpenAnnounce doesn’t know, or an origin it doesn’t allow, says what to fix', async () => {
    const unknown = await put(
      'openannounce',
      makeConnectionString('openannounce', { url: oa.url, publicKey: 'pk_unknown_12345678' }),
    );
    expect(unknown.card.message).toContain('OpenAnnounce doesn’t recognise this public key');

    const strict = await standInOpenAnnounce({
      publicKey: FEED_KEY,
      allowedOrigins: ['https://else.example.com'],
    });
    const blocked = await put(
      'openannounce',
      makeConnectionString('openannounce', { url: strict.url, publicKey: FEED_KEY }),
    );
    await strict.close();
    expect(blocked.card.message).toContain(`Add ${PURPOSE} to allowed origins in OpenAnnounce`);
    expect(blocked.card.copy).toBe(PURPOSE);
  });

  it('UC-6/S3 connected with no signing secret, the card says none is saved and nobody gets a token', async () => {
    await pool.query("DELETE FROM server_integrations WHERE kind = 'openannounce'");
    const saved = await put(
      'openannounce',
      makeConnectionString('openannounce', { url: oa.url, publicKey: FEED_KEY }),
    );
    expect(saved.card).toMatchObject({ status: 'connected', hasSigningSecret: false });
    const token = await fetch(`${wiredBase}/api/openannounce-token`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    });
    expect(token.status).toBe(204);
  });

  it('UC-5/S5 UC-6/S4 a connection the server’s variables set is read-only on the card', async () => {
    const fromEnv = await buildApp(pool, {
      ...loadConfig({
        OPENPURPOSE_OPENVERSION_URL: 'https://versions.example.com',
        OPENPURPOSE_OPENVERSION_PUBLIC_KEY: 'pk_env_version_1234',
        OPENPURPOSE_OPENANNOUNCE_URL: 'https://news.example.com',
        OPENPURPOSE_OPENANNOUNCE_PUBLIC_KEY: 'pk_env_news_1234',
        OPENPURPOSE_OPENANNOUNCE_SIGNING_SECRET: 'sig_env_news_secret',
      }),
      databaseUrl: DATABASE_URL,
      webDir: '/nonexistent',
      secretKey: 'test-key-for-openpurpose-server-connections',
    });
    try {
      const headers = { authorization: `Bearer ${ADMIN}` };
      const list = await fromEnv.inject({ method: 'GET', url: '/api/admin/integrations', headers });
      expect(list.body).not.toContain('sig_env_news_secret');
      for (const kind of ['openversion', 'openannounce']) {
        expect(list.json()).toContainEqual(
          expect.objectContaining({ kind, status: 'set-by-server' }),
        );
        const save = await fromEnv.inject({
          method: 'PUT',
          url: `/api/admin/integrations/${kind}`,
          headers,
          payload: { url: 'https://other.example.com', publicKey: 'pk_other_12345678' },
        });
        expect(save.statusCode).toBe(409);
      }
    } finally {
      await fromEnv.close();
    }
  });
});

// Before 'upgrade from v1' too: it needs the admin token.
describe('UC-6 and UC-7 OpenAnnounce token', () => {
  const tokenFor = (who: Who) =>
    fetch(`${base}/api/openannounce-token`, {
      headers: {
        authorization: `Bearer ${who.token}`,
        ...(who.org ? { 'x-openpurpose-org': who.org } : {}),
      },
    });

  it('UC-7/S1 UC-7/S2 UC-7/S5 UC-7/S7 signs an opaque id and the picked organization and role, never a name or email', async () => {
    const secret = 'sig_purpose_token_secret_51c2e8';
    await pool.query(
      `INSERT INTO server_integrations (kind, url, public_key, signing_secret_encrypted)
       VALUES ('openannounce', 'https://news.example.com', 'pk_news_token_12345678', $1)
       ON CONFLICT (kind) DO UPDATE SET signing_secret_encrypted = EXCLUDED.signing_secret_encrypted`,
      [vaultFor('test-key-for-openpurpose-server-connections').seal(secret)],
    );
    const me = await api('GET', '/me');
    const org = me.data.organizations[0] as { id: string; slug: string };
    const made = await api('POST', '/members', {
      name: 'Token Editor',
      kind: 'human',
      organization_id: org.id,
      role: 'editor',
    });
    expect(made.status).toBe(201);
    try {
      const res = await tokenFor({ token: made.data.token, org: org.id });
      expect(res.status).toBe(200);
      const token = await res.text();
      const verified = await verifyUser(secret, token);
      if (!verified.ok) throw new Error(verified.error);
      expect(verified.claims.groups).toEqual([
        `t-${org.slug}`,
        'role-editor',
        `t-${org.slug}-role-editor`,
      ]);
      expect(JSON.stringify(verified.claims)).not.toContain('Token Editor');

      expect((await fetch(`${base}/api/openannounce-token`)).status).toBe(401);
    } finally {
      await pool.query(
        `DELETE FROM server_integrations WHERE kind = 'openannounce';
         DELETE FROM api_tokens WHERE actor_id IN (SELECT id FROM actors WHERE name = 'Token Editor');
         DELETE FROM memberships WHERE actor_id IN (SELECT id FROM actors WHERE name = 'Token Editor');
         DELETE FROM actors WHERE name = 'Token Editor';`,
      );
    }
  });

  it('UC-6/S6 gives no OpenAnnounce token once the connection is removed', async () => {
    expect((await tokenFor(root)).status).toBe(204);
  });
});

// Before 'upgrade from v1' too, for the same reason as the block above.
describe('Idempotency-Key', () => {
  const send = (method: string, path: string, key: string, body?: unknown) =>
    fetch(`${base}/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${ADMIN}`,
        'idempotency-key': key,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });

  it('runs a retried change once and answers the retry with the first answer', async () => {
    const body = { name: 'Retried project', slug: 'retried-project' };
    const first = await send('POST', '/projects', 'retry-create-1', body);
    expect(first.status).toBe(201);
    const made = (await first.json()) as { id: string };
    try {
      const again = await send('POST', '/projects', 'retry-create-1', body);
      expect(again.status).toBe(201);
      expect(again.headers.get('idempotent-replayed')).toBe('true');
      expect(((await again.json()) as { id: string }).id).toBe(made.id);
      // A new key is a new request: the slug is taken now.
      expect((await send('POST', '/projects', 'retry-create-2', body)).status).toBe(409);
      // Without a key, nothing is replayed.
      expect((await api('POST', '/projects', body)).status).toBe(409);
    } finally {
      expect((await api('DELETE', `/projects/${made.id}`)).status).toBeLessThan(300);
    }
  });
});

describe('OpenPurpose with groups and organizations', () => {
  const t: Record<string, string> = {}; // tokens
  const o: Record<string, string> = {}; // organization ids
  let projectId: string;
  let frontendScopeId: string;

  it('rejects requests without a valid token', async () => {
    expect((await api('GET', '/me', undefined, { token: 'nope' })).status).toBe(401);
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(401);
  });

  it('bootstraps a group, an organization and a server admin', async () => {
    const me = await api('GET', '/me');
    expect(me.data.actor.is_superadmin).toBe(true);
    expect(me.data.group.name).toBe('Acme Group');
    expect(me.data.group.can_admin).toBe(true);
    expect(me.data.organizations.map((x: any) => x.name)).toEqual(['Acme Logistics']);
    o.logistics = me.data.organizations[0].id;
    // One organization: the group stays invisible and has no documents yet.
    expect((await api('GET', '/documents?organization_id=group')).data).toEqual([]);
    const { client, call } = await mcp(ADMIN);
    const ctx = (await call('get_context', {})).text;
    expect(ctx).not.toContain('- Workspace:');
    expect(ctx).toContain('general rules come first (organization)');
    await client.close();
    expect(
      (await api('GET', `/documents?organization_id=${o.logistics}`)).data.map((d: any) => d.kind),
    ).toEqual(['purpose', 'business_logic', 'guidelines']);
  });

  it('answers a request in one database round trip plus its own queries', async () => {
    await api('GET', '/me/counts'); // warm up: last_used_at is written once a minute at most
    const sent = await queriesSent(async () => {
      expect((await api('GET', '/me/counts')).status).toBe(200);
    });
    // Token, groups and access in one trip; the two counts; the commit. Reads are READ ONLY, so
    // committing after the response can't lose a write.
    expect(sent).toHaveLength(4);
    expect(sent[0]).toMatch(/^BEGIN READ ONLY;/);
    expect(sent.at(-1)).toBe('COMMIT');
  });

  it('creates a second organization, people and agents per organization', async () => {
    const pay = await api('POST', '/organizations', { name: 'Acme Payments', slug: 'payments' });
    expect(pay.status).toBe(201);
    o.payments = pay.data.id;
    expect(
      (await api('GET', '/documents?organization_id=group')).data.map((d: any) => d.kind),
    ).toEqual(['purpose', 'guidelines']);
    await api('PATCH', `/organizations/${o.logistics}`, { slug: 'logistics' });
    const mk = async (body: object) => (await api('POST', '/members', body)).data.token as string;
    t.jonas = await mk({ name: 'Agent Jonas', kind: 'agent', organization_id: o.logistics });
    t.lars = await mk({ name: 'Agent Lars', kind: 'agent', organization_id: o.payments });
    t.ida = await mk({ name: 'Ida', kind: 'human', organization_id: o.payments, role: 'admin' });
    t.anders = await mk({
      name: 'Anders',
      kind: 'human',
      organization_id: o.logistics,
      role: 'viewer',
    });
    t.groupEditor = await mk({
      name: 'Grete',
      kind: 'human',
      organization_id: null,
      role: 'editor',
    });
    expect((await api('POST', '/members', { name: 'x', kind: 'agent' })).status).toBe(400);
    // Organization admins manage their own organization only.
    expect(
      (
        await api(
          'POST',
          '/members',
          { name: 'Payments bot', kind: 'agent', organization_id: o.payments },
          { token: t.ida },
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await api(
          'POST',
          '/members',
          { name: 'Sneaky', kind: 'agent', organization_id: o.logistics },
          { token: t.ida },
        )
      ).status,
    ).toBe(403);
    expect((await api('POST', '/organizations', { name: 'Nope' }, { token: t.ida })).status).toBe(
      403,
    );
    const members = await api('GET', '/members', undefined, { token: t.ida });
    expect(members.data.map((m: any) => m.name).sort()).toEqual([
      'Agent Lars',
      'Ida',
      'Payments bot',
    ]);
  });

  it('creates a project with scopes at every level', async () => {
    const p = await api('POST', '/projects', {
      organization_id: o.logistics,
      name: 'Customer Portal',
      purpose:
        'Self-service portal. Uses [[billing-service]] for invoices, [[term:Order]] data and charges via [[payments/payment-gateway]].',
      remote_url: HTTPS_REMOTE,
    });
    expect(p.status).toBe(201);
    projectId = p.data.id;
    frontendScopeId = (
      await api('POST', '/scopes', {
        project_id: projectId,
        name: 'Frontend',
        path_globs: ['frontend/**'],
      })
    ).data.id;
    await api('POST', '/scopes', {
      project_id: projectId,
      name: 'Backend',
      path_globs: ['backend/**'],
    });
    const ng = await api('POST', '/scopes', {
      organization_id: o.logistics,
      name: 'Angular apps',
      slug: 'angular',
      stacks: ['angular'],
    });
    expect(ng.data.organization_id).toBe(o.logistics);
    const dotnet = await api('POST', '/scopes', {
      name: '.NET services',
      slug: 'dotnet',
      stacks: ['dotnet'],
    });
    expect(dotnet.data.organization_id).toBeNull();
    const dotnetDoc = await api('POST', '/documents', {
      scope_id: dotnet.data.id,
      kind: 'guidelines',
      title: '.NET conventions',
    });
    expect(dotnetDoc.data.organization_id).toBeNull();
    await api('POST', `/documents/${dotnetDoc.data.id}/sections`, {
      heading: 'Target .NET 10',
      body: 'Nullable on.',
      mode: 'locked',
    });
    // Payments has a project too, linking back.
    const gw = await api(
      'POST',
      '/projects',
      {
        name: 'Payment Gateway',
        slug: 'payment-gateway',
        purpose: 'Charges cards for [[logistics/customer-portal]]. Secret fraud rules live here.',
      },
      { token: t.ida },
    );
    expect(gw.status).toBe(201);
    expect(gw.data.organization_id).toBe(o.payments);
    expect(
      (
        await api(
          'POST',
          '/projects',
          { organization_id: o.logistics, name: 'Nope' },
          { token: t.ida },
        )
      ).status,
    ).toBe(403);
  });

  it('layers group, organization, project and scope context for an agent', async () => {
    const { client, call } = await mcp(t.jonas);
    const fe = await call('get_context', {
      remote_url: SSH_REMOTE,
      path: 'frontend/src/app/editor.ts',
      manifests: [{ path: 'frontend/package.json', content: FRONTEND_PKG }],
    });
    expect(fe.isError).toBe(false);
    expect(fe.text).toContain('- Workspace: **Acme Group**');
    expect(fe.text).toContain('- Organization: **Acme Logistics**');
    expect(fe.text).toContain('(`logistics/customer-portal`, found via git remote)');
    expect(fe.text).toContain('Acme Logistics › Angular apps (stack "angular")');
    expect(fe.text).toContain('Customer Portal › Frontend (path "frontend/**")');
    const order = ['## Acme Group', '## Acme Logistics', '## Customer Portal'].map((h) =>
      fe.text.indexOf(h),
    );
    expect(order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1]))).toBe(true);
    expect(fe.text).toContain(
      'It will be filed under **Acme Logistics › Customer Portal › Frontend**',
    );

    const be = await call('get_context', {
      remote_url: SSH_REMOTE,
      path: 'backend/Api/Orders.cs',
      manifests: [{ path: 'backend/Api/Api.csproj', content: API_CSPROJ }],
    });
    expect(be.text).toContain('Acme Group › .NET services (stack "dotnet")');
    expect(be.text).toContain('Target .NET 10');
    await client.close();
  });

  it('detects stacks from dependency names, and tells the agent to send them back', async () => {
    const { client, call } = await mcp(t.jonas);
    const fe = await call('get_context', {
      remote_url: SSH_REMOTE,
      path: 'frontend/src/app/editor.ts',
      manifests: [{ path: 'frontend/package.json', dependencies: ['@angular/core'] }],
    });
    expect(fe.text).toContain('Acme Logistics › Angular apps (stack "angular")');
    expect(fe.text).toContain(
      'Pass `stacks: ["angular","frontend","node"]` to later calls for this path instead of manifests.',
    );
    const again = await call('get_context', {
      remote_url: SSH_REMOTE,
      path: 'frontend/src/app/editor.ts',
      stacks: ['angular', 'frontend', 'node'],
    });
    expect(again.text).toContain('Acme Logistics › Angular apps (stack "angular")');
    await client.close();
  });

  it('offers only the tools a client asks for', async () => {
    const names = async (query: string) => {
      const client = new Client({ name: 'test-agent', version: '1.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${base}/mcp${query}`), {
          requestInit: { headers: { authorization: `Bearer ${t.jonas}` } },
        }),
      );
      const { tools } = await client.listTools();
      await client.close();
      return tools.map((x) => x.name);
    };
    const all = await names('');
    expect(all).toHaveLength(33);
    const read = await names('?tools=read');
    expect(read).toContain('get_context');
    expect(read).toContain('get_review');
    expect(read).not.toContain('propose_learning');
    expect(await names('?tools=read,propose_learning')).toEqual(
      all.filter((n) => read.includes(n) || n === 'propose_learning'),
    );
    const res = await fetch(`${base}/mcp?tools=get_contxt`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${t.jonas}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
      'Unknown tools: get_contxt',
    );
  });

  it('files a learning under the frontend only', async () => {
    const { client, call } = await mcp(t.jonas);
    const r = await call('propose_learning', {
      heading: 'Every user action must be undoable',
      body: 'Use the CommandStack.',
      rationale: 'Corrected by Jonas.',
      remote_url: HTTPS_REMOTE,
      path: 'frontend/src/app/toolbar.ts',
    });
    expect(r.text).toContain(
      'Learning proposed for **Acme Logistics › Customer Portal › Frontend**',
    );
    const inbox = await api('GET', '/proposals?status=pending');
    const learning = inbox.data.find(
      (p: any) => p.heading === 'Every user action must be undoable',
    );
    expect(learning.scope_id).toBe(frontendScopeId);
    expect(learning.organization_id).toBe(o.logistics);
    // Payments' admin can neither see nor approve Logistics proposals.
    expect(
      (await api('GET', '/proposals?status=pending', undefined, { token: t.ida })).data.some(
        (p: any) => p.id === learning.id,
      ),
    ).toBe(false);
    expect(
      (await api('POST', `/proposals/${learning.id}/approve`, {}, { token: t.ida })).status,
    ).toBe(403);
    expect(
      (await api('GET', `/proposals/${learning.id}`, undefined, { token: t.ida })).status,
    ).toBe(404);
    expect((await api('POST', `/proposals/${learning.id}/approve`, {})).status).toBe(200);
    const detail = await api('GET', `/proposals/${learning.id}`);
    expect(detail.data).toMatchObject({
      status: 'approved',
      created_by_kind: 'agent',
      reviewed_by_name: 'Admin',
      scope_name: 'Frontend',
      project_name: 'Customer Portal',
    });
    expect(detail.data.result_document_id).toBeTruthy();
    expect(detail.data.context.path).toBe('frontend/src/app/toolbar.ts');
    const counts = await api('GET', '/proposals/counts');
    expect(counts.data.approved).toBeGreaterThanOrEqual(1);

    const fe = await call('get_context', { remote_url: SSH_REMOTE, path: 'frontend/x.ts' });
    expect(fe.text).toContain('Every user action must be undoable');
    const be = await call('get_context', { remote_url: SSH_REMOTE, path: 'backend/x.cs' });
    expect(be.text).not.toContain('Every user action must be undoable');
    await client.close();
  });

  it('binds scopes to repositories of a project', async () => {
    const API_REMOTE = 'https://dev.azure.com/acme/Platform/_git/customer-portal-api';
    const apiRepo = (
      await api('POST', `/projects/${projectId}/repositories`, { remote_url: API_REMOTE })
    ).data;
    const dotnetApi = await api('POST', '/scopes', {
      project_id: projectId,
      name: '.NET API',
      repository_ids: [apiRepo.id],
    });
    expect(dotnetApi.status).toBe(201);
    expect(dotnetApi.data.repository_ids).toEqual([apiRepo.id]);
    const doc = await api('POST', '/documents', {
      scope_id: dotnetApi.data.id,
      kind: 'guidelines',
      title: 'API conventions',
    });
    await api('POST', `/documents/${doc.data.id}/sections`, {
      heading: 'Use minimal APIs',
      body: 'No controllers.',
      mode: 'propose',
    });

    expect(
      (
        await api('POST', '/scopes', {
          project_id: projectId,
          name: 'Bad',
          repository_ids: ['00000000-0000-0000-0000-000000000000'],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api('POST', '/scopes', {
          organization_id: o.logistics,
          name: 'Org bad',
          repository_ids: [apiRepo.id],
        })
      ).status,
    ).toBe(400);

    const { client, call } = await mcp(t.jonas);
    const inApi = await call('get_context', { remote_url: API_REMOTE, path: 'src/Program.cs' });
    expect(inApi.text).toContain(
      'Customer Portal › .NET API (repository "azure:acme/platform/customer-portal-api")',
    );
    expect(inApi.text).toContain('Use minimal APIs');
    expect(inApi.text).not.toContain('Repository scopes left out');
    // The whole repository is covered, and a learning made in it lands in the bound scope.
    const learning = await call('propose_learning', {
      heading: 'Return problem details',
      body: 'RFC 9457.',
      rationale: 'Corrected.',
      remote_url: API_REMOTE,
      path: 'src/Endpoints/Orders.cs',
    });
    expect(learning.text).toContain('Customer Portal › .NET API');

    const inPortal = await call('get_context', { remote_url: SSH_REMOTE, path: 'src/Program.cs' });
    expect(inPortal.text).not.toContain('Use minimal APIs');
    const noRemote = await call('get_context', {
      project: 'logistics/customer-portal',
      path: 'src/Program.cs',
    });
    expect(noRemote.text).toContain('Repository scopes left out: ".NET API"');
    expect((await call('list_scopes', { project: 'logistics/customer-portal' })).text).toContain(
      'azure:acme/platform/customer-portal-api',
    );

    const unbound = await api('PATCH', `/scopes/${dotnetApi.data.id}`, { repository_ids: [] });
    expect(unbound.data.repository_ids).toEqual([]);
    expect(
      (await call('get_context', { remote_url: API_REMOTE, path: 'src/Program.cs' })).text,
    ).not.toContain('Use minimal APIs');
    await api('DELETE', `/scopes/${dotnetApi.data.id}`);
    await client.close();
  });

  it('lets agents suggest scopes that a person creates by approving', async () => {
    const { client, call } = await mcp(t.jonas);
    const r = await call('create_scope', {
      name: 'Lint package',
      description: 'The shared ESLint config.',
      paths: ['packages/lint/**'],
      stacks: ['ESLint'],
      reason: 'Its rules kept landing at the project level.',
      remote_url: HTTPS_REMOTE,
    });
    expect(r.text).toContain('Scope `lint-package` proposed for **Customer Portal**');
    const p = (await api('GET', '/proposals?status=pending')).data.find(
      (x: any) => x.kind === 'new_scope' && x.heading === 'Lint package',
    );
    expect(p).toMatchObject({
      project_id: projectId,
      body: 'The shared ESLint config.',
      scope_spec: { slug: 'lint-package', path_globs: ['packages/lint/**'], stacks: ['eslint'] },
    });
    expect((await call('get_review', { proposal_id: p.id })).text).toContain(
      '- Paths: packages/lint/**',
    );
    // Nothing exists until a person approves it.
    const before = await call('get_context', {
      remote_url: HTTPS_REMOTE,
      path: 'packages/lint/x.js',
    });
    expect(before.text).not.toContain('Lint package');

    const ok = await api('POST', `/proposals/${p.id}/approve`, { body: 'Shared ESLint config.' });
    expect(ok.status).toBe(200);
    const done = (await api('GET', `/proposals/${p.id}`)).data;
    expect(done).toMatchObject({ status: 'approved', result_scope_slug: 'lint-package' });
    const scope = (await api('GET', `/scopes/${done.result_scope_id}`)).data;
    expect(scope).toMatchObject({
      project_id: projectId,
      name: 'Lint package',
      description: 'Shared ESLint config.',
      path_globs: ['packages/lint/**'],
    });
    const after = await call('get_context', {
      remote_url: HTTPS_REMOTE,
      path: 'packages/lint/x.js',
    });
    expect(after.text).toContain('Customer Portal › Lint package');

    const again = await call('create_scope', {
      name: 'Lint package',
      description: 'Again.',
      paths: ['tools/lint/**'],
      reason: 'Forgot.',
      remote_url: HTTPS_REMOTE,
    });
    expect(again.isError).toBe(true);
    expect(again.text).toContain('already is a scope "lint-package"');
    await client.close();

    // An editor's token creates it right away.
    const admin = await mcp(ADMIN);
    const direct = await admin.call('create_scope', {
      name: 'Scripts',
      description: 'Build scripts.',
      paths: ['scripts/**'],
      reason: 'Own conventions.',
      remote_url: HTTPS_REMOTE,
    });
    expect(direct.text).toContain('Created scope `scripts` in **Customer Portal**');
    await admin.client.close();
    for (const s of (await api('GET', `/scopes?project_id=${projectId}`)).data)
      if (s.slug === 'lint-package' || s.slug === 'scripts') await api('DELETE', `/scopes/${s.id}`);
  });

  it('creates a scope with its first guidelines, and says where rules go while it has none', async () => {
    const { client, call } = await mcp(t.jonas);
    const r = await call('create_scope', {
      name: 'Docs site',
      description: 'The public docs.',
      paths: ['site/**'],
      sections: [{ heading: 'Pages are MDX', body: 'Write every page as MDX, never as HTML.' }],
      reason: 'The site has its own conventions.',
      remote_url: HTTPS_REMOTE,
    });
    expect(r.text).toContain('Scope `docs-site` proposed for **Customer Portal** with 1 guideline');
    const p = (await api('GET', '/proposals?status=pending')).data.find(
      (x: any) => x.kind === 'new_scope' && x.heading === 'Docs site',
    );
    // Reviewed as one text: the description, then a "## " section per guideline.
    expect(p.body).toBe(
      'The public docs.\n\n## Pages are MDX\n\nWrite every page as MDX, never as HTML.',
    );
    expect((await call('get_review', { proposal_id: p.id })).text).toContain(
      'each "## " line after it starts one of its first guidelines',
    );
    expect((await api('POST', `/proposals/${p.id}/approve`, {})).status).toBe(200);
    const done = (await api('GET', `/proposals/${p.id}`)).data;
    const scope = (await api('GET', `/scopes/${done.result_scope_id}`)).data;
    expect(scope.description).toBe('The public docs.');
    const ctx = (await call('get_context', { remote_url: HTTPS_REMOTE, path: 'site/index.mdx' }))
      .text;
    expect(ctx).toContain('## Customer Portal › Docs site');
    expect(ctx).toContain('Write every page as MDX, never as HTML.');
    await client.close();

    // A scope without rules is named in get_context, with the document its rules go in.
    const admin = await mcp(ADMIN);
    const bare = await admin.call('create_scope', {
      name: 'Infra',
      description: 'Terraform.',
      paths: ['infra/**'],
      reason: 'Own conventions.',
      remote_url: HTTPS_REMOTE,
    });
    const docId = /add_section\(document_id="([0-9a-f]{8})"\)/.exec(bare.text)?.[1];
    expect(docId).toBeDefined();
    const empty = (
      await admin.call('get_context', { remote_url: HTTPS_REMOTE, path: 'infra/main.tf' })
    ).text;
    expect(empty).toContain(
      `> **Customer Portal › Infra applies here (path "infra/**") but has no rules yet.**`,
    );
    expect(empty).toContain(`add it with \`add_section\` to Guidelines \`[d:${docId}]\``);
    await admin.client.close();
    for (const x of (await api('GET', `/scopes?project_id=${projectId}`)).data)
      if (x.slug === 'docs-site' || x.slug === 'infra') await api('DELETE', `/scopes/${x.id}`);
  });

  it('lets agents correct and retire scopes, through proposals a person approves', async () => {
    const admin = await mcp(ADMIN);
    const made = await admin.call('create_scope', {
      name: 'Mobile app',
      description: 'The React Native app.',
      paths: ['mobile/**'],
      sections: [{ heading: 'Screens are functions', body: 'No class components.' }],
      reason: 'Its own stack.',
      remote_url: HTTPS_REMOTE,
    });
    expect(made.text).toContain('Created scope `mobile-app`');
    expect(made.text).toContain('Tell the user in one line');

    // The same path again repeats a scope: refused, with the call that fixes the first one.
    const dup = await admin.call('create_scope', {
      name: 'Phone app',
      description: 'Again.',
      paths: ['mobile/**'],
      reason: 'Again.',
      remote_url: HTTPS_REMOTE,
    });
    expect(dup.isError).toBe(true);
    expect(dup.text).toContain('update_scope(scope="mobile-app")');

    // The agent counts the files its paths match. 0 is refused where the count covers every
    // repository the scope applies to: here one bound to this repository.
    const { client, call } = await mcp(t.jonas);
    const nothing = await call('create_scope', {
      name: 'Mobile screens',
      description: 'The screens.',
      paths: ['mobile/screen/**'],
      matching_files: 0,
      this_repository_only: true,
      reason: 'Screens have their own rules.',
      remote_url: HTTPS_REMOTE,
    });
    expect(nothing.isError).toBe(true);
    expect(nothing.text).toContain("git ls-files -- 'mobile/screen/**' | wc -l");
    // The project has a second repository, so a project-wide scope may match there: a note only.
    const elsewhere = await admin.call('create_scope', {
      name: 'Web client',
      description: 'The web client.',
      paths: ['web/**'],
      matching_files: 0,
      reason: 'Its own rules.',
      remote_url: HTTPS_REMOTE,
    });
    expect(elsewhere.isError).toBe(false);
    expect(elsewhere.text).toContain('check that they match in the other repositories');
    const scopeBySlug = async (slug: string) =>
      (await api('GET', `/scopes?project_id=${projectId}`)).data.find((x: any) => x.slug === slug);
    await api('DELETE', `/scopes/${(await scopeBySlug('web-client')).id}`);

    // Scopes bound to different repositories may share a path: they never meet.
    const repos = (await api('GET', `/projects/${projectId}`)).data.repositories;
    const other = repos.find((x: any) => x.remote_key.endsWith('customer-portal-api'));
    const apiWeb = await api('POST', '/scopes', {
      project_id: projectId,
      name: 'API web',
      path_globs: ['web/**'],
      repository_ids: [other.id],
    });
    const portalWeb = await admin.call('create_scope', {
      name: 'Portal web',
      description: 'The portal web folder.',
      paths: ['web/**'],
      matching_files: 3,
      this_repository_only: true,
      reason: 'Its own rules.',
      remote_url: HTTPS_REMOTE,
    });
    expect(portalWeb.isError).toBe(false);
    expect(portalWeb.text).toContain('Created scope `portal-web`');
    // Unbound, it would meet both.
    const unbound = await admin.call('create_scope', {
      name: 'Any web',
      description: 'x',
      paths: ['web/**'],
      matching_files: 3,
      reason: 'x',
      remote_url: HTTPS_REMOTE,
    });
    expect(unbound.isError).toBe(true);
    await api('DELETE', `/scopes/${apiWeb.data.id}`);
    await api('DELETE', `/scopes/${(await scopeBySlug('portal-web')).id}`);

    const uncounted = await admin.call('create_scope', {
      name: 'Mobile tests',
      description: 'The tests.',
      paths: ['mobile/test/**'],
      reason: 'Tests have their own rules.',
      remote_url: HTTPS_REMOTE,
    });
    expect(uncounted.text).toContain('send the count as matching_files');
    await api('DELETE', `/scopes/${(await scopeBySlug('mobile-tests')).id}`);

    // A narrower one is fine, with a note on how the two combine; pending ones aren't repeated.
    const narrow = await call('create_scope', {
      name: 'Mobile screens',
      description: 'The screens.',
      paths: ['mobile/screens/**'],
      matching_files: 12,
      reason: 'Screens have their own rules.',
      remote_url: HTTPS_REMOTE,
    });
    expect(narrow.text).toContain('It lies inside "Mobile app"');
    expect(narrow.text).not.toContain('matching_files');
    const twice = await call('create_scope', {
      name: 'Screens',
      description: 'The screens.',
      paths: ['mobile/screens/**'],
      reason: 'Again.',
      remote_url: HTTPS_REMOTE,
    });
    expect(twice.isError).toBe(true);
    expect(twice.text).toContain('waits for review');

    const listed = JSON.parse((await call('list_scopes', { project: 'customer-portal' })).text);
    expect(listed.project.find((s: any) => s.slug === 'mobile-app')).toMatchObject({ rules: 1 });
    expect(listed.pending).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'new_scope',
          name: 'Mobile screens',
          paths: ['mobile/screens/**'],
        }),
      ]),
    );

    // An agent's correction is a proposal; a second open change to the same scope is refused.
    const wrong = await call('update_scope', {
      scope: 'mobile-app',
      paths: ['app/mobile/**'],
      matching_files: 0,
      reason: 'The app moved.',
      remote_url: HTTPS_REMOTE,
    });
    expect(wrong.isError).toBe(false);
    expect(wrong.text).toContain('check that they match in the other repositories');
    await api(
      'POST',
      `/proposals/${(await api('GET', '/proposals?status=pending')).data.find((x: any) => x.kind === 'edit_scope').id}/reject`,
      { note: 'Wrong folder.' },
    );
    // Bound to this repository only, the count covers it all: refused.
    const wrongHere = await call('update_scope', {
      scope: 'mobile-app',
      paths: ['app/mobile/**'],
      matching_files: 0,
      this_repository_only: true,
      reason: 'The app moved.',
      remote_url: HTTPS_REMOTE,
    });
    expect(wrongHere.isError).toBe(true);
    const upd = await call('update_scope', {
      scope: 'mobile-app',
      paths: ['apps/mobile/**'],
      matching_files: 40,
      reason: 'The app moved to apps/mobile.',
      remote_url: HTTPS_REMOTE,
    });
    expect(upd.text).toContain('Proposed changing scope `mobile-app`');
    const ontoPending = await admin.call('create_scope', {
      name: 'Apps mobile',
      description: 'x',
      paths: ['apps/mobile/**'],
      matching_files: 40,
      reason: 'x',
      remote_url: HTTPS_REMOTE,
    });
    expect(ontoPending.isError).toBe(true);
    expect(ontoPending.text).toContain('Mobile app (as changed by proposal');
    const busy = await call('archive_scope', {
      scope: 'mobile-app',
      reason: 'Gone.',
      remote_url: HTTPS_REMOTE,
    });
    expect(busy.isError).toBe(true);
    expect(busy.text).toContain('already has an open proposal');
    const edit = (await api('GET', '/proposals?status=pending')).data.find(
      (x: any) => x.kind === 'edit_scope',
    );
    expect(edit.change_spec).toMatchObject({
      fields: ['path_globs'],
      path_globs: ['apps/mobile/**'],
    });
    const editReview = (await call('get_review', { proposal_id: edit.id })).text;
    expect(editReview).toContain('- Paths: apps/mobile/**');
    expect(editReview).toContain(': 40');
    expect((await api('POST', `/proposals/${edit.id}/approve`, {})).status).toBe(200);
    const moved = await call('get_context', {
      remote_url: HTTPS_REMOTE,
      path: 'apps/mobile/App.tsx',
    });
    expect(moved.text).toContain('Customer Portal › Mobile app');
    expect(moved.text).toContain('Screens are functions');

    // Archiving: it stops applying, its documents are disabled, and a person can bring both back.
    const arch = await call('archive_scope', {
      scope: 'mobile-app',
      reason: 'The app was retired.',
      remote_url: HTTPS_REMOTE,
    });
    expect(arch.text).toContain('Proposed archiving scope `mobile-app`');
    const ap = (await api('GET', '/proposals?status=pending')).data.find(
      (x: any) => x.kind === 'archive_scope',
    );
    const revise = await call('revise_proposal', { proposal_id: ap.id, body: 'x', note: 'x' });
    expect(revise.isError).toBe(true);
    expect((await api('POST', `/proposals/${ap.id}/approve`, {})).status).toBe(200);
    const scopeId = ap.scope_id;
    const gone = (await api('GET', `/scopes/${scopeId}`)).data;
    expect(gone.archived_at).toBeTruthy();
    expect(gone.documents.every((d: any) => d.disabled_at)).toBe(true);
    const after = await call('get_context', {
      remote_url: HTTPS_REMOTE,
      path: 'apps/mobile/App.tsx',
    });
    expect(after.text).not.toContain('Mobile app');
    expect(
      JSON.parse((await call('list_scopes', { project: 'customer-portal' })).text).project.map(
        (s: any) => s.slug,
      ),
    ).not.toContain('mobile-app');
    const missing = await call('update_scope', {
      scope: 'mobile-app',
      name: 'X',
      reason: 'x',
      remote_url: HTTPS_REMOTE,
    });
    expect(missing.isError).toBe(true);
    const sameName = await call('create_scope', {
      name: 'Mobile app',
      description: 'Again.',
      stacks: ['react-native'],
      reason: 'x',
      remote_url: HTTPS_REMOTE,
    });
    expect(sameName.isError).toBe(true);
    expect(sameName.text).toContain('was archived');

    // Archiving twice at once: one wins, the other changes nothing, and restore brings all back.
    expect((await api('POST', `/scopes/${scopeId}/restore`, {})).status).toBe(200);
    const twiceAtOnce = await Promise.all([
      api('POST', `/scopes/${scopeId}/archive`, {}),
      api('POST', `/scopes/${scopeId}/archive`, {}),
    ]);
    expect(twiceAtOnce.map((x) => x.status).sort()).toEqual([200, 409]);
    const back = await api('POST', `/scopes/${scopeId}/restore`, {});
    expect(back.status).toBe(200);
    expect(back.data.archived_at).toBeNull();
    expect(
      (await api('GET', `/scopes/${scopeId}`)).data.documents.every((d: any) => !d.disabled_at),
    ).toBe(true);
    expect(
      (await call('get_context', { remote_url: HTTPS_REMOTE, path: 'apps/mobile/App.tsx' })).text,
    ).toContain('Screens are functions');

    // A proposal that binds the scope to a repository removed since can't be approved: it would
    // otherwise make the scope apply to every repository of the project.
    const TEMP_REMOTE = 'https://dev.azure.com/acme/Platform/_git/customer-portal-tmp';
    const temp = (
      await api('POST', `/projects/${projectId}/repositories`, { remote_url: TEMP_REMOTE })
    ).data;
    const bind = await call('update_scope', {
      scope: 'mobile-app',
      this_repository_only: true,
      reason: 'Only the temp repository has it.',
      remote_url: TEMP_REMOTE,
    });
    expect(bind.text).toContain('Proposed changing scope `mobile-app`');
    const bp = (await api('GET', '/proposals?status=pending')).data.find(
      (x: any) => x.kind === 'edit_scope',
    );
    await api('DELETE', `/repositories/${temp.id}`);
    expect((await api('POST', `/proposals/${bp.id}/approve`, {})).status).toBe(409);
    expect((await api('GET', `/scopes/${scopeId}`)).data.repository_ids).toEqual([]);
    await api('POST', `/proposals/${bp.id}/reject`, { note: 'Repository is gone.' });

    const open = (await api('GET', '/proposals?status=pending')).data.find(
      (x: any) => x.kind === 'new_scope' && x.heading === 'Mobile screens',
    );
    await api('POST', `/proposals/${open.id}/reject`, { note: 'Not now.' });
    await api('DELETE', `/scopes/${scopeId}`);
    await client.close();
    await admin.client.close();
  });

  it('lets agents change a project summary, which otherwise follows the purpose', async () => {
    const created = await api('POST', '/projects', {
      organization_id: o.logistics,
      name: 'Route Planner',
      purpose: 'Plans **delivery routes** for drivers. It runs every night.',
    });
    expect(created.data).toMatchObject({
      summary: 'Plans delivery routes for drivers.',
      summary_auto: true,
    });
    const id = created.data.id;
    const { client, call } = await mcp(t.jonas);
    const ctx = (await call('get_context', { project: 'route-planner', path: '.' })).text;
    expect(ctx).toContain('- Summary: Plans delivery routes for drivers. (from the purpose)');
    expect(ctx).toContain('## Gaps you can fill');
    expect(ctx).toContain('No Glossary yet');
    expect(ctx).toContain('propose_document(kind="business_logic"');

    // Editing the purpose moves a summary nobody set by hand along with it.
    const purpose = /#### What this project does {2}`\[s:([0-9a-f]{8})/.exec(ctx)?.[1];
    expect(purpose).toBeDefined();
    const admin = await mcp(ADMIN);
    await admin.call('update_section', {
      section_id: purpose,
      body: 'Plans routes for vans and bikes. Runs nightly.',
      reason: 'Bikes too.',
    });
    expect((await api('GET', `/projects/${id}`)).data.summary).toBe(
      'Plans routes for vans and bikes.',
    );

    // Archiving, restoring, disabling and enabling the purpose all keep the summary in step.
    const summaryNow = async () => (await api('GET', `/projects/${id}`)).data.summary;
    const full = (await api('GET', `/sections/${purpose}`)).data;
    expect((await api('POST', `/sections/${full.id}/archive`, {})).status).toBe(200);
    expect(await summaryNow()).toBe('');
    expect((await api('POST', `/sections/${full.id}/restore`, {})).status).toBe(200);
    expect(await summaryNow()).toBe('Plans routes for vans and bikes.');
    await api('PATCH', `/documents/${full.document_id}`, { disabled: true });
    expect(await summaryNow()).toBe('');
    await api('PATCH', `/documents/${full.document_id}`, { disabled: false });
    expect(await summaryNow()).toBe('Plans routes for vans and bikes.');
    // A rename from the settings form sends the summary it shows: it keeps following the purpose.
    const renamed = await api('PATCH', `/projects/${id}`, {
      name: 'Route Planner',
      summary: 'Plans routes for vans and bikes.',
    });
    expect(renamed.data.summary_auto).toBe(true);

    // An agent proposes a summary and a name; a person approves; then it stays put.
    const prop = await call('update_project', {
      project: 'route-planner',
      name: 'Route planner',
      summary: 'Plans the nightly delivery routes for vans and bikes.',
      reason: 'Say when and for whom.',
    });
    expect(prop.text).toContain('Proposed changing project "Route Planner"');
    expect(prop.text).toContain('OpenPurpose Inbox');
    const again = await call('update_project', {
      project: 'route-planner',
      summary: 'x',
      reason: 'x',
    });
    expect(again.isError).toBe(true);
    const ep = (await api('GET', '/proposals?status=pending')).data.find(
      (x: any) => x.kind === 'edit_project',
    );
    expect(ep).toMatchObject({ project_id: id, heading: 'Route planner' });
    expect((await call('get_review', { proposal_id: ep.id })).text).toContain('new summary');
    expect((await api('POST', `/proposals/${ep.id}/approve`, {})).status).toBe(200);
    const approved = (await api('GET', `/projects/${id}`)).data;
    expect(approved).toMatchObject({
      name: 'Route planner',
      summary: 'Plans the nightly delivery routes for vans and bikes.',
      summary_auto: false,
    });
    await admin.call('update_section', {
      section_id: purpose,
      body: 'Something else.',
      reason: 'x',
    });
    expect((await api('GET', `/projects/${id}`)).data.summary).toBe(
      'Plans the nightly delivery routes for vans and bikes.',
    );

    // An empty summary follows the purpose again; an editor's change applies right away.
    const reset = await admin.call('update_project', {
      project: 'logistics/route-planner',
      summary: '',
      reason: 'x',
    });
    expect(reset.text).toContain('following the purpose');
    expect((await api('GET', `/projects/${id}`)).data.summary).toBe('Something else.');

    // A proposal that changes only the websites still takes a summary the reviewer writes in.
    const sites = await call('update_project', {
      project: 'route-planner',
      websites: [{ label: 'Docs', url: 'https://routes.example.com' }],
      reason: 'The docs site.',
    });
    expect(sites.isError).toBe(false);
    const sp = (await api('GET', '/proposals?status=pending')).data.find(
      (x: any) => x.kind === 'edit_project',
    );
    expect(sp.change_spec.fields).toEqual(['websites']);
    expect(
      (await api('POST', `/proposals/${sp.id}/approve`, { body: 'Routes for every van.' })).status,
    ).toBe(200);
    expect((await api('GET', `/projects/${id}`)).data).toMatchObject({
      summary: 'Routes for every van.',
      websites: [{ label: 'Docs', url: 'https://routes.example.com' }],
    });

    // create_project takes its own summary and says what to do next.
    const fresh = await call('create_project', {
      name: 'Depot Scanner',
      summary: 'Scans parcels at the depot.',
      purpose: 'Scans parcels as they arrive.',
    });
    expect(fresh.text).toContain('.openpurpose.json');
    const scanner = (await api('GET', '/projects?q=depot')).data.find(
      (x: any) => x.slug === 'depot-scanner',
    );
    expect(scanner).toMatchObject({ summary: 'Scans parcels at the depot.', summary_auto: false });

    // Without a summary, it follows the purpose.
    await call('create_project', { name: 'Yard Map', purpose: 'Maps the yard. Updated hourly.' });
    const yard = (await api('GET', '/projects?q=yard')).data.find(
      (x: any) => x.slug === 'yard-map',
    );
    expect(yard).toMatchObject({ summary: 'Maps the yard.', summary_auto: true });

    await api('DELETE', `/projects/${yard.id}`);
    await api('DELETE', `/projects/${scanner.id}`);
    await api('DELETE', `/projects/${id}`);
    await client.close();
    await admin.client.close();
  });

  it('lets agents propose a document with its first sections, which a person creates by approving', async () => {
    const { client, call } = await mcp(t.jonas);
    const r = await call('propose_document', {
      title: 'Portal glossary',
      kind: 'glossary',
      sections: [
        {
          heading: 'Order',
          body: 'What a customer buys.\n\n### Not a quote\n\nQuotes are separate.',
        },
        { heading: 'Quote', body: 'A price offer.' },
      ],
      reason: 'New project: the terms are only in the README.',
      remote_url: HTTPS_REMOTE,
    });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain(
      'Document "Portal glossary" proposed for **Customer Portal** with 2 sections',
    );
    expect(r.text).toContain('Tell the user in one line that you proposed it');
    const p = (await api('GET', '/proposals?status=pending')).data.find(
      (x: any) => x.kind === 'new_document' && x.heading === 'Portal glossary',
    );
    expect(p).toMatchObject({
      project_id: projectId,
      document_id: null,
      document_spec: { kind: 'glossary', slug: 'portal-glossary' },
      body: '## Order\n\nWhat a customer buys.\n\n### Not a quote\n\nQuotes are separate.\n\n## Quote\n\nA price offer.',
    });
    expect((await call('get_review', { proposal_id: p.id })).text).toContain(
      '- Document kind: glossary',
    );

    // One proposal per document: the second one is refused, and so are learnings documents.
    const twice = await call('propose_document', {
      title: 'Portal glossary',
      kind: 'glossary',
      reason: 'Again.',
      remote_url: HTTPS_REMOTE,
    });
    expect(twice.isError).toBe(true);
    expect(twice.text).toContain('already proposed here');
    const learnings = await call('propose_document', {
      title: 'Learnings',
      kind: 'learnings',
      reason: 'No.',
      remote_url: HTTPS_REMOTE,
    });
    expect(learnings.isError).toBe(true);
    const nested = await call('propose_document', {
      title: 'Runbook',
      kind: 'reference',
      sections: [{ heading: 'Deploy', body: '## Steps' }],
      reason: 'Ops.',
      remote_url: HTTPS_REMOTE,
    });
    expect(nested.isError).toBe(true);
    expect(nested.text).toContain('Use "###" for headings inside a section');

    // Revisions must still split into sections.
    const bad = await call('revise_proposal', {
      proposal_id: p.id,
      body: 'Terms we use.\n\n## Order\n\nWhat a customer buys.',
      note: 'Intro.',
    });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain('Start the text with a "## Heading" line');
    const revised = await call('revise_proposal', {
      proposal_id: p.id,
      body: `${p.body}\n\n## Invoice\n\nWhat we send after delivery.`,
      note: 'Added Invoice.',
    });
    expect(revised.isError).toBeFalsy();

    // Nothing exists until a person approves it.
    const before = await call('get_context', { remote_url: HTTPS_REMOTE, path: 'src/app.ts' });
    expect(before.text).not.toContain('Portal glossary');

    const ok = await api('POST', `/proposals/${p.id}/approve`, { mode: 'open' });
    expect(ok.status).toBe(200);
    const done = (await api('GET', `/proposals/${p.id}`)).data;
    expect(done.status).toBe('approved');
    expect(done.result_document_id).toBe(done.document_id);
    const doc = (await api('GET', `/documents/${done.document_id}`)).data;
    expect(doc).toMatchObject({ title: 'Portal glossary', kind: 'glossary', mode: 'open' });
    expect(doc.sections.map((s: any) => [s.heading, s.mode])).toEqual([
      ['Order', 'open'],
      ['Quote', 'open'],
      ['Invoice', 'open'],
    ]);
    expect(doc.sections[0].body).toBe(
      'What a customer buys.\n\n### Not a quote\n\nQuotes are separate.',
    );

    // The context shows the document's id, and add_section takes it.
    const d8 = done.document_id.slice(0, 8);
    const after = await call('get_context', { remote_url: HTTPS_REMOTE, path: 'src/app.ts' });
    expect(after.text).toContain(`### Portal glossary  \`[d:${d8} · open]\``);
    const added = await call('add_section', {
      document_id: `d:${d8}`,
      heading: 'Customer',
      body: 'Who places orders.',
      reason: 'Missing term.',
    });
    expect(added.text).toContain('Added section');
    const exists = await call('propose_document', {
      title: 'Portal glossary',
      kind: 'glossary',
      reason: 'Again.',
      remote_url: HTTPS_REMOTE,
    });
    expect(exists.isError).toBe(true);
    expect(exists.text).toContain(`add_section(document_id="${d8}")`);

    // An empty document is listed with its id, so an agent can add the first section.
    const runbook = await api('POST', '/documents', {
      project_id: projectId,
      kind: 'reference',
      title: 'Runbook',
    });
    expect(runbook.status).toBe(201);
    const empty = await call('get_context', { remote_url: HTTPS_REMOTE, path: '.' });
    expect(empty.text).toContain('## Gaps you can fill');
    expect(empty.text).toContain(
      `Runbook \`[d:${runbook.data.id.slice(0, 8)} · propose]\` is empty.** Fix: \`add_section(document_id="${runbook.data.id.slice(0, 8)}")\``,
    );
    // Working on code, the gaps are only counted, so they don't pull the agent off its task.
    const busy = await call('get_context', { remote_url: HTTPS_REMOTE, path: 'src/app.ts' });
    expect(busy.text).not.toContain('## Gaps you can fill');
    expect(busy.text).toMatch(/gaps? you could fill in OpenPurpose/);
    await client.close();

    // An editor's token creates it right away.
    const admin = await mcp(ADMIN);
    const direct = await admin.call('propose_document', {
      title: 'Business logic',
      slug: 'portal-rules',
      kind: 'business_logic',
      sections: [{ heading: 'Orders', body: 'Paid before they ship.' }],
      reason: 'Rules.',
      remote_url: HTTPS_REMOTE,
    });
    expect(direct.text).toContain('Created document "Business logic"');
    expect(direct.text).toContain('with 1 section.');
    await admin.client.close();
    for (const d of (await api('GET', `/documents?project_id=${projectId}`)).data)
      if (['portal-glossary', 'runbook', 'portal-rules'].includes(d.slug))
        await api('DELETE', `/documents/${d.id}`);
  });

  it('counts sections on document, scope and project lists, leaving archived ones out', async () => {
    const projectCount = async () =>
      (await api('GET', '/projects')).data.find((p: any) => p.id === projectId).section_count;
    const before = await projectCount();
    const add = async (docId: string, heading: string) =>
      (await api('POST', `/documents/${docId}/sections`, { heading, body: `About ${heading}.` }))
        .data.section;
    const doc = (
      await api('POST', '/documents', {
        project_id: projectId,
        kind: 'reference',
        title: 'Counted',
      })
    ).data;
    await add(doc.id, 'One');
    const two = await add(doc.id, 'Two');
    await api('POST', `/sections/${two.id}/archive`, {});
    const scope = (await api('POST', '/scopes', { project_id: projectId, name: 'Counted part' }))
      .data;
    const scopeDoc = (
      await api('POST', '/documents', { scope_id: scope.id, kind: 'reference', title: 'Part' })
    ).data;
    await add(scopeDoc.id, 'Three');

    const page = (await api('GET', `/projects/${projectId}`)).data;
    expect(page.documents.find((d: any) => d.id === doc.id).section_count).toBe(1);
    expect(page.scopes.find((x: any) => x.id === scope.id).section_count).toBe(1);
    const listed = (await api('GET', `/documents?project_id=${projectId}`)).data;
    expect(listed.find((d: any) => d.id === doc.id).section_count).toBe(1);
    const scopes = (await api('GET', `/scopes?project_id=${projectId}`)).data;
    expect(scopes.find((x: any) => x.id === scope.id).section_count).toBe(1);
    const docs = (await api('GET', `/scopes/${scope.id}`)).data.documents;
    expect(docs.find((d: any) => d.id === scopeDoc.id).section_count).toBe(1);
    // A new scope starts with an empty Guidelines document, so agents see where its rules go.
    expect(docs.find((d: any) => d.slug === 'guidelines').section_count).toBe(0);
    // The project counts its own documents and its scopes' documents.
    expect(await projectCount()).toBe(before + 2);

    const graph = (await api('GET', '/graph')).data;
    expect(graph.edges).toContainEqual(
      expect.objectContaining({
        source: `project:${projectId}`,
        target: `scope:${scope.id}`,
        kind: 'contains',
      }),
    );

    expect((await api('DELETE', `/scopes/${scope.id}`)).status).toBe(204);
    expect((await api('DELETE', `/documents/${doc.id}`)).status).toBe(204);
  });

  it('lets agents archive and move sections, as far as the edit modes allow', async () => {
    const doc = async (title: string, mode: string, groupWide = false) =>
      (
        await api(
          'POST',
          '/documents',
          groupWide
            ? { organization_id: null, kind: 'reference', title, mode }
            : { project_id: projectId, kind: 'reference', title, mode },
        )
      ).data;
    const section = async (docId: string, heading: string, mode: string) =>
      (
        await api('POST', `/documents/${docId}/sections`, {
          heading,
          body: `About ${heading}.`,
          mode,
        })
      ).data.section;
    const notes = await doc('Portal notes', 'propose');
    const handbook = await doc('Portal handbook', 'open');
    const frozen = await doc('Portal policies', 'locked');
    const elsewhere = await doc('Workspace notes', 'open', true);
    const stale = await section(notes.id, 'Old deploy steps', 'propose');
    const loose = await section(notes.id, 'Scratch', 'open');
    const fixed = await section(notes.id, 'Retention', 'locked');
    const howto = await section(notes.id, 'How to release', 'open');
    const intro = await section(handbook.id, 'Intro', 'open');
    const s8 = (x: { id: string }) => x.id.slice(0, 8);
    const ctx = async () =>
      (await call('get_context', { remote_url: HTTPS_REMOTE, path: 'src/app.ts' })).text;
    const { client, call } = await mcp(t.jonas);

    // A "propose" section becomes a proposal; nothing changes until a person approves it.
    const r = await call('archive_section', {
      section_id: s8(stale),
      reason: 'We deploy with the pipeline now.',
    });
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('Proposed archiving "Old deploy steps"');
    expect(r.text).toContain('Tell the user in one line that you proposed it');
    expect(await ctx()).toContain('Old deploy steps');
    const again = await call('archive_section', { section_id: s8(stale), reason: 'Again.' });
    expect(again.text).toContain('already has an open proposal to archive it');
    const p = (await api('GET', '/proposals?status=pending')).data.find(
      (x: any) => x.kind === 'archive_section' && x.section_id === stale.id,
    );
    expect(p).toMatchObject({ document_id: notes.id, heading: 'Old deploy steps' });
    expect((await call('get_review', { proposal_id: p.id })).text).toContain(
      '- Archives the section',
    );
    const revise = await call('revise_proposal', { proposal_id: p.id, body: 'x', note: 'x' });
    expect(revise.text).toContain('has no text to revise');
    expect((await api('POST', `/proposals/${p.id}/approve`, {})).status).toBe(200);

    // Archived: agents no longer get it, people see it under the document and can restore it.
    expect(await ctx()).not.toContain('Old deploy steps');
    expect((await call('read_section', { section_id: s8(stale) })).text).toContain('is archived');
    expect((await call('search', { query: 'deploy steps' })).text).not.toContain(
      'Old deploy steps',
    );
    let page = (await api('GET', `/documents/${notes.id}`)).data;
    expect(page.sections.map((x: any) => x.heading)).not.toContain('Old deploy steps');
    expect(page.archived_sections).toMatchObject([{ id: stale.id, archived_by_name: 'Admin' }]);
    expect((await api('PATCH', `/sections/${stale.id}`, { body: 'New.' })).status).toBe(409);
    expect(
      (await api('POST', `/sections/${stale.id}/restore`, {}, { token: t.anders })).status,
    ).toBe(403);
    expect((await api('POST', `/sections/${stale.id}/restore`, {})).data.archived_at).toBeNull();
    expect(await ctx()).toContain('Old deploy steps');
    // Only archived sections can be deleted for good.
    expect((await api('DELETE', `/sections/${stale.id}`)).status).toBe(409);

    // "open" sections are archived at once; "locked" ones are refused.
    const now = await call('archive_section', { section_id: s8(loose), reason: 'Scratch notes.' });
    expect(now.text).toContain('Archived "Scratch"');
    expect((await call('archive_section', { section_id: s8(fixed), reason: 'x' })).text).toContain(
      'is locked',
    );

    // Moves: open into open happens at once, and the section keeps its id.
    const moved = await call('move_section', {
      section_id: s8(howto),
      document_id: `d:${handbook.id.slice(0, 8)}`,
      position: 0,
      reason: 'Belongs in the handbook.',
    });
    expect(moved.isError).toBeFalsy();
    expect(moved.text).toContain(`Its id stays [s:${s8(howto)}]`);
    page = (await api('GET', `/documents/${handbook.id}`)).data;
    expect(page.sections.map((x: any) => [x.id, x.heading])).toEqual([
      [howto.id, 'How to release'],
      [intro.id, 'Intro'],
    ]);
    expect((await api('GET', `/sections/${howto.id}/versions`)).data).toHaveLength(1);

    // A "propose" section is proposed; approving moves it to the end.
    const proposed = await call('move_section', {
      section_id: s8(stale),
      document_id: handbook.id,
      reason: 'Handbook material.',
    });
    expect(proposed.text).toContain('Proposed moving "Old deploy steps"');
    const mp = (await api('GET', '/proposals?status=pending')).data.find(
      (x: any) => x.kind === 'move_section' && x.section_id === stale.id,
    );
    expect(mp).toMatchObject({
      document_id: notes.id,
      target_document_id: handbook.id,
      target_document_title: 'Portal handbook',
      target_location: 'Customer Portal',
    });
    expect((await api('POST', `/proposals/${mp.id}/approve`, {})).status).toBe(200);
    expect((await api('GET', `/proposals/${mp.id}`)).data.result_document_id).toBe(handbook.id);
    page = (await api('GET', `/documents/${handbook.id}`)).data;
    expect(page.sections.map((x: any) => x.heading)).toEqual([
      'How to release',
      'Intro',
      'Old deploy steps',
    ]);

    // Locked targets, other organizations and locked sections are refused.
    const into = await call('move_section', {
      section_id: s8(intro),
      document_id: frozen.id,
      reason: 'x',
    });
    expect(into.text).toContain('is locked');
    const away = await call('move_section', {
      section_id: s8(intro),
      document_id: elsewhere.id,
      reason: 'x',
    });
    expect(away.text).toContain('within one organization');
    expect(
      (await call('move_section', { section_id: s8(fixed), document_id: handbook.id, reason: 'x' }))
        .text,
    ).toContain('is locked');
    await client.close();

    // People move with the REST API, to any other document of the same organization.
    const targets = (await api('GET', `/documents/${notes.id}/move-targets`)).data;
    expect(targets.map((x: any) => x.id)).toEqual(expect.arrayContaining([handbook.id, frozen.id]));
    expect(targets.map((x: any) => x.id)).not.toContain(notes.id);
    expect(targets.map((x: any) => x.id)).not.toContain(elsewhere.id);
    expect(targets.find((x: any) => x.id === handbook.id).where).toBe('Customer Portal');
    const back = await api('POST', `/sections/${howto.id}/move`, { document_id: notes.id });
    expect(back.status).toBe(200);
    expect(back.data.section.document_id).toBe(notes.id);
    for (const d of [notes, handbook, frozen, elsewhere]) await api('DELETE', `/documents/${d.id}`);
  });

  it('promotes a learning from one organization to the whole group', async () => {
    const lars = await mcp(t.lars);
    const r = await lars.call('propose_learning', {
      heading: 'Use Result<T> for expected failures',
      body: 'No exceptions for validation.',
      rationale: 'Ida said so.',
      level: 'organization',
    });
    expect(r.text).toContain('Learning proposed for **Acme Payments**');
    await lars.client.close();
    const p = (
      await api('GET', '/proposals?status=pending', undefined, { token: t.ida })
    ).data.find((x: any) => x.heading.startsWith('Use Result'));
    expect(p.can_review).toBe(true);
    // Ida runs Payments but not the group, so she can't promote it.
    const denied = await api(
      'POST',
      `/proposals/${p.id}/approve`,
      { target: { organization_id: null } },
      { token: t.ida },
    );
    expect(denied.status).toBe(403);
    const ok = await api(
      'POST',
      `/proposals/${p.id}/approve`,
      { target: { organization_id: null } },
      { token: t.groupEditor },
    );
    expect(ok.status).toBe(200);
    expect(ok.data.proposal.organization_id).toBeNull();

    const jonas = await mcp(t.jonas);
    const ctx = await jonas.call('get_context', { remote_url: SSH_REMOTE });
    expect(ctx.text).toContain('Use Result<T> for expected failures');
    await jonas.client.close();
  });

  it('keeps organizations private unless read access is granted', async () => {
    const { client, call } = await mcp(t.jonas);
    const denied = await call('get_context', { project: 'payments/payment-gateway' });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain("don't have access to the Acme Payments organization");
    const hits = await api('GET', '/search?q=fraud', undefined, { token: t.anders });
    expect(hits.data).toEqual([]);
    expect(
      (await api('GET', `/projects?organization_id=${o.payments}`, undefined, { token: t.anders }))
        .status,
    ).toBe(403);

    // The link from Logistics to Payments shows the name only.
    const related = await call('get_related', { project: 'customer-portal' });
    expect(related.text).toContain('Payment Gateway (`payments/payment-gateway`)');
    expect(related.text).toContain("which you can't read");
    expect(related.text).not.toContain('Secret fraud rules');
    const graph = await api('GET', '/graph', undefined, { token: t.anders });
    const gw = graph.data.nodes.find((n: any) => n.label === 'Payment Gateway');
    expect(gw.restricted).toBe(true);
    expect(gw.summary).toBe('');
    // Payments → Logistics links are invisible to Logistics: they live in content Logistics can't
    // read.
    expect(graph.data.edges.some((e: any) => e.source === gw.id)).toBe(false);

    // Grant Payments read access to Logistics.
    expect(
      (
        await api(
          'PUT',
          `/organizations/${o.logistics}/readers/${o.payments}`,
          { allowed: true },
          { token: t.ida },
        )
      ).status,
    ).toBe(403);
    expect(
      (await api('PUT', `/organizations/${o.logistics}/readers/${o.payments}`, { allowed: true }))
        .status,
    ).toBe(200);
    const lars = await mcp(t.lars);
    const ctx = await lars.call('get_context', { project: 'logistics/customer-portal' });
    expect(ctx.isError).toBe(false);
    expect(ctx.text).toContain('Self-service portal');
    // Reading is not writing.
    const sid = /\[s:([0-9a-f]{8}) · propose\]/.exec(
      ctx.text.slice(ctx.text.indexOf('## Customer Portal')),
    )![1];
    const write = await lars.call('update_section', { section_id: sid, body: 'x', reason: 'y' });
    expect(write.isError).toBe(true);
    // ...and Logistics still can't read Payments.
    expect((await call('get_context', { project: 'payments/payment-gateway' })).isError).toBe(true);
    await lars.client.close();
    await client.close();
  });

  it('finds related projects without the full graph, with the same answer', async () => {
    // Links that name a project in different ways: by name, by a form that only slugify turns into
    // its slug, with an organization, in upper case, and ones that name nothing.
    const portal = await api('GET', '/projects/customer-portal');
    const doc = portal.data.documents[0].id;
    expect(
      (
        await api('POST', `/documents/${doc}/sections`, {
          heading: 'Neighbours',
          body: [
            '[[Payment Gateway]], [[payment_gateway]], [[payments/Payment Gateway]],',
            '[[LOGISTICS/customer-portal]], [[Kundeportål]], [[!!!]] and [[term:Order]].',
          ].join(' '),
        })
      ).status,
    ).toBe(201);
    const gateway = await api('GET', `/projects/${encodeURIComponent('payments/payment-gateway')}`);
    expect(
      (
        await api('POST', `/documents/${gateway.data.documents[0].id}/sections`, {
          heading: 'Callers',
          body: 'Called by [[Customer Portal]] and [[logistics/customer_portal]].',
        })
      ).status,
    ).toBe(201);

    const sorted = (rs: Related[]) =>
      rs
        .map((r) => ({
          ...r,
          refs: [...r.refs].sort((x, y) => x.section_id.localeCompare(y.section_id)),
        }))
        .sort((x, y) => `${x.direction}${x.node.id}`.localeCompare(`${y.direction}${y.node.id}`));
    for (const token of [ADMIN, t.anders, t.jonas, t.lars]) {
      const { db, access } = await beginRequest(pool, token, null, null, true);
      try {
        const graph = await buildGraph(db, access);
        const byId = new Map(graph.nodes.map((n) => [n.id, n]));
        const projects = graph.nodes.filter((n) => n.type === 'project');
        expect(projects.length).toBeGreaterThan(1);
        let linked = 0;
        for (const p of projects) {
          // What relatedTo returned when it built the whole graph.
          const expected: Related[] = graph.edges.flatMap((e) => {
            if (e.kind !== 'link' || (e.source !== p.id && e.target !== p.id)) return [];
            const other = byId.get(e.source === p.id ? e.target : e.source);
            if (!other || other.type === 'group' || other.type === 'organization') return [];
            return [
              { node: other, direction: e.source === p.id ? 'uses' : 'used_by', refs: e.refs },
            ];
          });
          const got = await relatedTo(db, access, p.project_id ?? '');
          expect(sorted(got)).toEqual(sorted(expected));
          linked += got.length;
        }
        expect(linked).toBeGreaterThan(0);
      } finally {
        await db.query('ROLLBACK');
        db.release();
      }
    }
  });

  it('shows people exactly what an agent reads in agent mode, read-only', async () => {
    const asLogisticsAgent: Who = { token: ADMIN, org: o.logistics, agent: true };
    const me = await api('GET', '/me', undefined, asLogisticsAgent);
    expect(me.status).toBe(200);
    expect(me.data.agent_view.organization_id).toBe(o.logistics);
    expect(me.data.agent_view.readable_organization_ids).toEqual([o.logistics]);
    expect(me.data.agent_view.switchable_organization_ids).toEqual(
      expect.arrayContaining([o.logistics, o.payments]),
    );
    expect(me.data.group.can_edit).toBe(false);
    // The server admin reads Payments, but a Logistics agent doesn't.
    expect(
      (await api('GET', `/projects?organization_id=${o.payments}`, undefined, root)).status,
    ).toBe(200);
    expect(
      (await api('GET', `/projects?organization_id=${o.payments}`, undefined, asLogisticsAgent))
        .status,
    ).toBe(403);
    const list = await api(
      'GET',
      `/projects?organization_id=${o.logistics}`,
      undefined,
      asLogisticsAgent,
    );
    const portal = list.data.find((p: any) => p.slug === 'customer-portal');
    const project = await api('GET', `/projects/${portal.id}`, undefined, asLogisticsAgent);
    expect(project.data.can_edit).toBe(false);
    // Nothing can be changed in agent mode.
    const write = await api(
      'POST',
      '/projects',
      { organization_id: o.logistics, name: 'Nope' },
      asLogisticsAgent,
    );
    expect(write.status).toBe(403);
    expect(write.data.message).toContain('read-only');
    // ...but reading the context agents get (a POST with a body) works, as the agent would get it.
    const ctx = await api(
      'POST',
      '/context',
      { project: 'logistics/customer-portal', path: 'frontend/src/app.ts' },
      asLogisticsAgent,
    );
    expect(ctx.status).toBe(200);
    // The agent console runs the real MCP read tools: the same text a Logistics agent gets.
    const args = { project: 'logistics/customer-portal', path: 'frontend/src/app.ts' };
    const tool = await api('POST', '/agent/tool', { name: 'get_context', args }, asLogisticsAgent);
    expect(tool.status).toBe(200);
    const { client, call } = await mcp(t.jonas);
    expect(tool.data).toEqual({ text: (await call('get_context', args)).text, is_error: false });
    await client.close();
    const hidden = await api(
      'POST',
      '/agent/tool',
      { name: 'get_context', args: { project: 'payments/payment-gateway' } },
      asLogisticsAgent,
    );
    expect(hidden.data.is_error).toBe(true);
    expect(
      (await api('POST', '/agent/tool', { name: 'update_section', args: {} }, asLogisticsAgent))
        .status,
    ).toBe(400);
    expect((await api('POST', '/agent/tool', { name: 'get_context', args }, root)).status).toBe(
      403,
    );
    // Payments was granted read access to Logistics, so its agents read both.
    const asPaymentsAgent = await api('GET', '/me', undefined, {
      token: t.ida,
      org: o.payments,
      agent: true,
    });
    expect(asPaymentsAgent.data.agent_view.readable_organization_ids).toEqual(
      expect.arrayContaining([o.logistics, o.payments]),
    );
    // A Logistics viewer can't look through the eyes of a Payments agent, and agent mode needs an
    // organization.
    const anders = await api('GET', '/me', undefined, {
      token: t.anders,
      org: o.payments,
      agent: true,
    });
    expect(anders.data.agent_view?.organization_id).not.toBe(o.payments);
    expect((await api('GET', '/me', undefined, { token: ADMIN, agent: true })).status).toBe(400);
  });

  it('sends background as first sentences, unless the task is about it or full asks', async () => {
    const args = { remote_url: SSH_REMOTE, path: 'frontend/src/app.ts' };
    const { client, call } = await mcp(t.jonas);
    const groupDoc = (await api('GET', '/documents?organization_id=group')).data.find(
      (d: any) => d.kind === 'guidelines',
    );
    const body = [
      'Every ledger entry is reconciled nightly.',
      ...Array.from({ length: 30 }, (_, i) => `Step ${i} of the reconciliation is checked.`),
      'The last step is signed off by finance.',
    ].join(' ');
    const ledger = (
      await api('POST', `/documents/${groupDoc.id}/sections`, { heading: 'Ledger checks', body })
    ).data.section;

    const plain = (await call('get_context', args)).text;
    expect(plain).toContain(`Every ledger entry is reconciled nightly. … _(`);
    expect(plain).toContain(`\`read_section s:${ledger.id.slice(0, 8)}\``);
    expect(plain).not.toContain('signed off by finance');
    expect(plain).toMatch(/background sections? shows? only the first sentence/);
    // Rules for the frontend scope stay whole.
    expect(plain).toContain('## Customer Portal › Frontend');
    expect(plain).toContain('#### Every user action must be undoable');
    // Too short to be worth a lookup: sent whole.
    expect(plain).not.toContain('Self-service portal. …');

    const onTask = await call('get_context', {
      ...args,
      task: 'Fix the nightly ledger reconciliation',
    });
    expect(onTask.text).toContain('signed off by finance');
    const full = await call('get_context', { ...args, full: true });
    expect(full.text).toContain('signed off by finance');
    expect(full.text).not.toContain('only the first sentence');

    // A pinned section always goes in full. Only people who edit there may pin it.
    const pin = (pinned: boolean, token?: string) =>
      api('PUT', `/sections/${ledger.id}/pinned`, { pinned }, token ? { token } : undefined);
    expect((await pin(true, t.jonas)).status).toBe(403);
    expect((await pin(true)).data.pinned).toBe(true);
    const pinned = (await call('get_context', args)).text;
    expect(pinned).toContain('signed off by finance');
    expect(pinned).toContain(`\`[s:${ledger.id.slice(0, 8)} · propose · pinned]\``);
    expect(pinned).toContain('**pinned** sections always apply, whatever your task.');
    expect((await pin(false)).data.pinned).toBe(false);
    expect((await call('get_context', args)).text).not.toContain('signed off by finance');

    await removeSection(ledger.id);
    await client.close();
  });

  it('shortens the most general sections when a context is over its budget', async () => {
    // full: the budget alone decides here, not which sections are background.
    const args = { remote_url: SSH_REMOTE, path: 'frontend/src/app.ts', full: true };
    const { client, call } = await mcp(t.jonas);
    const before = (await api('GET', '/me')).data.group.context_max_tokens;
    expect(before).toBeNull(); // opt-in
    expect((await api('PUT', '/group', { context_max_tokens: 999 })).status).toBe(400);
    expect(
      (await api('PUT', '/group', { context_max_tokens: 5000 }, { token: t.ida })).status,
    ).toBe(403);
    const baseline = (await api('POST', '/context', args)).data.budget;
    expect(baseline).toMatchObject({ max_tokens: null, shortened: 0 });

    const sentences = (n: number, what: string) =>
      Array.from({ length: n }, (_, i) => `Rule ${i} keeps the ${what} honest.`).join(' ');
    const groupDoc = (await api('GET', '/documents?organization_id=group')).data.find(
      (d: any) => d.kind === 'guidelines',
    );
    const general = (
      await api('POST', `/documents/${groupDoc.id}/sections`, {
        heading: 'Very long group rules',
        body: sentences(200, 'ledger'),
      })
    ).data.section;
    const feDoc = (
      await api('POST', '/documents', {
        scope_id: frontendScopeId,
        kind: 'guidelines',
        title: 'Frontend conventions',
      })
    ).data;
    const specific = (
      await api('POST', `/documents/${feDoc.id}/sections`, {
        heading: 'Long frontend rules',
        body: sentences(40, 'form'),
      })
    ).data.section;

    // Room for everything except the long group section.
    const budget = Math.max(1000, Math.ceil((baseline.tokens + 1000) / 100) * 100);
    expect((await api('PUT', '/group', { context_max_tokens: budget })).status).toBe(200);
    const ctx = (await call('get_context', args)).text;
    expect(ctx).toContain('shortened** to fit the context budget');
    expect(ctx).toContain('Rule 0 keeps the ledger honest. … _(');
    expect(ctx).toContain(`read_section s:${general.id.slice(0, 8)}`);
    expect(ctx).not.toContain('Rule 199 keeps the ledger honest.');
    expect(ctx).toContain('Rule 39 keeps the form honest.');
    // The budget plus review feedback, if any.
    expect(Math.ceil(ctx.length / 4)).toBeLessThanOrEqual(budget + 200);
    const rest = JSON.parse(
      (await call('read_section', { section_id: general.id.slice(0, 8) })).text,
    );
    expect(rest.body).toContain('Rule 199 keeps the ledger honest.');
    const rendered = (await api('POST', '/context', args)).data;
    expect(rendered.budget.max_tokens).toBe(budget);
    expect(rendered.budget.shortened).toBeGreaterThan(0);
    const flags = rendered.blocks
      .flatMap((b: any) => b.documents.flatMap((d: any) => d.sections))
      .filter((x: any) => [general.id, specific.id].includes(x.id))
      .map((x: any) => [x.heading, !!x.shortened]);
    expect(Object.fromEntries(flags)).toEqual({
      'Very long group rules': true,
      'Long frontend rules': false,
    });

    // With several organizations the group's budget applies, not the organization's.
    expect(
      (await api('PATCH', `/organizations/${o.logistics}`, { context_max_tokens: 999 })).status,
    ).toBe(400);
    expect(
      (await api('PATCH', `/organizations/${o.logistics}`, { context_max_tokens: null })).data
        .context_max_tokens,
    ).toBeNull();
    expect((await api('POST', '/context', args)).data.budget.max_tokens).toBe(budget);

    await api('PATCH', `/organizations/${o.logistics}`, { context_max_tokens: null });
    await api('PUT', '/group', { context_max_tokens: before });
    await removeSection(general.id);
    await removeSection(specific.id);
    await client.close();
  });

  it('ranks search hits near the searcher first, and narrows to the project or organization on request', async () => {
    const add = async (docId: string, heading: string) =>
      (
        await api('POST', `/documents/${docId}/sections`, {
          heading,
          body: 'Every quokka must be counted twice.',
        })
      ).data.section;
    const groupDoc = (await api('GET', '/documents?organization_id=group')).data.find(
      (d: any) => d.kind === 'guidelines',
    );
    const payDoc = (await api('GET', `/documents?organization_id=${o.payments}`)).data.find(
      (d: any) => d.kind === 'guidelines',
    );
    const orgDoc = (await api('GET', `/documents?organization_id=${o.logistics}`)).data.find(
      (d: any) => d.kind === 'guidelines',
    );
    const projDoc = (
      await api('POST', '/documents', {
        scope_id: frontendScopeId,
        kind: 'guidelines',
        title: 'Quokka handling',
      })
    ).data;
    const made = [
      await add(groupDoc.id, 'Group quokkas'),
      await add(payDoc.id, 'Payments quokkas'),
      await add(orgDoc.id, 'Logistics quokkas'),
      await add(projDoc.id, 'Portal quokkas'),
    ];
    const headings = async (query: string) =>
      (await api('GET', `/search?q=quokka${query}`)).data.map((h: any) => h.heading);

    const near = await headings(`&near_project_id=${projectId}`);
    expect(near.slice(0, 2)).toEqual(['Portal quokkas', 'Logistics quokkas']);
    expect([...near].sort()).toEqual([
      'Group quokkas',
      'Logistics quokkas',
      'Payments quokkas',
      'Portal quokkas',
    ]);
    expect((await headings(`&near_organization_id=${o.payments}`))[0]).toBe('Payments quokkas');
    expect(await headings(`&near_project_id=${projectId}&within=project`)).toEqual([
      'Portal quokkas',
    ]);
    expect(await headings(`&near_project_id=${projectId}&within=organization`)).toEqual([
      'Portal quokkas',
      'Logistics quokkas',
    ]);
    const hit = (
      await api('GET', `/search?q=quokka&near_organization_id=${o.payments}&within=organization`)
    ).data;
    expect(hit.map((h: any) => [h.heading, h.organization_id])).toEqual([
      ['Payments quokkas', o.payments],
    ]);
    expect((await api('GET', '/search?q=quokka&within=project')).status).toBe(400);
    expect((await api('GET', '/search?q=quokka&within=anywhere')).status).toBe(400);

    for (const x of made) await removeSection(x.id);
    await api('DELETE', `/documents/${projDoc.id}`);
  });

  it("uses the organization's budget while the group has one organization", async () => {
    const solo = await api('POST', '/groups', {
      name: 'Solo Shop',
      organization_name: 'Solo',
      admin_name: 'Sol',
    });
    expect(solo.status).toBe(201);
    const sol: Who = { token: solo.data.token };
    const me = (await api('GET', '/me', undefined, sol)).data;
    const org = me.organizations[0];
    expect(org.context_max_tokens).toBeNull();
    const doc = (
      await api('GET', `/documents?organization_id=${org.id}`, undefined, sol)
    ).data.find((d: any) => d.kind === 'guidelines');
    const long = Array.from({ length: 400 }, (_, i) => `Rule ${i} applies everywhere.`).join(' ');
    await api('POST', `/documents/${doc.id}/sections`, { heading: 'Everything', body: long }, sol);
    // The group's (hidden) budget doesn't count; the organization's does.
    await api('PUT', '/group', { context_max_tokens: 1000 }, sol);
    const full = { full: true };
    expect((await api('POST', '/context', full, sol)).data.budget).toMatchObject({
      max_tokens: null,
      shortened: 0,
    });
    await api('PATCH', `/organizations/${org.id}`, { context_max_tokens: 1000 }, sol);
    const ctx = (await api('POST', '/context', full, sol)).data;
    expect(ctx.budget).toMatchObject({ max_tokens: 1000, shortened: 1 });
    expect(ctx.markdown).toContain('Rule 0 applies everywhere. … _(');
    await api('PATCH', `/organizations/${org.id}`, { context_max_tokens: null }, sol);
    expect((await api('POST', '/context', full, sol)).data.budget).toMatchObject({
      max_tokens: null,
      shortened: 0,
    });
  });

  it('gives agents the endpoints and DTOs of attached API specs', async () => {
    const portal = (await api('GET', `/projects?organization_id=${o.logistics}`)).data.find(
      (p: any) => p.slug === 'customer-portal',
    );
    const gateway = (await api('GET', `/projects?organization_id=${o.payments}`)).data.find(
      (p: any) => p.slug === 'payment-gateway',
    );
    // Editors attach specs; viewers and agents can't.
    expect(
      (
        await api(
          'POST',
          `/projects/${portal.id}/apis`,
          { content: JSON.stringify(ORDER_API) },
          { token: t.anders },
        )
      ).status,
    ).toBe(403);
    expect(
      (await api('POST', `/projects/${portal.id}/apis`, { content: 'openapi: 3.0.0\ninfo: {}' }))
        .status,
    ).toBe(400);
    const added = await api('POST', `/projects/${portal.id}/apis`, {
      content: JSON.stringify(ORDER_API),
      filename: 'order-api.json',
    });
    expect(added.status).toBe(201);
    expect(added.data).toMatchObject({
      name: 'Order Service API',
      version: '1.4.0',
      endpoint_count: 5,
      schema_count: 9,
      source_format: 'json',
    });
    const billing = await api(
      'POST',
      `/projects/${gateway.id}/apis`,
      { name: 'Billing', content: BILLING_SWAGGER_YAML, filename: 'billing.yaml' },
      { token: t.ida },
    );
    expect(billing.data).toMatchObject({
      name: 'Billing',
      spec_version: 'Swagger 2.0',
      source_format: 'yaml',
    });
    expect((await api('GET', `/projects/${portal.id}`)).data.apis).toHaveLength(1);

    // The agent sees the API in its context and reads it with get_api.
    const jonas = await mcp(t.jonas);
    const ctx = await jonas.call('get_context', { remote_url: SSH_REMOTE });
    expect(ctx.text).toContain('## APIs');
    expect(ctx.text).toContain(
      '- **Order Service API** 1.4.0 (OpenAPI 3.0.3, 5 endpoints, 9 schemas): `get_api project="logistics/customer-portal"`',
    );
    expect(ctx.text).not.toContain('Billing'); // Payments is private to Logistics
    const overview = await jonas.call('get_api', { remote_url: HTTPS_REMOTE });
    expect(overview.text).toContain(
      '- `POST /orders` — Create an order (body: CreateOrderRequest) → 201 OrderDto',
    );
    const endpoint = await jonas.call('get_api', {
      project: 'customer-portal',
      endpoint: 'post /orders',
    });
    expect(endpoint.text).toContain('interface CreateOrderRequest {');
    expect(endpoint.text).toContain('interface Money {');
    const schema = await jonas.call('get_api', {
      project: 'customer-portal',
      schema: 'OrderStatus',
    });
    expect(schema.text).toContain('type OrderStatus = ');
    expect((await jonas.call('get_api', { project: 'payments/payment-gateway' })).isError).toBe(
      true,
    );
    await jonas.client.close();

    // Payments reads Logistics, so its agent sees the portal's API as a related project's.
    const lars = await mcp(t.lars);
    const larsCtx = await lars.call('get_context', { project: 'payment-gateway' });
    expect(larsCtx.text).toContain(
      '- **Billing** 2.1 (Swagger 2.0, 2 endpoints, 2 schemas): `get_api project="payments/payment-gateway" api="Billing"`',
    );
    expect(larsCtx.text).toContain('Customer Portal: **Order Service API**');
    await lars.client.close();

    // The UI preview is the same text the agent gets.
    const preview = await api('GET', `/apis/${added.data.id}/text?endpoint=getOrder`);
    expect(preview.data.text).toContain('## `GET /orders/{orderId}`  (getOrder)');
    const detail = await api('GET', `/apis/${added.data.id}`);
    expect(detail.data.operations[0]).toMatchObject({ key: 'GET /orders', tags: ['Orders'] });
    expect(detail.data.can_edit).toBe(true);

    // From a URL: fetched on add and on refresh; a failed refresh keeps the last good version.
    let served: string | null = BILLING_SWAGGER_YAML;
    const http = createServer((req, res) => {
      if (served === null) {
        res.statusCode = 503;
        res.end('down');
        return;
      }
      res.setHeader('content-type', 'application/yaml');
      res.end(served);
    });
    await new Promise<void>((r) => {
      http.listen(0, '127.0.0.1', () => {
        r();
      });
    });
    const url = `http://127.0.0.1:${(http.address() as { port: number }).port}/swagger.yaml`;
    const fromUrl = await api('POST', `/projects/${portal.id}/apis`, {
      name: 'Billing mirror',
      url,
    });
    expect(fromUrl.status).toBe(201);
    expect(fromUrl.data).toMatchObject({ source_url: url, endpoint_count: 2, fetch_error: null });
    expect(fromUrl.data.fetched_at).toBeTruthy();
    served = BILLING_SWAGGER_YAML.replace(
      'definitions:',
      `  /invoices/{invoiceNo}/pdf:
    get:
      operationId: getInvoicePdf
      responses:
        "200":
          description: PDF
definitions:`,
    );
    expect((await api('POST', `/apis/${fromUrl.data.id}/refresh`)).data.endpoint_count).toBe(3);
    served = null;
    const failed = await api('POST', `/apis/${fromUrl.data.id}/refresh`);
    expect(failed.status).toBe(200);
    expect(failed.data.fetch_error).toContain('503');
    expect(failed.data.endpoint_count).toBe(3);
    http.close();
    expect(
      (await api('POST', `/projects/${portal.id}/apis`, { url: 'file:///etc/passwd' })).status,
    ).toBe(400);
    // Two APIs on one project: agents pick one by name.
    const jonas2 = await mcp(t.jonas);
    expect((await jonas2.call('get_api', { project: 'customer-portal' })).text).toContain(
      'has 2 APIs',
    );
    expect(
      (
        await jonas2.call('get_api', {
          project: 'customer-portal',
          api: 'billing mirror',
          endpoint: 'getInvoicePdf',
        })
      ).text,
    ).toContain('getInvoicePdf');
    await jonas2.client.close();
    expect((await api('DELETE', `/apis/${fromUrl.data.id}`)).status).toBe(204);
  });

  it('loads the project and document pages in two round trips after access', async () => {
    const list = (await api('GET', '/projects')).data as { id: string; slug: string }[];
    const portal = list.find((p) => p.slug === 'customer-portal')!;
    const page = (await api('GET', `/projects/${portal.id}`)).data;
    expect(page.scopes.length).toBeGreaterThan(0);
    expect(page.documents.length).toBeGreaterThan(0);
    const doc = page.documents.find((d: any) => d.kind === 'guidelines');
    for (const path of [
      `/projects/${portal.id}`,
      '/projects/customer-portal',
      `/documents/${doc.id}`,
      `/documents?project_id=${portal.id}`,
    ]) {
      await api('GET', path); // warm up: last_used_at is written once a minute at most
      const sent = await queriesSent(async () => {
        expect((await api('GET', path)).status).toBe(200);
      });
      // Access; the project or document (or the level); everything else; the commit.
      expect([path, sent.length]).toEqual([path, 4]);
    }
  });

  it("shows which stacks the organization's projects share, and which no scope covers", async () => {
    const made: string[] = [];
    for (const slug of ['vue-one', 'vue-two']) {
      const p = await api('POST', '/projects', { organization_id: o.logistics, name: slug, slug });
      made.push(p.data.id);
      await api('POST', `/projects/${p.data.id}/repositories`, {
        remote_url: `https://github.com/acme/${slug}.git`,
      });
    }
    const { client, call } = await mcp(t.jonas);
    for (const slug of ['vue-one', 'vue-two'])
      await call('get_context', {
        remote_url: `https://github.com/acme/${slug}.git`,
        path: '.',
        manifests: [{ path: 'package.json', dependencies: ['vue'] }],
      });
    const listed = JSON.parse((await call('list_scopes', { project: 'logistics/vue-one' })).text);
    expect(listed.stacks_in_organization).toContainEqual({
      stack: 'vue',
      projects: ['vue-one', 'vue-two'],
      scopes: [],
    });
    expect(listed.next).toContain('No organization scope covers');
    expect(listed.next).toContain('vue (2 projects)');
    expect(listed.next).toContain('create_scope with level "organization"');

    // Once an organization scope covers it, there is nothing to suggest for vue.
    const vue = await api('POST', '/scopes', {
      organization_id: o.logistics,
      name: 'Vue apps',
      stacks: ['vue'],
    });
    const after = JSON.parse((await call('list_scopes', { project: 'logistics/vue-one' })).text);
    expect(after.stacks_in_organization).toContainEqual(
      expect.objectContaining({ stack: 'vue', scopes: ['vue-apps'] }),
    );
    expect(after.next ?? '').not.toContain('vue (');
    await client.close();
    await api('DELETE', `/scopes/${vue.data.id}`);
    for (const id of made) await api('DELETE', `/projects/${id}`);
  });

  it('resolves the same slug per organization', async () => {
    await api('POST', '/projects', { organization_id: o.logistics, name: 'API', slug: 'api' });
    await api('POST', '/projects', {
      organization_id: o.payments,
      name: 'API',
      slug: 'api',
      purpose: 'Payments API',
    });
    const lars = await mcp(t.lars);
    expect((await lars.call('get_context', { project: 'api' })).text).toContain('Payments API');
    await lars.client.close();
    // A group admin reads both, so a bare slug is ambiguous for them.
    const r = await api('POST', '/context', { project: 'api' });
    expect(r.status).toBe(400);
    expect(r.data.message).toContain('logistics/api');
  });

  it('enforces locked / propose / open per section, and agents only in their own organization', async () => {
    const orgDocs = await api('GET', `/documents?organization_id=${o.logistics}`);
    const locked = (await api('GET', `/documents/${orgDocs.data[0].id}`)).data.sections[0];
    const proposeSection = (await api('GET', `/documents/${orgDocs.data[1].id}`)).data.sections[0];
    const { client, call } = await mcp(t.jonas);
    expect(
      (await call('update_section', { section_id: locked.id.slice(0, 8), body: 'x', reason: 'x' }))
        .text,
    ).toContain('locked');
    expect(
      (
        await call('update_section', {
          section_id: proposeSection.id,
          body: 'Customer = paying account.',
          reason: 'x',
        })
      ).text,
    ).toContain('Proposed for review');
    await api('PATCH', `/sections/${proposeSection.id}`, { mode: 'open' });
    expect(
      (
        await call('update_section', {
          section_id: proposeSection.id,
          body: 'Customer = paying account.',
          reason: 'x',
        })
      ).text,
    ).toContain('Applied');
    expect(
      (await api('PATCH', `/sections/${proposeSection.id}`, { mode: 'locked' }, { token: t.jonas }))
        .status,
    ).toBe(403);
    // Group-wide content: agents may propose (mode decides), viewers may not.
    const groupGuidelines = (await api('GET', '/documents?organization_id=group')).data.find(
      (d: any) => d.kind === 'guidelines',
    );
    expect(
      (
        await call('add_section', {
          document_id: groupGuidelines.id,
          heading: 'Idea',
          body: 'x',
          reason: 'y',
        })
      ).text,
    ).toContain('Proposed');
    expect(
      (
        await api(
          'POST',
          `/documents/${groupGuidelines.id}/sections`,
          { heading: 'x' },
          { token: t.anders },
        )
      ).status,
    ).toBe(403);
    await client.close();
  });

  it('detects concurrent edits and restores versions', async () => {
    const docs = await api('GET', `/documents?organization_id=${o.logistics}`);
    const s = (await api('GET', `/documents/${docs.data[1].id}`)).data.sections[0];
    const stale = await api('PATCH', `/sections/${s.id}`, {
      body: 'x',
      expected_version: s.version - 1,
    });
    expect(stale.status).toBe(409);
    const r = await api('POST', `/sections/${s.id}/revert`, { version: 1 });
    expect(r.data.body).toContain('Define the terms');
  });

  it('links projects and terms across the group', async () => {
    await api('POST', '/projects', {
      organization_id: o.logistics,
      name: 'Billing Service',
      purpose: 'Charges through [[payments/payment-gateway]].',
    });
    const glossary = await api('POST', '/documents', { kind: 'glossary', title: 'Group glossary' });
    await api('POST', `/documents/${glossary.data.id}/sections`, {
      heading: 'Order',
      body: 'A confirmed purchase.',
    });
    const local = await api('POST', '/documents', {
      organization_id: o.payments,
      kind: 'glossary',
      title: 'Glossary',
    });
    await api('POST', `/documents/${local.data.id}/sections`, {
      heading: 'Order',
      body: 'In Payments: a charge request.',
    });

    const g = await api('GET', '/graph');
    const label = (id: string) => g.data.nodes.find((n: any) => n.id === id)?.label;
    const edges = g.data.edges
      .filter((e: any) => e.kind === 'link')
      .map((e: any) => `${label(e.source)} -> ${label(e.target)}`)
      .sort();
    expect(edges).toEqual([
      'Billing Service -> Payment Gateway',
      'Customer Portal -> Billing Service',
      'Customer Portal -> Order',
      'Customer Portal -> Payment Gateway',
      'Payment Gateway -> Customer Portal',
    ]);
    // [[term:Order]] from Logistics resolves to the group term, not Payments' local one.
    const order = g.data.edges.find(
      (e: any) => label(e.source) === 'Customer Portal' && label(e.target) === 'Order',
    );
    expect(g.data.nodes.find((n: any) => n.id === order.target).organization_id).toBeNull();
    const nav = await api(
      'GET',
      `/links/resolve?target=${encodeURIComponent('term:Order')}&from_organization=${o.payments}`,
    );
    expect(nav.data.heading).toBe('Order');
    expect((await api('GET', `/documents/${nav.data.document_id}`)).data.organization_id).toBe(
      o.payments,
    );
  });

  it('renames slugs throughout, keeping the old ones as aliases', async () => {
    const treasury = (
      await api('POST', '/organizations', { name: 'Acme Treasury', slug: 'treasury' })
    ).data.id;
    const ledger = (
      await api('POST', '/projects', {
        organization_id: treasury,
        name: 'General Ledger',
        slug: 'ledger',
      })
    ).data;
    expect(ledger.slug).toBe('ledger');
    const mk = async (body: object) => (await api('POST', '/members', body)).data.token as string;
    const tove = await mk({
      name: 'Tove',
      kind: 'human',
      organization_id: treasury,
      role: 'editor',
    });
    const bot = await mk({ name: 'Treasury bot', kind: 'agent', organization_id: treasury });
    const section = async (level: object, title: string, body: string) => {
      const doc = (await api('POST', '/documents', { ...level, kind: 'reference', title })).data;
      return (await api('POST', `/documents/${doc.id}/sections`, { heading: title, body })).data
        .section;
    };
    const own = await section(
      { organization_id: treasury },
      'Notes',
      'Post to [[ledger]], see [[General Ledger|the books]] and `[[ledger]]`.',
    );
    const shared = await section(
      {},
      'Group notes',
      'Treasury keeps [[treasury/ledger#Auth|its ledger]].',
    );

    // The preview says what changes and what can't, and changes nothing.
    const preview = await api(
      'POST',
      `/projects/${ledger.id}/rename`,
      { slug: 'books', dry_run: true },
      { token: tove },
    );
    expect(preview.status).toBe(200);
    expect(preview.data).toMatchObject({
      from: 'ledger',
      to: 'books',
      applied: false,
      alias_of: null,
    });
    expect(preview.data.rewrite.map((r: any) => [r.heading, r.links])).toEqual([['Notes', 1]]);
    expect(preview.data.cannot_edit.map((r: any) => r.heading)).toEqual(['Group notes']);
    expect((await api('GET', `/projects/${ledger.id}`)).data.slug).toBe('ledger');

    const done = await api(
      'POST',
      `/projects/${ledger.id}/rename`,
      { slug: 'books' },
      { token: tove },
    );
    expect(done.data.applied).toBe(true);
    expect((await api('GET', `/sections/${own.id}`)).data.body).toBe(
      'Post to [[books]], see [[General Ledger|the books]] and `[[ledger]]`.',
    );
    expect((await api('GET', `/sections/${own.id}/versions`)).data[0].note).toBe(
      'Renamed ledger to books',
    );
    expect((await api('GET', `/sections/${shared.id}`)).data.body).toContain(
      '[[treasury/ledger#Auth|its ledger]]',
    );
    expect(
      (await api('GET', `/projects/${ledger.id}`)).data.aliases.map((x: any) => x.old_slug),
    ).toEqual(['ledger']);

    // The old slug still works for links, people and agents, and agents are told to update it.
    const g = await api('GET', '/graph');
    expect(
      g.data.edges.some((e: any) => e.source === 'group' && e.target === `project:${ledger.id}`),
    ).toBe(true);
    expect((await api('GET', '/projects/treasury%2Fledger')).data.id).toBe(ledger.id);
    const { client, call } = await mcp(bot);
    const ctx = await call('get_context', { project: 'treasury/ledger' });
    expect(ctx.text).toContain(
      '`treasury/ledger` is an old slug of this project.** Use `treasury/books`',
    );

    // Renaming the organization rewrites org/… links.
    await api('POST', `/organizations/${treasury}/rename`, { slug: 'vault' });
    expect((await api('GET', `/sections/${shared.id}`)).data.body).toBe(
      'Treasury keeps [[vault/ledger#Auth|its ledger]].',
    );
    expect((await call('get_context', { project: 'treasury/books' })).isError).toBe(false);

    // Reusing an old slug is refused until the caller says to take it over.
    const reuse = await api('POST', '/projects', { organization_id: treasury, name: 'Ledger' });
    expect(reuse.status).toBe(409);
    expect(reuse.data.alias_of).toMatchObject({ id: ledger.id, slug: 'books' });
    const taken = await api('POST', '/projects', {
      organization_id: treasury,
      name: 'Ledger',
      take_alias: true,
    });
    expect(taken.status).toBe(201);
    expect((await api('GET', '/projects/vault%2Fledger')).data.id).toBe(taken.data.id);
    expect((await api('GET', `/projects/${ledger.id}`)).data.aliases).toEqual([]);

    // Scopes: a PATCH keeps an alias too, and get_context accepts the old slug.
    const scope = (await api('POST', '/scopes', { project_id: ledger.id, name: 'UI', slug: 'ui' }))
      .data;
    await api('PATCH', `/scopes/${scope.id}`, { slug: 'frontend' }, { token: tove });
    const scoped = await call('get_context', { project: 'vault/books', scopes: ['ui'] });
    expect(scoped.text).toContain('requested explicitly by its old slug "ui"; use "frontend"');
    const alias = (await api('GET', `/scopes/${scope.id}`)).data.aliases[0];
    expect((await api('DELETE', `/aliases/${alias.id}`, undefined, { token: tove })).status).toBe(
      204,
    );
    expect(
      (await call('get_context', { project: 'vault/books', scopes: ['ui'] })).text,
    ).not.toContain('old slug "ui"');
    await client.close();
  });

  it('isolates groups from each other with row-level security', async () => {
    const g2 = await api('POST', '/groups', {
      name: 'Other Corp',
      organization_name: 'Other',
      admin_name: 'Olga',
    });
    expect(g2.status).toBe(201);
    const olga: Who = { token: g2.data.token };
    expect((await api('POST', '/groups', { name: 'x', organization_name: 'y' }, olga)).status).toBe(
      403,
    );
    // The same repository can exist in another group.
    const p2 = await api(
      'POST',
      '/projects',
      { name: 'Customer Portal', remote_url: HTTPS_REMOTE },
      olga,
    );
    expect(p2.status).toBe(201);
    expect((await api('GET', `/projects/${projectId}`, undefined, olga)).status).toBe(404);
    expect((await api('GET', '/projects', undefined, olga)).data.map((p: any) => p.id)).toEqual([
      p2.data.id,
    ]);
    expect((await api('GET', '/search?q=undoable', undefined, olga)).data).toEqual([]);
    expect((await api('GET', '/me', undefined, { ...olga, group: 'acme-group' })).status).toBe(403);
    // The server admin can switch between groups.
    expect(
      (await api('GET', '/projects', undefined, { token: ADMIN, group: g2.data.group.slug })).data
        .length,
    ).toBe(1);

    // Straight at the database: a transaction scoped to one group cannot see the other's rows,
    // and a connection with no group sees nothing.
    const count = (groupId: string | null) =>
      withScope(
        pool,
        { groupId },
        async (c) =>
          (await c.query<{ n: number }>('SELECT count(*)::int AS n FROM projects')).rows[0].n,
      );
    expect(await count(g2.data.group.id)).toBe(1);
    expect(await count(null)).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM sections')).rows[0].n).toBe(0);
    // Writing into another group is refused too.
    await expect(
      withScope(pool, { groupId: g2.data.group.id }, (c) =>
        c
          .query("UPDATE projects SET name = 'hijacked' WHERE id = $1 RETURNING id", [projectId])
          .then((r) => r.rowCount),
      ),
    ).resolves.toBe(0);
  });

  it('points out the old mapping when a repository is registered under a new remote', async () => {
    const { client, call } = await mcp(t.jonas);
    const moved = await call('register_repository', {
      project: 'customer-portal',
      remote_url: 'https://github.com/acme-moved/customer-portal.git',
    });
    expect(moved.isError).toBe(false);
    expect(moved.text).toContain('also mapped to `azure:acme/platform/customer-portal`');
    const other = await call('register_repository', {
      project: 'customer-portal',
      remote_url: 'https://github.com/acme/portal-docs.git',
    });
    expect(other.text).not.toContain('also mapped');
    await client.close();
    const repos = (await api('GET', `/projects/${projectId}`)).data.repositories;
    for (const r of repos.filter((r: any) => r.remote_key.startsWith('github.com/')))
      await api('DELETE', `/repositories/${r.id}`);
  });

  it('counts agent reads and writes per organization and section', async () => {
    const activity = async (period = '7d') =>
      (await api('GET', `/organizations/${o.logistics}/activity?period=${period}`)).data;
    const before = await activity();
    expect(before.days).toHaveLength(7);
    expect(before.reads.daily).toHaveLength(7);

    // Other organizations' agents don't count toward Logistics.
    const lars = await mcp(t.lars);
    await lars.call('get_context', { project: 'payments/payment-gateway' });
    await lars.client.close();
    const { client, call } = await mcp(t.jonas);
    const args = { remote_url: SSH_REMOTE, path: 'frontend/src/app.ts' };
    const ctx = await call('get_context', args);
    await call('get_context', args);
    const sid = /\[s:([0-9a-f]{8}) · (?:open|propose)\]/.exec(ctx.text)![1];
    const read = JSON.parse((await call('read_section', { section_id: sid })).text);
    const docBefore = (await api('GET', `/documents/${read.document_id}`)).data.sections.find(
      (s: any) => s.id === read.id,
    ).activity;
    await call('read_section', { section_id: sid });
    expect(
      (
        await call('update_section', {
          section_id: sid,
          body: `${read.body}\n\nOne more line.`,
          reason: 'Test',
        })
      ).isError,
    ).toBe(false);
    await client.close();
    // Agent mode and people browsing don't count.
    await api(
      'POST',
      '/agent/tool',
      { name: 'get_context', args },
      { token: ADMIN, org: o.logistics, agent: true },
    );
    await api('GET', `/documents/${read.document_id}`);

    const after = await activity();
    expect(after.reads.count).toBe(before.reads.count + 4);
    expect(after.writes.count).toBe(before.writes.count + 1);
    expect(after.reads.daily.at(-1)).toBeGreaterThanOrEqual(4);
    expect(after.reads.previous).toBe(0);
    expect(after.most_read_projects[0]).toMatchObject({ slug: 'customer-portal' });
    expect(after.most_read_documents.length).toBeGreaterThan(0);
    expect(after.most_written_documents.map((d: any) => d.id)).toContain(read.document_id);
    expect(after.top_writers[0]).toMatchObject({ name: 'Agent Jonas' });
    const all = await activity('all');
    expect(all.reads.previous).toBeNull();
    expect(all.days).toHaveLength(53 * 7);
    expect((await api('GET', `/organizations/${o.logistics}/activity?period=year`)).status).toBe(
      400,
    );
    expect(
      (await api('GET', `/organizations/${o.logistics}/activity`, undefined, { token: t.ida }))
        .status,
    ).toBe(200);

    const section = (await api('GET', `/documents/${read.document_id}`)).data.sections.find(
      (s: any) => s.id === read.id,
    ).activity;
    expect(section.reads).toBe(docBefore.reads + 1);
    expect(section.week).toBe(docBefore.week + 1);
    expect(section.last_read_at).not.toBeNull();
    expect(section.daily).toHaveLength(28);

    // Row-level security keeps the log inside the group.
    const other = (await pool.query("SELECT id FROM groups WHERE slug <> 'acme-group' LIMIT 1"))
      .rows[0].id;
    for (const table of ['agent_requests', 'section_reads']) {
      const count = (groupId: string | null) =>
        withScope(
          pool,
          { groupId },
          async (c) =>
            (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n,
        );
      expect(await count(other)).toBe(0);
      expect(await count(null)).toBe(0);
    }
  });

  it('loads the activity overview in one round trip after access', async () => {
    const path = `/organizations/${o.logistics}/activity?period=30d`;
    await api('GET', path); // warm up: last_used_at is written once a minute at most
    for (const period of ['7d', '30d', 'all']) {
      const sent = await queriesSent(async () => {
        const res = await api('GET', `/organizations/${o.logistics}/activity?period=${period}`);
        expect(res.status).toBe(200);
        expect(res.data.reads.count).toBeGreaterThan(0);
      });
      // Access; the whole overview; the commit.
      expect(sent).toHaveLength(3);
    }
  });

  it('counts section reads in one pass, the same as counting each number on its own', async () => {
    // The query before it counted in one pass, kept here to compare against.
    const separately = (from: string) => `SELECT s.id AS section_id,
            (SELECT count(*)::int FROM section_reads r WHERE r.section_id = s.id) AS reads,
            (SELECT max(created_at) FROM section_reads r WHERE r.section_id = s.id) AS last_read_at,
            ARRAY(SELECT count(r.request_id)::int
                    FROM generate_series(current_date - 27, current_date, interval '1 day') g
                    LEFT JOIN section_reads r ON r.section_id = s.id AND r.created_at >= g AND r.created_at < g + interval '1 day'
                   GROUP BY g ORDER BY g) AS daily,
            (SELECT count(*)::int FROM section_reads r WHERE r.section_id = s.id AND r.created_at >= current_date - 6) AS week,
            (SELECT count(*)::int FROM section_reads r WHERE r.section_id = s.id
                AND r.created_at >= current_date - 13 AND r.created_at < current_date - 6) AS previous_week
       FROM ${from}`;
    const rollback = new Error('roll back');
    await withScope(pool, { groupId: null, bypass: true }, async (c) => {
      // Days are the database's dates, so try a time zone far from UTC too.
      await c.query(`SET LOCAL timezone = 'Pacific/Auckland'`);
      const sections = (
        await c.query<{ id: string; group_id: string; document_id: string }>(
          'SELECT id, group_id, document_id FROM sections ORDER BY created_at LIMIT 3',
        )
      ).rows;
      const ids = sections.map((s) => s.id);
      const from = 'unnest($1::uuid[]) AS s(id)';
      const reads = async () => {
        const { rows } = await c.query(sectionActivitySql(from), [ids]);
        return ids.map((id) => rows.find((r: any) => r.section_id === id).reads as number);
      };
      const earlier = await reads();
      const at = [
        'now()',
        `now() - interval '3 hours'`,
        'current_date::timestamptz',
        `current_date::timestamptz - interval '1 second'`,
        '(current_date - 6)::timestamptz',
        `(current_date - 6)::timestamptz - interval '1 second'`,
        '(current_date - 13)::timestamptz',
        `(current_date - 13)::timestamptz - interval '1 second'`,
        '(current_date - 27)::timestamptz',
        `(current_date - 27)::timestamptz - interval '1 second'`,
        `now() - interval '40 days'`,
        `now() + interval '1 day'`,
      ];
      // The first section gets every read, the second every other one, the third none.
      for (const [i, when] of at.entries()) {
        for (const s of sections.slice(0, i % 2 ? 1 : 2)) {
          await c.query(
            `WITH r AS (INSERT INTO agent_requests (group_id, tool, kind, created_at)
                        VALUES ($1, 'read_section', 'read', ${when}) RETURNING id, created_at)
             INSERT INTO section_reads (request_id, group_id, section_id, document_id, created_at)
             SELECT id, $1, $2, $3, created_at FROM r`,
            [s.group_id, s.id, s.document_id],
          );
        }
      }
      const byId = (rows: { section_id: string }[]) =>
        [...rows].sort((a, b) => a.section_id.localeCompare(b.section_id));
      const before = byId((await c.query(separately(from), [ids])).rows);
      const after = byId((await c.query(sectionActivitySql(from), [ids])).rows);
      expect(after).toEqual(before);
      expect((await reads()).map((n, i) => n - earlier[i])).toEqual([12, 6, 0]);
      expect(after.some((r: any) => r.week > 0 && r.previous_week > 0)).toBe(true);
      throw rollback;
    }).catch((e: unknown) => {
      if (e !== rollback) throw e;
    });
  });

  it('compresses large answers, answers 304 to a repeated GET, and leaves MCP alone', async () => {
    const get = (encoding: string, extra: Record<string, string> = {}) =>
      fetch(`${base}/api/graph`, {
        headers: { authorization: `Bearer ${ADMIN}`, 'accept-encoding': encoding, ...extra },
      });
    const plain = await get('identity');
    expect(plain.headers.get('content-encoding')).toBeNull();
    const body = await plain.text();
    expect(body.length).toBeGreaterThan(1024);
    for (const encoding of ['br', 'gzip']) {
      const res = await get(encoding);
      expect(res.headers.get('content-encoding')).toBe(encoding);
      expect(await res.text()).toBe(body); // fetch decompresses it again
    }

    const etag = plain.headers.get('etag');
    expect(etag).toMatch(/^W\//);
    const again = await get('br', { 'if-none-match': etag! });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');

    // Small answers go as they are.
    const small = await fetch(`${base}/api/health`, { headers: { 'accept-encoding': 'br' } });
    expect(small.headers.get('content-encoding')).toBeNull();

    // MCP streams its own answer, uncompressed, and the SDK client still works.
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${t.jonas}`,
        'accept-encoding': 'br, gzip',
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'raw', version: '1' },
        },
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(await res.text()).toContain('serverInfo');
    const { client, call } = await mcp(t.jonas);
    expect((await call('list_projects', {})).isError).toBe(false);
    await client.close();
  });

  it('warns about documents agents stopped requesting, and hides disabled ones from agents', async () => {
    const doc = (
      await api('POST', '/documents', {
        organization_id: o.logistics,
        kind: 'reference',
        title: 'Pallet runbook',
      })
    ).data;
    await api('POST', `/documents/${doc.id}/sections`, {
      heading: 'Stacking pallets',
      body: 'Never stack zxqvpallet crates above two.',
      mode: 'open',
    });
    const fresh = (
      await api('POST', '/documents', {
        organization_id: o.logistics,
        kind: 'reference',
        title: 'New runbook',
      })
    ).data;
    const listed = async () => (await api('GET', `/documents?organization_id=${o.logistics}`)).data;
    expect((await listed()).find((d: any) => d.id === doc.id).staleness).toBeNull();

    // Pretend the document, and tracking, started 40 days ago, and nobody has read it since.
    await withScope(pool, { groupId: null, bypass: true }, async (c) => {
      await c.query("UPDATE documents SET created_at = now() - interval '40 days' WHERE id = $1", [
        doc.id,
      ]);
      await c.query(
        `UPDATE agent_requests SET created_at = now() - interval '40 days'
                      WHERE id = (SELECT min(id) FROM agent_requests WHERE organization_id = $1)`,
        [o.logistics],
      );
    });
    expect((await api('GET', `/documents/${doc.id}`)).data.staleness).toBe('month');
    expect((await listed()).find((d: any) => d.id === fresh.id).staleness).toBeNull();
    const stale = async (period: string) =>
      (
        await api('GET', `/organizations/${o.logistics}/activity?period=${period}`)
      ).data.stale_documents.map((d: any) => d.id);
    expect(await stale('30d')).toContain(doc.id);
    expect(await stale('7d')).toContain(doc.id);
    expect(await stale('30d')).not.toContain(fresh.id);

    const { client, call } = await mcp(t.jonas);
    const args = { remote_url: SSH_REMOTE, path: 'frontend/src/app.ts' };
    expect((await call('get_context', args)).text).toContain('Stacking pallets');

    // Disabled: people still see it, agents don't.
    expect(
      (await api('PATCH', `/documents/${doc.id}`, { disabled: true }, { token: t.anders })).status,
    ).toBe(403);
    expect(
      (await api('PATCH', `/documents/${doc.id}`, { disabled: true })).data.disabled_at,
    ).not.toBeNull();
    const disabled = (await api('GET', `/documents/${doc.id}`)).data;
    expect(disabled).toMatchObject({ staleness: null });
    expect(disabled.disabled_at).not.toBeNull();
    expect((await call('get_context', args)).text).not.toContain('Stacking pallets');
    const sid = disabled.sections[0].id.slice(0, 8);
    const blocked = await call('read_section', { section_id: sid });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain('disabled');
    expect(
      (await call('update_section', { section_id: sid, body: 'x', reason: 'x' })).isError,
    ).toBe(true);
    expect((await call('search', { query: 'zxqvpallet' })).text).toBe('[]');
    expect((await api('GET', '/search?q=zxqvpallet')).data.length).toBe(1);
    expect(
      (
        await api('GET', `/documents?organization_id=${o.logistics}`, undefined, {
          token: ADMIN,
          org: o.logistics,
          agent: true,
        })
      ).data.map((d: any) => d.id),
    ).not.toContain(doc.id);
    expect(await stale('30d')).not.toContain(doc.id);
    const exported = (await api('GET', `/export?organization_id=${o.logistics}`)).data;
    expect(
      exported.documents.find((d: any) => d.title === 'Pallet runbook').disabled_at,
    ).not.toBeNull();

    // Enabled again, agents get it back.
    await api('PATCH', `/documents/${doc.id}`, { disabled: false });
    expect((await call('get_context', args)).text).toContain('Stacking pallets');
    await client.close();
    await api('DELETE', `/documents/${doc.id}`);
    await api('DELETE', `/documents/${fresh.id}`);
  });

  it('runs a pull-request style review between a person and an agent', async () => {
    const jonas = await mcp(t.jonas);
    const proposed = await jonas.call('propose_learning', {
      heading: "Dates are shown in the user's time zone",
      body: 'Format every date with `formatLocal()`.\nNever show UTC to customers.\nStore dates in UTC.',
      rationale: 'User saw UTC times in the booking list.',
      remote_url: HTTPS_REMOTE,
      path: 'frontend/src/app/booking/list.ts',
    });
    const p = (await api('GET', '/proposals?status=pending')).data.find((x: any) =>
      x.heading.startsWith('Dates are shown'),
    );
    expect(p.revision).toBe(1);
    expect(p.awaiting).toBe('review');
    // Agents get the short id back and can use it in every review tool.
    const short = /\(proposal ([0-9a-f]{8})\)/.exec(proposed.text)![1];
    expect(p.id.startsWith(short)).toBe(true);

    // A reviewer comments on line 2 with a suggestion, and starts a general thread.
    const line = await api('POST', `/proposals/${p.id}/comments`, {
      body: 'Customers in Norway see this too; be explicit.',
      line_start: 2,
      line_end: 2,
      suggestion: 'Never show UTC to customers, wherever they are.',
    });
    expect(line.status).toBe(201);
    expect(line.data.anchor).toBe('Never show UTC to customers.');
    const general = await api('POST', `/proposals/${p.id}/comments`, {
      body: 'Which helper formats durations?',
    });
    expect(general.data.line_start).toBeNull();
    expect(
      (await api('POST', `/proposals/${p.id}/comments`, { body: 'x', line_start: 9, line_end: 9 }))
        .data.message,
    ).toContain('between 1 and 3');
    // Viewers can't comment; agents of another organization can't either.
    expect(
      (await api('POST', `/proposals/${p.id}/comments`, { body: 'x' }, { token: t.anders })).status,
    ).toBe(403);
    const changes = await api('POST', `/proposals/${p.id}/request-changes`, {
      note: 'Please answer the question.',
    });
    expect(changes.data.status).toBe('changes_requested');
    expect((await api('GET', `/proposals/${p.id}`)).data.awaiting).toBe('author');

    // The agent learns about it from get_context, reads the review and answers.
    const ctx = await jonas.call('get_context', { remote_url: HTTPS_REMOTE });
    expect(ctx.text).toContain('## Review feedback waiting on you');
    expect(ctx.text).toContain(p.id);
    const reviewText = (await jonas.call('get_review', { proposal_id: short })).text;
    expect(reviewText).toContain('  2 | Never show UTC to customers.');
    expect(reviewText).toContain(
      'Last verdict: changes requested by Admin: "Please answer the question."',
    );
    const suggestionId = /apply_suggestion comment_id=([0-9a-f-]{36})/.exec(reviewText)![1];
    const reply = await jonas.call('reply_to_review', {
      proposal_id: short,
      thread_id: general.data.id,
      body: '`formatDuration()` in the same file.',
      resolve: true,
    });
    expect(reply.text).toContain('resolved');
    expect((await jonas.call('apply_suggestion', { comment_id: suggestionId })).text).toContain(
      'revision 2',
    );
    const unknown = await jonas.call('revise_proposal', {
      proposal_id: '00000000',
      note: 'x',
      body: 'x',
    });
    expect(unknown).toEqual({ text: 'not_found: Proposal not found', isError: true });
    const rev = await jonas.call('revise_proposal', {
      proposal_id: short,
      note: 'Mention durations',
      body: 'Format every date with `formatLocal()` and durations with `formatDuration()`.\nNever show UTC to customers, wherever they are.\nStore dates in UTC.',
    });
    expect(rev.text).toContain('revision 3');
    expect(rev.text).toContain('pending');
    const mine = JSON.parse((await jonas.call('list_my_proposals', {})).text);
    expect(mine.find((x: any) => x.id === p.id).next_move).toBe('reviewers');
    expect((await jonas.call('get_context', { remote_url: HTTPS_REMOTE })).text).not.toContain(
      'waiting on you',
    );

    // The reviewer sees the whole history.
    const r = (await api('GET', `/proposals/${p.id}/review`)).data;
    expect(r.revisions.map((x: any) => x.revision)).toEqual([1, 2, 3]);
    expect(r.events.map((e: any) => e.kind)).toEqual([
      'proposed',
      'changes_requested',
      'revised',
      'revised',
    ]);
    expect(r.threads.every((th: any) => th.resolved_at)).toBe(true);
    const lineThread = r.threads.find((th: any) => th.line_start !== null);
    expect(lineThread.comments[0].applied_at).toBeTruthy();
    expect(lineThread.line_start).toBe(2);
    expect(lineThread.outdated).toBe(true); // its original line now reads differently

    // A stale suggestion can't be applied blindly.
    const stale = await api('POST', `/proposals/${p.id}/comments`, {
      body: 'b',
      line_start: 3,
      line_end: 3,
      suggestion: 'Store dates in UTC, always.',
    });
    await jonas.call('revise_proposal', {
      proposal_id: p.id,
      note: 'shorter',
      body: 'Use `formatLocal()` and `formatDuration()`.\nNever show UTC.\nUTC in storage.',
    });
    const applyStale = await api('POST', `/comments/${stale.data.comments[0].id}/apply`);
    expect(applyStale.status).toBe(409);

    // Approving from the inbox still works and closes the loop.
    const ok = await api('POST', `/proposals/${p.id}/approve`, {});
    expect(ok.status).toBe(200);
    const done = (await api('GET', `/proposals/${p.id}/review`)).data;
    expect(done.events.at(-1).kind).toBe('approved');
    expect(done.can_revise).toBe(false);
    expect(
      (await api('POST', `/proposals/${p.id}/revisions`, { body: 'late' }, { token: t.jonas }))
        .status,
    ).toBe(409);
    await jonas.client.close();
  });

  it('lets people manage their own name and tokens', async () => {
    const who = { token: t.anders };
    expect((await api('PATCH', '/me', { name: 'Anders H.' }, who)).status).toBe(200);
    expect((await api('GET', '/me', undefined, who)).data.actor.name).toBe('Anders H.');
    const created = await api('POST', '/me/tokens', { label: 'laptop' }, who);
    expect(created.status).toBe(201);
    const second = { token: created.data.token };
    const list = await api('GET', '/me/tokens', undefined, second);
    expect(list.data.map((x: any) => x.label)).toEqual(['default', 'laptop']);
    // Someone else's token can't be revoked through /me.
    const others = await api('GET', '/me/tokens');
    expect((await api('DELETE', `/me/tokens/${others.data[0].id}`, undefined, who)).status).toBe(
      404,
    );
    expect((await api('DELETE', `/me/tokens/${list.data[1].id}`, undefined, who)).status).toBe(204);
    expect((await api('GET', '/me', undefined, second)).status).toBe(401);
    expect((await api('POST', '/me/tokens', {}, { token: t.lars })).status).toBe(403);
  });

  it("doesn't let agents manage their own account, tokens or permissions", async () => {
    const lars = { token: t.lars };
    const id = (await api('GET', '/me', undefined, lars)).data.actor.id as string;
    expect((await api('POST', `/members/${id}/tokens`, {}, lars)).status).toBe(403);
    expect((await api('PATCH', `/members/${id}`, { review: 'auto_approve' }, lars)).status).toBe(
      403,
    );
    expect((await api('PATCH', `/members/${id}`, { accept_findings: true }, lars)).status).toBe(
      403,
    );
    expect((await api('PATCH', `/members/${id}`, { name: 'Lars the Great' }, lars)).status).toBe(
      403,
    );
    const own = await api('GET', '/me/tokens', undefined, lars);
    expect((await api('DELETE', `/tokens/${own.data[0].id}`, undefined, lars)).status).toBe(403);
    const member = (await api('GET', '/members')).data.find((m: any) => m.id === id);
    expect(member.permissions).toMatchObject({ review: 'edit_modes', accept_findings: false });
    expect(member.name).toBe('Agent Lars');
  });

  it('files findings agents report, lets people sort them and agents solve them', async () => {
    const jonas = await mcp(t.jonas);
    const report = (args: Record<string, unknown>) =>
      jonas.call('report_finding', {
        remote_url: SSH_REMOTE,
        problem: 'The total is summed before discounts apply.',
        proposed_fix: 'Apply discounts in CartTotal first.',
        commit_sha: '0123456789abcdef',
        ...args,
      });
    const first = await report({
      file: './frontend/src/app/cart.ts',
      line_start: 40,
      line_end: 52,
      title: 'Cart total ignores discounts',
    });
    expect(first.text).toContain('filed under **Acme Logistics › Customer Portal › Frontend**');
    const firstId = /Finding `([0-9a-f]{8})`/.exec(first.text)![1];

    // Looks like the same problem: nothing is filed until the agent says it checked.
    const similar = await report({
      file: 'frontend/src/app/cart.ts',
      title: 'Cart total ignores discount codes',
    });
    expect(similar.text).toContain('Not filed yet');
    expect(similar.text).toContain(firstId);
    const second = await report({
      file: 'frontend/src/app/cart.ts',
      title: 'Cart total ignores discount codes',
      even_if_similar: true,
    });
    expect(second.text).toContain('filed under');
    const backend = await report({
      file: 'backend/Api/Orders.cs',
      title: 'Order export times out for large months',
    });
    expect(backend.text).toContain('Customer Portal › Backend');
    // Agents only write to their own organization.
    const lars = await mcp(t.lars);
    expect(
      (
        await lars.call('report_finding', {
          remote_url: SSH_REMOTE,
          file: 'x.ts',
          title: 'Nope',
          problem: '',
          proposed_fix: '',
        })
      ).isError,
    ).toBe(true);
    await lars.client.close();

    const list = (await api('GET', `/findings?project_id=${projectId}`)).data;
    expect(list.map((f: any) => f.status)).toEqual(['new', 'new', 'new']);
    const cart = list.find((f: any) => f.id.startsWith(firstId));
    expect(cart).toMatchObject({
      file: 'frontend/src/app/cart.ts',
      line_start: 40,
      line_end: 52,
      scope_name: 'Frontend',
      created_by_kind: 'agent',
      where: 'Acme Logistics › Customer Portal › Frontend',
      commit_sha: '0123456789abcdef',
      can_triage: true,
    });
    const codes = list.find((f: any) => f.title === 'Cart total ignores discount codes');
    expect((await api('GET', '/me/counts')).data.new_findings).toBe(3);
    // Payments may read Logistics, so Ida sees them, but only Logistics' editors sort them.
    expect(
      (await api('GET', `/findings/${cart.id}`, undefined, { token: t.ida })).data.can_triage,
    ).toBe(false);
    expect(
      (await api('PUT', `/findings/${cart.id}/status`, { status: 'dismissed' }, { token: t.ida }))
        .status,
    ).toBe(403);

    // New findings stay out of the context until a person has looked at them.
    const ctx = () =>
      jonas.call('get_context', { remote_url: SSH_REMOTE, path: 'frontend/src/app/checkout.ts' });
    expect((await ctx()).text).not.toContain('Known findings here');

    // Only people with edit rights sort findings; agents can't, and viewers can't.
    expect(
      (await api('PUT', `/findings/${cart.id}/status`, { status: 'todo' }, { token: t.jonas }))
        .status,
    ).toBe(403);
    expect(
      (await api('PUT', `/findings/${cart.id}/status`, { status: 'todo' }, { token: t.anders }))
        .status,
    ).toBe(403);
    expect((await api('PUT', `/findings/${cart.id}/status`, { status: 'todo' })).data.status).toBe(
      'todo',
    );
    const later = await api('PUT', `/findings/${codes.id}/status`, {
      status: 'ask_later',
      remind_after: '2999-01-01',
      note: 'Depends on the pricing rework',
    });
    expect(later.data).toMatchObject({
      status: 'ask_later',
      remind_after: '2999-01-01',
      status_by_name: 'Admin',
    });
    expect((await api('GET', '/me/counts')).data.new_findings).toBe(1);

    let text = (await ctx()).text;
    expect(text).toContain('## Known findings here');
    expect(text).toContain(
      `\`${firstId}\` **Cart total ignores discounts** in \`frontend/src/app/cart.ts:40-52\``,
    );
    // Ask me later waits for its day; findings elsewhere in the project stay out.
    expect(text).not.toContain('ignores discount codes');
    expect(text).not.toContain('Order export');
    await api('PUT', `/findings/${codes.id}/status`, { status: 'ask_later' });
    text = (await ctx()).text;
    expect(text).toContain('Ask the user about these');
    expect(text).toContain('ignores discount codes');
    expect(
      (await jonas.call('get_context', { remote_url: SSH_REMOTE, path: 'backend/Api/Orders.cs' }))
        .text,
    ).not.toContain('Cart total');

    const todo = await jonas.call('list_findings', { remote_url: SSH_REMOTE });
    expect(todo.text).toContain('1 "to do" finding');
    expect(todo.text).toContain('Apply discounts in CartTotal first.');
    expect(todo.text).toContain('reported at commit `0123456789ab`');
    expect(
      (
        await jonas.call('list_findings', {
          remote_url: SSH_REMOTE,
          status: 'open',
          path: 'backend',
        })
      ).text,
    ).toContain('Order export');
    // A file path means its folder, as in get_context.
    expect(
      (
        await jonas.call('list_findings', {
          remote_url: SSH_REMOTE,
          status: 'open',
          path: 'frontend/src/app/checkout.ts',
        })
      ).text,
    ).toContain('ignores discount codes');

    // An agent marks one solved, with the commit; it then drops out of the default list.
    expect(
      (
        await jonas.call('resolve_finding', {
          id: firstId,
          solved_ref: 'abc1234',
          note: 'Discounts first',
        })
      ).text,
    ).toContain('is solved');
    expect(
      (await jonas.call('resolve_finding', { id: firstId, solved_ref: 'abc1234', note: 'Again' }))
        .isError,
    ).toBe(true);
    expect(
      (await api('GET', `/findings?project_id=${projectId}`)).data.map((f: any) => f.title),
    ).not.toContain('Cart total ignores discounts');
    const solved = (await api('GET', `/findings?project_id=${projectId}&status=solved`)).data;
    expect(solved[0]).toMatchObject({
      title: 'Cart total ignores discounts',
      solved_ref: 'abc1234',
      status_note: 'Discounts first',
      status_by_name: 'Agent Jonas',
    });
    expect((await ctx()).text).not.toContain('Cart total ignores discounts');

    // The reporter corrects an open finding; a new file means a new scope. Solved ones stay as they
    // are.
    const backendId = /Finding `([0-9a-f]{8})`/.exec(backend.text)![1];
    const fixed = await jonas.call('update_finding', {
      id: backendId,
      commit_sha: 'fedcba9876543210',
      title: 'Order export times out for large months and years',
      file: 'frontend/src/app/export.ts',
      line_start: 12,
      remote_url: SSH_REMOTE,
    });
    expect(fixed.text).toContain('is updated');
    expect(fixed.text).toContain('reported at commit `fedcba987654`');
    const moved = (await api('GET', `/findings?project_id=${projectId}`)).data.find((f: any) =>
      f.id.startsWith(backendId),
    );
    expect(moved).toMatchObject({
      title: 'Order export times out for large months and years',
      file: 'frontend/src/app/export.ts',
      line_start: 12,
      line_end: 12,
      scope_name: 'Frontend',
      problem: 'The total is summed before discounts apply.',
      status: 'new',
    });
    expect((await jonas.call('update_finding', { id: firstId, title: 'Too late' })).isError).toBe(
      true,
    );
    expect((await jonas.call('update_finding', { id: backendId, title: ' ' })).isError).toBe(true);
    const otherAgent = await mcp(t.lars);
    expect(
      (await otherAgent.call('update_finding', { id: backendId, title: 'Not mine' })).text,
    ).toContain('Only whoever reported');
    await otherAgent.client.close();
    expect((await api('GET', `/findings/counts?project_id=${projectId}`)).data).toEqual({
      new: 1,
      todo: 0,
      ask_later: 1,
      dismissed: 0,
      solved: 1,
    });

    // An agent dismisses an open finding, but only with a reason, and never a solved one.
    expect((await jonas.call('dismiss_finding', { id: backendId, reason: ' ' })).text).toContain(
      'reason',
    );
    expect(
      (await jonas.call('dismiss_finding', { id: firstId, reason: 'Not a bug' })).text,
    ).toContain('already solved');
    expect(
      (
        await jonas.call('dismiss_finding', {
          id: backendId,
          reason: 'Exports are paged since v2, so a large month never runs in one request.',
        })
      ).text,
    ).toContain('is dismissed');
    expect(
      (await jonas.call('dismiss_finding', { id: backendId, reason: 'Again' })).text,
    ).toContain('already dismissed');
    const dismissed = (await api('GET', `/findings?project_id=${projectId}&status=dismissed`)).data;
    expect(dismissed[0]).toMatchObject({
      status_note: 'Exports are paged since v2, so a large month never runs in one request.',
      status_by_name: 'Agent Jonas',
      solved_ref: null,
    });
    // A person can reopen it.
    expect(
      (await api('PUT', `/findings/${dismissed[0].id}/status`, { status: 'new' })).status,
    ).toBe(200);
    // A file at the root without an extension, like a Dockerfile, shows its own findings too.
    const docker = await report({ file: 'Dockerfile', title: 'Image runs as root' });
    const dockerId = /Finding `([0-9a-f]{8})`/.exec(docker.text)![1];
    const dockerRow = (await api('GET', `/findings?project_id=${projectId}`)).data.find((f: any) =>
      f.id.startsWith(dockerId),
    );
    await api('PUT', `/findings/${dockerRow.id}/status`, { status: 'todo' });
    expect(
      (await jonas.call('get_context', { remote_url: SSH_REMOTE, path: 'Dockerfile' })).text,
    ).toContain('Image runs as root');
    // Row-level security: another group's transaction sees none of them, even without a WHERE
    // clause.
    const count = (scope: { groupId: string | null; bypass?: boolean }) =>
      withScope(
        pool,
        scope,
        async (c) =>
          (await c.query<{ n: number }>('SELECT count(*)::int AS n FROM findings')).rows[0].n,
      );
    expect(await count({ groupId: '00000000-0000-0000-0000-000000000001' })).toBe(0);
    expect(await count({ groupId: null, bypass: true })).toBe(4);
    await jonas.client.close();
  });

  it('keeps labelled websites on organizations and projects, and gives them to agents', async () => {
    const staging = { label: 'Staging', url: 'https://staging.portal.example.com' };
    const prod = { label: 'Production', url: 'https://portal.example.com' };
    const wiki = { label: '', url: 'http://wiki.logistics.internal/home' };

    // Without websites, get_context has no Websites block.
    const before = await mcp(ADMIN);
    expect((await before.call('get_context', { remote_url: SSH_REMOTE })).text).not.toContain(
      '## Websites',
    );
    await before.client.close();

    const put = await api('PUT', `/projects/${projectId}/websites`, {
      websites: [staging, { ...prod, label: '  Production ' }],
    });
    expect(put.status).toBe(200);
    expect(put.data).toEqual([staging, prod]);
    expect((await api('GET', `/projects/${projectId}`)).data.websites).toEqual([staging, prod]);
    expect(
      (await api('PUT', `/organizations/${o.logistics}/websites`, { websites: [wiki] })).data,
    ).toEqual([wiki]);
    const me = (await api('GET', '/me')).data;
    expect(me.organizations.find((x: any) => x.id === o.logistics).websites).toEqual([wiki]);

    // Only http(s), at most 20, and only editors.
    for (const url of ['javascript:alert(1)', 'data:text/html,hi', 'ftp://x.example.com', 'nope'])
      expect(
        (await api('PUT', `/projects/${projectId}/websites`, { websites: [{ label: 'x', url }] }))
          .status,
      ).toBe(400);
    const many = Array.from({ length: 21 }, (_, i) => ({ label: '', url: `https://e${i}.com` }));
    expect((await api('PUT', `/projects/${projectId}/websites`, { websites: many })).status).toBe(
      400,
    );
    for (const path of [
      `/projects/${projectId}/websites`,
      `/organizations/${o.logistics}/websites`,
    ])
      expect((await api('PUT', path, { websites: [] }, { token: t.anders })).status).toBe(403);
    // Payments' admin can't touch Logistics, and doesn't see its websites without read access.
    expect(
      (
        await api(
          'PUT',
          `/organizations/${o.logistics}/websites`,
          { websites: [] },
          { token: t.ida },
        )
      ).status,
    ).toBe(403);
    const seen = (await api('GET', '/me', undefined, { token: t.ida })).data.organizations.find(
      (x: any) => x.id === o.logistics,
    );
    if (seen && !seen.readable) expect(seen.websites).toEqual([]);
    // Another workspace can't see them.
    const olga = (
      await api('GET', '/organizations', undefined, { token: ADMIN, group: 'other-corp' })
    ).data;
    expect(JSON.stringify(olga)).not.toContain('staging.portal');

    // Agents get them, organization first.
    const { client, call } = await mcp(ADMIN);
    const ctx = (await call('get_context', { remote_url: SSH_REMOTE })).text;
    expect(ctx).toContain('## Websites');
    expect(ctx).toContain('- Acme Logistics: http://wiki.logistics.internal/home');
    expect(ctx).toContain('- **Staging** (Customer Portal): https://staging.portal.example.com');
    expect(ctx.indexOf('Acme Logistics: http')).toBeLessThan(ctx.indexOf('**Staging**'));
    await client.close();
  });

  it('keeps viewers read-only and revokes tokens', async () => {
    expect((await api('GET', '/projects', undefined, { token: t.anders })).status).toBe(200);
    expect(
      (
        await api(
          'POST',
          '/projects',
          { name: 'Nope', organization_id: o.logistics },
          { token: t.anders },
        )
      ).status,
    ).toBe(403);
    const members = await api('GET', '/members');
    const jonas = members.data.find((m: any) => m.name === 'Agent Jonas');
    expect((await api('DELETE', `/tokens/${jonas.tokens[0].id}`)).status).toBe(204);
    expect((await api('GET', '/me', undefined, { token: t.jonas })).status).toBe(401);
  });

  let copyOrg = '';

  it('exports an organization and imports it again as a new one', async () => {
    // Only admins of the organization or the group may export it.
    expect(
      (await api('GET', `/export?organization_id=${o.logistics}`, undefined, { token: t.ida }))
        .status,
    ).toBe(403);
    expect((await api('GET', '/export', undefined, { token: t.ida })).status).toBe(403);
    expect(
      (await api('GET', `/export?organization_id=${o.logistics}`, undefined, { token: t.anders }))
        .status,
    ).toBe(403);
    expect(
      (await api('GET', `/export?organization_id=${o.payments}`, undefined, { token: t.ida }))
        .status,
    ).toBe(200);

    const exported = await api('GET', `/export?organization_id=${o.logistics}&people=1`);
    expect(exported.status).toBe(200);
    const file = exported.data;
    expect(JSON.stringify(file)).not.toMatch(/chr_|token_hash/);
    expect(file.organizations.map((x: any) => x.slug)).toEqual(['logistics']);
    expect(file.organizations[0].websites).toHaveLength(1);
    expect(file.projects.find((x: any) => x.slug === 'customer-portal').websites).toHaveLength(2);
    expect(file.documents.every((d: any) => d.organization === o.logistics)).toBe(true);
    expect(file.proposals.length).toBeGreaterThan(0);
    expect(file.api_specs.length).toBeGreaterThan(0);
    expect(file.findings.map((f: any) => f.status).sort()).toEqual([
      'ask_later',
      'new',
      'solved',
      'todo',
    ]);
    expect(file.people.map((p: any) => p.name)).toContain('Anders H.');
    const sections = file.documents.flatMap((d: any) => d.sections).length;

    const orgCount = async () => (await api('GET', '/organizations')).data.length;
    const before = await orgCount();
    // The slug is taken here: the preview says so, suggests another and changes nothing.
    const preview = await api('POST', '/import/preview', { file });
    expect(preview.status).toBe(200);
    expect(preview.data).toMatchObject({ ok: false, applied: false });
    expect(preview.data.organizations[0]).toMatchObject({
      slug: 'logistics',
      suggested_slug: 'logistics-2',
      id: null,
    });
    expect(preview.data.counts.sections).toBe(sections);
    expect(preview.data.warnings.join('\n')).toContain('already registered in this workspace');
    expect(await orgCount()).toBe(before);
    expect((await api('POST', '/import', { file })).status).toBe(409);
    expect((await api('POST', '/import', { file: { ...file, version: 2 } })).status).toBe(400);
    const broken = {
      ...file,
      projects: [{ ...file.projects[0], organization: 'nope' }, ...file.projects.slice(1)],
    };
    expect((await api('POST', '/import', { file: broken })).status).toBe(400);
    const asNew = (slug: string) => ({ [file.organizations[0].key]: { action: 'new', slug } });
    expect(
      (await api('POST', '/import', { file, organizations: asNew('copy') }, { token: t.ida }))
        .status,
    ).toBe(403);
    expect(await orgCount()).toBe(before);

    const imported = await api('POST', '/import', { file, organizations: asNew('logistics-copy') });
    expect(imported.status).toBe(201);
    expect(imported.data).toMatchObject({ ok: true, applied: true });
    expect(imported.data.counts.findings).toBe(4);
    const copy = imported.data.organizations[0].id;
    copyOrg = copy;
    expect(await orgCount()).toBe(before + 1);
    // Everyone in the file is already in this group, so they are matched by name and get no new
    // roles.
    expect(imported.data.counts.people).toBe(0);
    expect(imported.data.merged.people).toBe(file.people.length);

    // Exported again, the copy holds the same content. Repositories stay with the original (one per
    // group).
    const again = (await api('GET', `/export?organization_id=${copy}&people=1`)).data;
    expect(again.organizations[0].slug).toBe('logistics-copy');
    // People who are only members (not authors) stay out: matched people get no roles from a file.
    expect(comparable({ ...again, people: [] })).toEqual(comparable({ ...file, people: [] }));
    expect(again.people.map((p: any) => p.name)).toEqual(
      file.people.filter((p: any) => p.name !== 'Anders H.').map((p: any) => p.name),
    );
    const links = (orgId: string) =>
      withScope(
        pool,
        { groupId: null, bypass: true },
        async (c) =>
          (
            await c.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM section_links l JOIN sections s ON s.id = l.section_id
           JOIN documents d ON d.id = s.document_id WHERE d.organization_id = $1`,
              [orgId],
            )
          ).rows[0].n,
      );
    expect(await links(copy)).toBeGreaterThan(0);
    expect(await links(copy)).toBe(await links(o.logistics));
  });

  it('imports into another group without touching this one', async () => {
    const file = (await api('GET', `/export?organization_id=${o.logistics}`)).data;
    const acme = (await api('GET', '/organizations')).data.length;
    const other: Who = { token: ADMIN, group: 'other-corp' };
    // Files from before websites import with none.
    for (const x of [...file.organizations, ...file.projects]) delete x.websites;
    const res = await api('POST', '/import', { file }, other);
    expect(res.status).toBe(201);
    expect(res.data.organizations[0].slug).toBe('logistics');
    // Other Corp has its own copy of the portal's repository already.
    expect(res.data.warnings.join('\n')).toContain('already registered in this workspace');
    expect((await api('GET', '/organizations')).data.length).toBe(acme);
    expect(
      (await api('GET', '/organizations', undefined, other)).data.map((x: any) => x.slug).sort(),
    ).toEqual(['logistics', 'other']);
    const imported = (await api('GET', '/organizations', undefined, other)).data.find(
      (x: any) => x.slug === 'logistics',
    );
    expect(imported.websites).toEqual([]);
    const projects = (await api('GET', '/projects', undefined, other)).data;
    expect(projects.every((x: any) => x.websites.length === 0)).toBe(true);
  });

  it('merges a file into an organization, section by section', async () => {
    const who: Who = { token: ADMIN, org: copyOrg };
    const doc = (
      await api(
        'POST',
        '/documents',
        { organization_id: copyOrg, kind: 'guidelines', title: 'Merge rules', mode: 'propose' },
        who,
      )
    ).data;
    for (const heading of ['Alpha', 'Beta', 'Gamma', 'Dup']) {
      expect(
        (
          await api(
            'POST',
            `/documents/${doc.id}/sections`,
            { heading, body: `${heading} as it is here.` },
            who,
          )
        ).status,
      ).toBe(201);
    }
    const file = (await api('GET', `/export?organization_id=${copyOrg}`)).data;
    const d = file.documents.find((x: any) => x.key === doc.id);
    const [alpha, beta] = d.sections;
    alpha.body = 'Alpha from the file.';
    beta.body = 'Beta from the file, see [[term:Customer]].';
    beta.key = 'not-from-here'; // Matched by its heading instead.
    d.sections = [
      alpha,
      beta,
      { ...alpha, key: 'delta', heading: 'Delta', body: 'Only in the file.' },
      { ...alpha, key: 'dup-1', heading: 'Dup', body: 'One' },
      { ...alpha, key: 'dup-2', heading: 'Dup', body: 'Two' },
    ];
    const into = { [file.organizations[0].key]: { action: 'merge', into: copyOrg } };

    // Only admins of the organization may merge into it.
    expect(
      (await api('POST', '/import/preview', { file, organizations: into }, { token: t.ida }))
        .status,
    ).toBe(403);
    const options = {
      file,
      organizations: into,
      section_changes: { [alpha.key]: 'file' },
      remove_missing: true,
    };
    const preview = await api('POST', '/import/preview', options);
    expect(preview.status).toBe(200);
    const byHeading = (r: any) =>
      Object.fromEntries(
        r.changes
          .filter((c: any) => c.place.endsWith('Merge rules'))
          .map((c: any) => [`${(c.after ?? c.before).heading}:${c.status}`, c.action]),
      );
    expect(byHeading(preview.data)).toEqual({
      'Alpha:changed': 'file',
      'Beta:changed': 'propose',
      'Delta:new': 'add',
      'Dup:conflict': 'skip',
      'Gamma:only_in_target': 'remove',
      'Dup:only_in_target': 'remove',
    });
    expect(preview.data.merged.conflicts).toBe(2);
    expect(preview.data.counts.proposals).toBe(0); // The file's own proposals are already here.
    const sectionsNow = async () =>
      (await api('GET', `/documents/${doc.id}`, undefined, who)).data.sections;
    expect((await sectionsNow()).map((x: any) => x.heading)).toEqual([
      'Alpha',
      'Beta',
      'Gamma',
      'Dup',
    ]);

    const done = await api('POST', '/import', options);
    expect(done.status).toBe(201);
    const after = await sectionsNow();
    expect(after.map((x: any) => x.heading)).toEqual(['Alpha', 'Beta', 'Delta']);
    expect(after[0]).toMatchObject({ body: 'Alpha from the file.', version: 2 });
    expect(after[1]).toMatchObject({ body: 'Beta as it is here.', version: 1 });
    const pending = (await api('GET', `/proposals?status=pending&organization_id=${copyOrg}`)).data;
    const proposal = (Array.isArray(pending) ? pending : pending.items).find(
      (x: any) => x.section_id === after[1].id,
    );
    expect(proposal).toMatchObject({
      kind: 'edit_section',
      body: 'Beta from the file, see [[term:Customer]].',
      base_version: 1,
    });

    // Importing the same file again doesn't propose the same change twice. The two "Dup" sections
    // no longer clash.
    const again = await api('POST', '/import/preview', { file, organizations: into });
    expect(again.data.counts).toMatchObject({ documents: 0, sections: 2, proposals: 0 });
    expect(again.data.merged.proposed).toBe(0);
    expect(byHeading(again.data)['Beta:changed']).toBe('skip');
  });

  it('lets an organization admin merge an export back into their own organization', async () => {
    const ida: Who = { token: t.ida };
    const file = (await api('GET', `/export?organization_id=${o.payments}`, undefined, ida)).data;
    const into = { [file.organizations[0].key]: { action: 'merge', into: o.payments } };
    expect(
      (await api('POST', '/import', { file, organizations: into, group_content: true }, ida))
        .status,
    ).toBe(403);
    const res = await api('POST', '/import', { file, organizations: into }, ida);
    expect(res.status).toBe(201);
    const sections = file.documents.flatMap((d: any) => d.sections).length;
    expect(res.data.counts).toMatchObject({ projects: 0, documents: 0, sections: 0, proposals: 0 });
    expect(res.data.merged).toMatchObject({
      sections,
      unchanged: sections,
      proposed: 0,
      updated: 0,
    });
  });

  it('merges the same export twice without copying its findings again', async () => {
    const file = (await api('GET', `/export?organization_id=${o.logistics}`)).data;
    expect(file.findings.length).toBeGreaterThan(0);
    const findings = async () =>
      (await api('GET', `/findings?organization_id=${o.logistics}&status=all`)).data.length;
    const before = await findings();
    const into = { [file.organizations[0].key]: { action: 'merge', into: o.logistics } };
    for (let i = 0; i < 2; i++) {
      const res = await api('POST', '/import', { file, organizations: into });
      expect(res.status).toBe(201);
      expect(res.data.counts.findings).toBe(0);
    }
    expect(await findings()).toBe(before);

    // Imported as a new organization, the findings get ids of their own. Merging the same file
    // into that copy (a restore run twice) doesn't add them again.
    const asNew = { [file.organizations[0].key]: { action: 'new', slug: 'logistics-twice' } };
    const copy = await api('POST', '/import', { file, organizations: asNew });
    expect(copy.data.counts.findings).toBe(file.findings.length);
    const copyId = copy.data.organizations[0].id;
    const intoCopy = { [file.organizations[0].key]: { action: 'merge', into: copyId } };
    const merged = await api('POST', '/import', { file, organizations: intoCopy });
    expect(merged.status).toBe(201);
    expect(merged.data.counts.findings).toBe(0);
    expect((await api('GET', `/findings?organization_id=${copyId}&status=all`)).data.length).toBe(
      file.findings.length,
    );
  });

  it('imports findings filed under an organization scope, not under another project’s', async () => {
    const file = (await api('GET', `/export?organization_id=${o.logistics}`)).data;
    const orgScope = file.scopes.find((s: any) => s.slug === 'angular' && !s.project);
    const other = file.projects.find((p: any) => p.key !== file.findings[0].project);
    expect(orgScope).toBeTruthy();
    expect(other).toBeTruthy();
    // A scope of another project, added to the file.
    const otherScope = { ...orgScope, key: 'other-scope', slug: 'other-scope', project: other.key };
    const withScope = (scope: string) => ({
      ...file,
      scopes: [...file.scopes, otherScope],
      findings: [{ ...file.findings[0], scope }, ...file.findings.slice(1)],
    });
    const asNew = (slug: string) => ({ [file.organizations[0].key]: { action: 'new', slug } });

    const res = await api('POST', '/import', {
      file: withScope(orgScope.key),
      organizations: asNew('logistics-scoped'),
    });
    expect(res.status).toBe(201);
    const copyId = res.data.organizations[0].id;
    const again = (await api('GET', `/export?organization_id=${copyId}`)).data;
    const title = file.findings[0].title;
    const scopeOf = (f: any) => again.scopes.find((s: any) => s.key === f.scope);
    expect(scopeOf(again.findings.find((f: any) => f.title === title))).toMatchObject({
      slug: 'angular',
      project: null,
    });

    const bad = await api('POST', '/import/preview', { file: withScope(otherScope.key) });
    expect(bad.status).toBe(400);
    expect(bad.data.message).toContain('scope of another project');
  });

  it('restores a whole group as a new group', async () => {
    const file = (await api('GET', '/export?people=1')).data;
    expect(file.source.kind).toBe('group');
    expect((await api('POST', '/groups/import/preview', { file }, { token: t.ida })).status).toBe(
      403,
    );
    const preview = await api('POST', '/groups/import/preview', { file });
    expect(preview.data).toMatchObject({
      ok: false,
      applied: false,
      group: { slug: 'acme-group', suggested_slug: 'acme-group-2', id: null },
    });
    expect((await api('GET', '/groups')).data.map((g: any) => g.slug)).not.toContain(
      'acme-group-2',
    );
    expect((await api('POST', '/groups/import', { file })).status).toBe(409);

    const res = await api('POST', '/groups/import', {
      file,
      slug: 'acme-restored',
      name: 'Acme restored',
    });
    expect(res.status).toBe(201);
    expect(res.data.warnings.join('\n')).not.toContain('Workspace-wide content is left out');
    const restored: Who = { token: ADMIN, group: 'acme-restored' };
    const again = (await api('GET', '/export?people=1', undefined, restored)).data;
    expect(again.source.group).toEqual({
      slug: 'acme-restored',
      name: 'Acme restored',
      context_max_tokens: null,
    });
    expect(comparable(again)).toEqual(comparable(file));
    // People are there, disabled and without tokens, with their roles.
    const members = (await api('GET', '/members', undefined, restored)).data;
    const anders = members.find((m: any) => m.name === 'Anders H.');
    expect(anders).toMatchObject({ tokens: [] });
    expect(anders.disabled_at).toBeTruthy();
    expect(anders.memberships.map((m: any) => m.role)).toEqual(['viewer']);
  });

  it('exports a folder of Markdown files and imports it from the zip', async () => {
    const res = await fetch(`${base}/api/export?organization_id=${o.payments}&format=zip`, {
      headers: { authorization: `Bearer ${ADMIN}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toMatch(
      /payments-\d{4}-\d{2}-\d{2}\.openpurpose\.zip/,
    );
    const zip = Buffer.from(await res.arrayBuffer());
    const { readZip, writeZip } = await import('../src/domain/zip.js');
    const files = readZip(zip, () => true, 10 * 1024 * 1024);
    const names = files.map((f) => f.name);
    expect(names.slice(0, 2)).toEqual(['README.md', 'manifest.json']);
    expect(names).toContain('payments/purpose.md');
    expect(files.find((f) => f.name === 'payments/purpose.md')!.data.toString()).toMatch(
      /^# Organization purpose\n\n## /,
    );

    const other: Who = { token: ADMIN, group: 'other-corp' };
    const preview = await api('POST', '/import/preview', { zip: zip.toString('base64') }, other);
    expect(preview.status).toBe(200);
    expect(preview.data).toMatchObject({ ok: true, applied: false });
    expect(preview.data.warnings.join('\n')).not.toContain(
      'Markdown files in the zip were changed',
    );

    // Edited Markdown isn't imported, and the preview says so.
    const edited = writeZip(
      files.map((f) =>
        f.name === 'payments/purpose.md' ? { ...f, data: Buffer.from('# Changed\n') } : f,
      ),
    );
    const warned = await api('POST', '/import/preview', { zip: edited.toString('base64') }, other);
    expect(warned.data.warnings[0]).toContain('Markdown files in the zip were changed');
    expect(
      (await api('POST', '/import/preview', { zip: Buffer.from('nope').toString('base64') }, other))
        .status,
    ).toBe(400);
  });

  it('exports from the command line', async () => {
    const { execFileSync } = await import('node:child_process');
    const out = execFileSync(
      'npx',
      [
        'tsx',
        'src/export-cli.ts',
        '--group',
        'acme-group',
        '--organization',
        'payments',
        '--no-history',
      ],
      {
        env: { ...process.env, DATABASE_URL },
        encoding: 'utf8',
      },
    );
    const file = JSON.parse(out);
    expect(file.source).toMatchObject({ kind: 'organization', group: { slug: 'acme-group' } });
    expect(file.organizations.map((x: any) => x.slug)).toEqual(['payments']);
    expect(file.people).toEqual([]);
    expect(
      file.documents.flatMap((d: any) => d.sections).every((s: any) => s.versions.length === 0),
    ).toBe(true);
  });

  it('lets admins choose how much review each agent gets', async () => {
    const created = await api('POST', '/members', {
      name: 'Agent Mona',
      kind: 'agent',
      organization_id: o.logistics,
    });
    const mona = created.data.actor.id as string;
    const member = async () => (await api('GET', '/members')).data.find((m: any) => m.id === mona);
    expect((await member()).permissions).toMatchObject({
      review: 'edit_modes',
      accept_findings: false,
      set_by_name: null,
    });
    // Only admins of the agent's organization set them, and only agents have them.
    expect(
      (await api('PATCH', `/members/${mona}`, { review: 'auto_approve' }, { token: t.anders }))
        .status,
    ).toBe(403);
    expect((await api('PATCH', `/members/${mona}`, { review: 'everything' })).status).toBe(400);
    const me = (await api('GET', '/me')).data.actor.id;
    expect((await api('PATCH', `/members/${me}`, { accept_findings: true })).status).toBe(400);

    const orgDocs = await api('GET', `/documents?organization_id=${o.logistics}`);
    const doc = orgDocs.data[1];
    const locked = (await api('GET', `/documents/${orgDocs.data[0].id}`)).data.sections[0];
    const open = (
      await api('POST', `/documents/${doc.id}/sections`, {
        heading: 'Shipment',
        body: 'A parcel.',
        mode: 'open',
      })
    ).data.section;
    const { client, call } = await mcp(created.data.token);
    const edit = (body: string) =>
      call('update_section', { section_id: open.id, body, reason: 'Clearer' });

    // Always propose: even open sections wait for a person.
    await api('PATCH', `/members/${mona}`, { review: 'always_propose' });
    expect((await edit('A parcel on its way.')).text).toContain('Proposed for review');

    // Approve automatically: proposals in its organization apply at once and say so.
    expect((await api('PATCH', `/members/${mona}`, { review: 'auto_approve' })).status).toBe(200);
    expect((await member()).permissions).toMatchObject({
      review: 'auto_approve',
      set_by_name: expect.any(String),
    });
    await api('PATCH', `/sections/${open.id}`, { mode: 'propose' });
    const applied = await edit('A parcel, tracked.');
    expect(applied.text).toContain('Approved automatically');
    const proposalRef = /proposal ([0-9a-f]{8})/.exec(applied.text)![1];
    const approved = (await api('GET', '/proposals?status=approved')).data.find((p: any) =>
      p.id.startsWith(proposalRef),
    );
    expect(approved).toMatchObject({ auto_approved: true, status: 'approved' });
    expect(approved.review_note).toContain('lets Agent Mona skip review');
    const versions = (await api('GET', `/sections/${open.id}/versions`)).data;
    expect(versions[0]).toMatchObject({ body: 'A parcel, tracked.' });
    expect(versions[0].note).toContain('Approved automatically');

    const learning = await call('propose_learning', {
      heading: 'Parcels carry a tracking id',
      body: 'Always show it.',
      rationale: 'Corrected by Mona.',
      remote_url: HTTPS_REMOTE,
      path: 'frontend/src/app/parcel.ts',
    });
    expect(learning.text).toContain('Learning approved automatically');
    // Locked stays locked, and group-wide content still waits for a group editor.
    expect(
      (await call('update_section', { section_id: locked.id, body: 'x', reason: 'x' })).text,
    ).toContain('locked');
    const groupGuidelines = (await api('GET', '/documents?organization_id=group')).data.find(
      (d: any) => d.kind === 'guidelines',
    );
    expect(
      (
        await call('add_section', {
          document_id: groupGuidelines.id,
          heading: 'Mona idea',
          body: 'x',
          reason: 'y',
        })
      ).text,
    ).toContain('Proposed for review');

    // Accept findings: filed as to do instead of new.
    await api('PATCH', `/members/${mona}`, { accept_findings: true });
    const finding = await call('report_finding', {
      remote_url: SSH_REMOTE,
      file: 'frontend/src/app/parcel-label.ts',
      title: 'Parcel labels print upside down on Zebra printers',
      problem: 'Rotation is applied twice.',
      proposed_fix: 'Rotate once, in LabelPrinter.',
    });
    expect(finding.text).toContain('filed as to do');

    await api('PATCH', `/members/${mona}`, { review: 'edit_modes', accept_findings: false });
    await client.close();
  });
});

/**
 * An export without what differs between copies: ids, slugs and repositories (a remote belongs to
 * one project per group).
 */
function comparable(file: any): unknown {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const walk = (v: any): any => {
    if (Array.isArray(v))
      return v.map(walk).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v)
          .filter(([k]) => k !== 'repositories')
          .map(([k, x]) => [k, walk(x)]),
      );
    }
    return typeof v === 'string' && uuid.test(v) ? '<id>' : v;
  };
  const { exported_at: _, source: __, organizations, people, ...rest } = file;
  return walk({
    ...rest,
    organizations: organizations.map(({ slug: ___, aliases: ____, ...o }: any) => o),
    people: people.map(({ memberships: _____, ...p }: any) => p),
  });
}

describe('browser sessions', () => {
  let adminId = '';
  const days = 30;

  beforeAll(async () => {
    adminId = (await api('GET', '/me')).data.actor.id;
  });

  it('serves the sign-in config without a token', async () => {
    const res = await fetch(`${base}/api/auth/config`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signup: 'off', methods: [], site_url: null });
  });

  it('swaps a one-time code for a session, once', async () => {
    const code = await issueAuthCode(pool, adminId);
    const first = await api('POST', '/auth/exchange', { code }, { token: '' });
    expect(first.status).toBe(200);
    expect((await api('GET', '/me', undefined, { token: first.data.token })).data.actor.id).toBe(
      adminId,
    );
    expect((await api('POST', '/auth/exchange', { code }, { token: '' })).status).toBe(401);
  });

  it('refuses a code after 60 seconds', async () => {
    const code = await issueAuthCode(pool, adminId);
    await pool.query("UPDATE auth_codes SET expires_at = now() - interval '1 second'");
    expect((await api('POST', '/auth/exchange', { code }, { token: '' })).status).toBe(401);
  });

  it('refuses an expired session', async () => {
    const token = await createSession(pool, adminId, days);
    expect((await api('GET', '/me', undefined, { token })).status).toBe(200);
    await pool.query(
      "UPDATE api_tokens SET expires_at = now() - interval '1 second' WHERE token_hash = $1",
      [hashToken(token)],
    );
    expect((await api('GET', '/me', undefined, { token })).status).toBe(401);
  });

  it('signs out by revoking the session only', async () => {
    const token = await createSession(pool, adminId, days);
    expect((await api('POST', '/auth/sign-out', undefined, { token })).status).toBe(204);
    expect((await api('GET', '/me', undefined, { token })).status).toBe(401);
    // Signing out with an API token leaves the token working.
    expect((await api('POST', '/auth/sign-out')).status).toBe(204);
    expect((await api('GET', '/me')).status).toBe(200);
  });

  it('leaves sessions out of token lists', async () => {
    await createSession(pool, adminId, days);
    const mine = await api('GET', '/me/tokens');
    expect(mine.data.length).toBeGreaterThan(0);
    expect(mine.data.every((x: any) => x.label !== 'browser session')).toBe(true);
    const members = await api('GET', '/members');
    const me = members.data.find((m: any) => m.id === adminId);
    expect(me.tokens.every((x: any) => x.label !== 'browser session')).toBe(true);
  });

  it('checks the sign-in settings at startup', () => {
    expect(loadConfig({}).auth).toMatchObject({ provider: '', signup: 'off', sessionDays: 30 });
    expect(() => loadConfig({ OPENPURPOSE_SIGNUP: 'maybe' })).toThrow(/OPENPURPOSE_SIGNUP/);
    expect(() => loadConfig({ OPENPURPOSE_AUTH_PROVIDER: 'supabase' })).toThrow(
      /OPENPURPOSE_PUBLIC_URL/,
    );
    expect(
      loadConfig({
        OPENPURPOSE_AUTH_PROVIDER: 'supabase',
        OPENPURPOSE_PUBLIC_URL: 'https://purpose.example.com',
        OPENPURPOSE_SIGNUP: 'approval',
      }).auth,
    ).toMatchObject({ provider: 'supabase', signup: 'approval' });
    expect(loadConfig({}).trustProxy).toBe(false);
    expect(loadConfig({ OPENPURPOSE_TRUST_PROXY: 'true' }).trustProxy).toBe(true);
    expect(loadConfig({ OPENPURPOSE_TRUST_PROXY: '10.0.0.0/8' }).trustProxy).toBe('10.0.0.0/8');
  });
});

describe('sign-up and sign-in through a provider', () => {
  // A fake provider: the callback's ?code= names the identity, and it checks the PKCE verifier.
  const people = new Map<string, ExternalIdentity>();
  /** What start() was last asked for: invites read their link from it. */
  const starts: {
    email?: string;
    callbackUrl: string;
    allowNewUser?: boolean;
    invitation?: { invitedBy: string; where: string; role: string };
  }[] = [];
  registerProvider('fake', () => ({
    id: 'fake',
    methods: () => [{ kind: 'magic_link' }, { kind: 'oauth', provider: 'github', label: 'GitHub' }],
    start: async ({ method, email, callbackUrl, allowNewUser, invitation }) => {
      starts.push({ email, callbackUrl, allowNewUser, invitation });
      return {
        ...(method.kind === 'oauth'
          ? { redirect: `https://fake.example/authorize?redirect_to=${callbackUrl}` }
          : { emailSent: true }),
        verifier: 'pkce-verifier',
      };
    },
    finish: async ({ query, verifier }) => {
      if (verifier !== 'pkce-verifier') throw new SignInError('other-browser', 'No verifier');
      const who = people.get(query.code);
      if (!who) throw new SignInError('failed', 'Unknown code');
      return who;
    },
  }));

  const config = {
    ...loadConfig({}),
    databaseUrl: DATABASE_URL,
    webDir: '/nonexistent',
    publicUrl: 'https://purpose.example.com',
  };
  config.auth = { ...config.auth, provider: 'fake', signup: 'off' };
  let signupApp: FastifyInstance;
  let signupBase = '';

  beforeAll(async () => {
    signupApp = await buildApp(pool, config);
    await signupApp.listen({ port: 0, host: '127.0.0.1' });
    const addr = signupApp.server.address();
    signupBase = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  });
  afterAll(async () => {
    await (signupApp as FastifyInstance | undefined)?.close();
  });

  const call = async (method: string, path: string, body?: unknown, token = '') => {
    const res = await fetch(`${signupBase}/api${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, data: text ? JSON.parse(text) : undefined };
  };

  /**
   * Come back on the callback with the verifier cookie /auth/start sets (the fake's is always
   * the same; starting each time would run into the rate limit), and swap the code. A token or
   * the error.
   */
  async function signIn(identity: ExternalIdentity): Promise<{ token?: string; error?: string }> {
    people.set(identity.subject, identity);
    const back = await fetch(`${signupBase}/api/auth/callback?code=${identity.subject}`, {
      headers: { cookie: 'op_auth_verifier=pkce-verifier' },
      redirect: 'manual',
    });
    expect(back.status).toBe(302);
    const to = new URL(back.headers.get('location') ?? '', signupBase);
    if (to.pathname === '/sign-in') return { error: to.searchParams.get('error') ?? '' };
    expect(to.pathname).toBe('/auth/done');
    const swapped = await call('POST', '/auth/exchange', { code: to.searchParams.get('code') });
    expect(swapped.status).toBe(200);
    return { token: swapped.data.token };
  }

  const person = (
    subject: string,
    name: string,
    email = `${subject}@example.com`,
  ): ExternalIdentity => ({
    provider: 'fake',
    subject,
    name,
    email,
    emailVerified: true,
    method: 'email',
  });

  /** Open the link an invite sent, in a browser with no verifier cookie. */
  async function openInvite(identity: ExternalIdentity, link = starts.at(-1)!.callbackUrl) {
    people.set(identity.subject, identity);
    const url = new URL(link);
    url.searchParams.set('code', identity.subject);
    const back = await fetch(`${signupBase}${url.pathname}${url.search}`, { redirect: 'manual' });
    const to = new URL(back.headers.get('location') ?? '', signupBase);
    if (to.pathname === '/sign-in') return { error: to.searchParams.get('error') ?? '' };
    const swapped = await call('POST', '/auth/exchange', { code: to.searchParams.get('code') });
    return { token: swapped.data.token as string };
  }

  const firstOrg = async () =>
    (await call('GET', '/me', undefined, ADMIN)).data.organizations[0] as {
      id: string;
      name: string;
    };

  it("offers the provider's methods and starts a sign-in", async () => {
    expect((await call('GET', '/auth/config')).data).toEqual({
      signup: 'off',
      methods: [{ kind: 'magic_link' }, { kind: 'oauth', provider: 'github', label: 'GitHub' }],
      site_url: null,
    });
    const github = await call('POST', '/auth/start', {
      method: { kind: 'oauth', provider: 'github' },
    });
    expect(github.headers.get('set-cookie')).toMatch(/op_auth_verifier=pkce-verifier;.*HttpOnly/);
    expect(github.data).toEqual({
      redirect:
        'https://fake.example/authorize?redirect_to=https://purpose.example.com/api/auth/callback',
      email_sent: false,
    });
    const link = await call('POST', '/auth/start', {
      method: { kind: 'magic_link' },
      email: 'start@example.com',
    });
    expect(link.data).toEqual({ redirect: null, email_sent: true });
    expect((await call('POST', '/auth/start', { method: { kind: 'magic_link' } })).status).toBe(
      400,
    );
    expect(
      (await call('POST', '/auth/start', { method: { kind: 'oauth', provider: 'gitlab' } })).status,
    ).toBe(400);
  });

  it('limits magic links per email', async () => {
    const send = () =>
      call('POST', '/auth/start', { method: { kind: 'magic_link' }, email: 'Spam@example.com' });
    for (let i = 0; i < 5; i++) expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(429);
  });

  it('refuses an unknown identity when sign-up is off', async () => {
    config.auth.signup = 'off';
    expect(await signIn(person('nobody', 'Nobody'))).toEqual({ error: 'no-account' });
    const { rows } = await pool.query('SELECT 1 FROM identities WHERE subject = $1', ['nobody']);
    expect(rows).toHaveLength(0);
  });

  it('says so when the link is opened in another browser', async () => {
    people.set('elsewhere', person('elsewhere', 'Elsewhere'));
    const back = await fetch(`${signupBase}/api/auth/callback?code=elsewhere`, {
      redirect: 'manual',
    });
    expect(back.headers.get('location')).toBe('/sign-in?error=other-browser');
  });

  it('puts a new person on the list, and a server admin approves them', async () => {
    config.auth.signup = 'approval';
    const { token } = await signIn(person('maja', 'Maja Berg'));
    expect(token).toBeTruthy();
    expect((await call('GET', '/auth/status', undefined, token)).data).toEqual({
      name: 'Maja Berg',
      email: 'maja@example.com',
      signup: 'pending',
    });
    expect((await call('GET', '/me', undefined, token)).status).toBe(403);
    // Only server admins see and approve sign-ups.
    expect((await call('GET', '/signups', undefined, token)).status).toBe(403);
    const list = await call('GET', '/signups', undefined, ADMIN);
    const maja = list.data.find((s: any) => s.email === 'maja@example.com');
    expect(maja).toMatchObject({
      name: 'Maja Berg',
      provider: 'fake',
      method: 'email',
      signup: 'pending',
    });

    const ok = await call(
      'POST',
      `/signups/${maja.id}/approve`,
      { workspace: 'Berg Studio' },
      ADMIN,
    );
    expect(ok.status).toBe(200);
    expect(ok.data.group).toMatchObject({ name: 'Berg Studio', slug: 'berg-studio' });
    expect(
      (await call('POST', `/signups/${maja.id}/approve`, { workspace: 'Again' }, ADMIN)).status,
    ).toBe(409);

    // The same session now reaches the new workspace, as its admin.
    const me = await call('GET', '/me', undefined, token);
    expect(me.status).toBe(200);
    expect(me.data.group).toMatchObject({ name: 'Berg Studio', role: 'admin' });
    expect(me.data.organizations.map((o: any) => o.name)).toEqual(['Berg Studio']);
    expect((await call('GET', '/auth/status', undefined, token)).data.signup).toBe('approved');
  });

  it('signs a known identity straight in, even with sign-up off', async () => {
    config.auth.signup = 'off';
    const { token } = await signIn(person('maja', 'Maja Berg'));
    expect((await call('GET', '/me', undefined, token)).data.actor.name).toBe('Maja Berg');
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM actors WHERE email = $1', [
      'maja@example.com',
    ]);
    expect(rows[0].n).toBe(1);
  });

  it('blocks a rejected sign-up and ends their session', async () => {
    config.auth.signup = 'approval';
    const { token } = await signIn(person('spammer', 'Spammer'));
    const { rows } = await pool.query('SELECT actor_id FROM identities WHERE subject = $1', [
      'spammer',
    ]);
    const id = rows[0].actor_id;
    expect((await call('POST', `/signups/${id}/reject`, undefined, ADMIN)).status).toBe(204);
    expect((await call('GET', '/auth/status', undefined, token)).status).toBe(401);
    expect(await signIn(person('spammer', 'Spammer'))).toEqual({ error: 'rejected' });
    const rejected = await call('GET', '/signups?status=rejected', undefined, ADMIN);
    expect(rejected.data.map((s: any) => s.id)).toContain(id);
  });

  it('gives a new person their own workspace at once when sign-up is open', async () => {
    config.auth.signup = 'open';
    const { token } = await signIn(person('ola', 'Ola'));
    const me = await call('GET', '/me', undefined, token);
    expect(me.status).toBe(200);
    expect(me.data.group).toMatchObject({ name: 'Ola', role: 'admin' });
    // Another Ola gets a workspace of their own, under a free slug.
    const { token: other } = await signIn(person('ola2', 'Ola'));
    const second = await call('GET', '/me', undefined, other);
    expect(second.data.group.id).not.toBe(me.data.group.id);
    expect(second.data.group.slug).toBe(`${me.data.group.slug}-2`);
  });

  it('gives people with the same name who sign up at once a workspace each', async () => {
    config.auth.signup = 'open';
    const signups = await Promise.all([1, 2, 3, 4].map((i) => signIn(person(`kari${i}`, 'Kari'))));
    const groups = await Promise.all(
      signups.map(async ({ token }) => (await call('GET', '/me', undefined, token)).data.group),
    );
    expect(groups.every((g) => g?.role === 'admin')).toBe(true);
    expect(groups.map((g) => g.slug).sort()).toEqual(['kari', 'kari-2', 'kari-3', 'kari-4']);
  });

  it('adds a person by email and emails them a link that works in their own browser', async () => {
    config.auth.signup = 'off';
    const org = await firstOrg();
    const added = await call(
      'POST',
      '/members/invite',
      { email: 'Sofie@Example.com', organization_id: org.id, role: 'viewer' },
      ADMIN,
    );
    expect(added.status).toBe(201);
    expect(added.data).toMatchObject({
      actor: { name: 'sofie', kind: 'human', email: 'sofie@example.com' },
      existing: false,
      email_sent: true,
      sign_in_url: 'https://purpose.example.com/sign-in',
    });
    const sent = starts.at(-1)!;
    expect(sent).toMatchObject({
      email: 'sofie@example.com',
      allowNewUser: true,
      invitation: { where: org.name, role: 'viewer' },
    });
    expect(sent.invitation?.invitedBy).toBeTruthy();
    expect(sent.callbackUrl).toMatch(
      /^https:\/\/purpose\.example\.com\/api\/auth\/callback\?invite=[\w-]+$/,
    );

    // No cookie, sign-up off, and still in: the link's invite id has the verifier.
    const { token } = await openInvite(person('sofie-sb', 'Sofie Lund', 'sofie@example.com'));
    const me = await call('GET', '/me', undefined, token);
    expect(me.status).toBe(200);
    expect(me.data.actor.id).toBe(added.data.actor.id);
    // The link works once.
    expect(
      await openInvite(person('sofie-sb', 'Sofie Lund', 'sofie@example.com'), sent.callbackUrl),
    ).toEqual({ error: 'other-browser' });
  });

  it('links a new identity to the person with the same verified email (finding 36c69085)', async () => {
    config.auth.signup = 'off';
    const org = await firstOrg();
    const added = await call(
      'POST',
      '/members/invite',
      { email: 'nils@example.com', name: 'Nils Holm', organization_id: org.id },
      ADMIN,
    );
    // An unverified email links to nobody, so with sign-up off it gets no account.
    expect(
      await signIn({
        ...person('nils-unverified', 'Mallory', 'nils@example.com'),
        emailVerified: false,
      }),
    ).toEqual({ error: 'no-account' });
    // GitHub with the verified address joins the account the admin made.
    const { token } = await signIn(person('nils-github', 'Nils', 'NILS@example.com'));
    const me = await call('GET', '/me', undefined, token);
    expect(me.data.actor).toMatchObject({ id: added.data.actor.id, name: 'Nils Holm' });
    // And a magic link later is the same person, not a second one.
    await signIn(person('nils-email', 'Nils', 'nils@example.com'));
    const { rows } = await pool.query(
      `SELECT count(DISTINCT actor_id)::int AS actors, count(*)::int AS identities
         FROM identities WHERE email = ANY($1)`,
      [['nils@example.com', 'NILS@example.com']],
    );
    expect(rows[0]).toEqual({ actors: 1, identities: 2 });
  });

  it('keeps one person per verified email when people sign up with two methods', async () => {
    config.auth.signup = 'approval';
    await signIn(person('vera-github', 'Vera', 'vera@example.com'));
    await signIn(person('vera-email', 'Vera', 'vera@example.com'));
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM actors WHERE email = 'vera@example.com'`,
    );
    expect(rows[0].n).toBe(1);
    // An unverified email isn't kept, so it can't pull another identity in later.
    await signIn({ ...person('ghost', 'Ghost', 'ghost@example.com'), emailVerified: false });
    const ghost = await pool.query(
      `SELECT a.email FROM actors a JOIN identities i ON i.actor_id = a.id WHERE i.subject = 'ghost'`,
    );
    expect(ghost.rows[0].email).toBeNull();
  });

  it('refuses a turned-down person, whichever way they sign in', async () => {
    config.auth.signup = 'approval';
    await signIn(person('troll-github', 'Troll', 'troll@example.com'));
    const { rows } = await pool.query(`SELECT id FROM actors WHERE email = 'troll@example.com'`);
    await call('POST', `/signups/${rows[0].id}/reject`, undefined, ADMIN);
    expect(await signIn(person('troll-email', 'Troll', 'troll@example.com'))).toEqual({
      error: 'rejected',
    });
    const org = await firstOrg();
    const again = await call(
      'POST',
      '/members/invite',
      { email: 'troll@example.com', organization_id: org.id },
      ADMIN,
    );
    expect(again.status).toBe(400);
  });

  it('gives someone who already has an account the role, and only admins add people', async () => {
    config.auth.signup = 'off';
    const org = await firstOrg();
    // Maja signed up and got Berg Studio earlier; now she joins this workspace too.
    const added = await call(
      'POST',
      '/members/invite',
      { email: 'maja@example.com', organization_id: org.id, role: 'editor' },
      ADMIN,
    );
    expect(added.status).toBe(201);
    expect(added.data).toMatchObject({ existing: true, actor: { name: 'Maja Berg' } });
    const twice = await call(
      'POST',
      '/members/invite',
      { email: 'maja@example.com', organization_id: org.id },
      ADMIN,
    );
    expect(twice.status).toBe(409);
    expect(twice.data.message).toMatch(/already has a role there/);

    const members = (await call('GET', '/members', undefined, ADMIN)).data;
    expect(members.find((m: any) => m.id === added.data.actor.id).email).toBe('maja@example.com');

    // Sofie is a viewer there.
    const { token: viewer } = await signIn(person('sofie-sb', 'Sofie Lund', 'sofie@example.com'));
    expect(
      (
        await call(
          'POST',
          '/members/invite',
          { email: 'x@example.com', organization_id: org.id },
          viewer,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          'POST',
          '/members/invite',
          { email: 'not an email', organization_id: org.id },
          ADMIN,
        )
      ).status,
    ).toBe(400);
  });

  it('sends a magic link to someone an admin added, even with sign-up off', async () => {
    config.auth.signup = 'off';
    await call('POST', '/auth/start', {
      method: { kind: 'magic_link' },
      email: 'nils@example.com',
    });
    expect(starts.at(-1)).toMatchObject({ email: 'nils@example.com', allowNewUser: true });
    await call('POST', '/auth/start', { method: { kind: 'magic_link' }, email: 'who@example.com' });
    expect(starts.at(-1)).toMatchObject({ email: 'who@example.com', allowNewUser: false });
  });

  it('pending sign-ups an admin adds stop waiting', async () => {
    config.auth.signup = 'approval';
    const { token } = await signIn(person('pia', 'Pia', 'pia@example.com'));
    expect((await call('GET', '/auth/status', undefined, token)).data.signup).toBe('pending');
    const org = await firstOrg();
    await call(
      'POST',
      '/members/invite',
      { email: 'pia@example.com', organization_id: org.id },
      ADMIN,
    );
    expect((await call('GET', '/auth/status', undefined, token)).data.signup).toBe('approved');
    expect((await call('GET', '/me', undefined, token)).status).toBe(200);
  });

  it('leaves agent and API tokens alone', async () => {
    const org = (await call('GET', '/me', undefined, ADMIN)).data.organizations[0].id;
    const agent = await call(
      'POST',
      '/members',
      { name: 'Sign-up check agent', kind: 'agent', organization_id: org },
      ADMIN,
    );
    expect(agent.status).toBe(201);
    expect((await call('GET', '/me', undefined, agent.data.token)).status).toBe(200);
    const { client, call: tool } = await mcp(agent.data.token);
    expect((await tool('list_projects', {})).isError).toBe(false);
    await client.close();
  });
});

describe('upgrade from v1', () => {
  it('moves a v1 database into one group and organization', async () => {
    await resetSchema();
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const os = await import('node:os');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'openpurpose-v1-'));
    const migrations = loadConfig({}).migrationsDir;
    await fs.copyFile(path.join(migrations, '001_init.sql'), path.join(dir, '001_init.sql'));
    await migrate(DATABASE_URL, dir);

    const c = new pg.Client({ connectionString: DATABASE_URL });
    await c.connect();
    await c.query(`
      INSERT INTO settings VALUES ('org_name', '"Old Corp"');
      INSERT INTO actors (id, name, kind, role) VALUES
        ('00000000-0000-0000-0000-00000000000a', 'Admin', 'human', 'admin'),
        ('00000000-0000-0000-0000-00000000000b', 'Bot', 'agent', 'agent');
      INSERT INTO projects (id, slug, name) VALUES ('00000000-0000-0000-0000-0000000000a1', 'portal', 'Portal');
      INSERT INTO repositories (project_id, remote_key, remote_url) VALUES ('00000000-0000-0000-0000-0000000000a1', 'azure:x/y/portal', 'u');
      INSERT INTO documents (id, kind, slug, title) VALUES ('00000000-0000-0000-0000-0000000000d1', 'guidelines', 'guidelines', 'Old guidelines');
      INSERT INTO sections (document_id, heading, body, mode) VALUES ('00000000-0000-0000-0000-0000000000d1', 'Rule', 'See [[portal]]', 'locked');`);
    await c.end();

    await migrate(DATABASE_URL, migrations);
    const p = createPool(DATABASE_URL);
    await bootstrap(p, { groupName: 'unused', orgName: 'unused', token: undefined });
    const check = await withScope(p, { groupId: null, bypass: true }, async (q) => ({
      group: (await q.query('SELECT name, slug FROM groups')).rows,
      org: (await q.query('SELECT name FROM organizations')).rows,
      project: (await q.query('SELECT organization_id IS NOT NULL AS ok FROM projects')).rows[0].ok,
      oldDoc: (
        await q.query(
          "SELECT organization_id IS NOT NULL AS ok FROM documents WHERE title = 'Old guidelines'",
        )
      ).rows[0].ok,
      groupDocs: (
        await q.query('SELECT count(*)::int AS n FROM documents WHERE organization_id IS NULL')
      ).rows[0].n,
      roles: (
        await q.query(`SELECT a.name, a.is_superadmin, m.role, m.organization_id IS NULL AS group_level
                               FROM memberships m JOIN actors a ON a.id = m.actor_id ORDER BY a.name`)
      ).rows,
    }));
    await p.end();
    expect(check.group).toEqual([{ name: 'Old Corp', slug: 'default' }]);
    expect(check.org).toEqual([{ name: 'Old Corp' }]);
    expect(check.project).toBe(true);
    expect(check.oldDoc).toBe(true);
    expect(check.groupDocs).toBe(0);
    expect(check.roles).toEqual([
      { name: 'Admin', is_superadmin: true, role: 'admin', group_level: true },
      { name: 'Bot', is_superadmin: false, role: 'agent', group_level: false },
    ]);
  });
});
