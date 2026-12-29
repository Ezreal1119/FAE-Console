import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isPrimaryAdmin, now, userPermissions } from './accounts.mjs';
import { RequestError } from './store.mjs';

export const OPEN_API_READ_SCOPE = 'tasks:read';

const TOKEN_PREFIX = 'fae_live_';
const LAST_USED_THROTTLE_MS = 60 * 1000;
const TOKEN_RATE_LIMIT = 30;
const TOKEN_RATE_WINDOW_MS = 60 * 1000;
const INVALID_IP_LIMIT = 30;
const INVALID_IP_WINDOW_MS = 10 * 60 * 1000;

function hashToken(plain) {
  return createHash('sha256').update(plain).digest('hex');
}

function hashesEqual(aHex, bHex) {
  if (typeof aHex !== 'string' || typeof bHex !== 'string' || aHex.length !== bHex.length) return false;
  try {
    return timingSafeEqual(Buffer.from(aHex, 'hex'), Buffer.from(bHex, 'hex'));
  } catch {
    return false;
  }
}

function rateLimitError(message, retryAfterSeconds) {
  const error = new RequestError(429, message);
  error.retryAfter = Math.max(1, Math.ceil(retryAfterSeconds));
  return error;
}

class WindowRateLimit {
  constructor(windowMs) {
    this.windowMs = windowMs;
    this.entries = new Map();
    const timer = setInterval(() => {
      const current = Date.now();
      for (const [key, entry] of this.entries) {
        if (entry.expires <= current) this.entries.delete(key);
      }
    }, Math.max(windowMs, 60_000));
    timer.unref();
  }

  check(key, limit, message) {
    const current = Date.now();
    let entry = this.entries.get(key);
    if (!entry || entry.expires <= current) {
      if (this.entries.size >= 10_000 && !entry) {
        throw rateLimitError(message, Math.ceil(this.windowMs / 1000));
      }
      entry = { count: 0, expires: current + this.windowMs };
      this.entries.set(key, entry);
    }
    if (entry.count >= limit) {
      throw rateLimitError(message, (entry.expires - current) / 1000);
    }
    entry.count++;
  }
}

function requirePrimaryAdmin(actor) {
  if (!isPrimaryAdmin(actor)) {
    throw new RequestError(403, '仅超级管理员可以管理开放 API 密钥。');
  }
}

function parseOwnerWhitelist(value) {
  if (value == null || value === '') return [];
  const raw = Array.isArray(value) ? value : String(value).split(/[,，、\r\n]+/);
  const list = [...new Set(raw.map(item => String(item ?? '').trim()).filter(Boolean))];
  if (list.length > 50) throw new RequestError(400, '限定负责人最多填写 50 人。');
  for (const name of list) {
    if (name.length > 40) throw new RequestError(400, '负责人姓名长度不能超过 40 个字符。');
  }
  return list;
}

function parseExpiry(expiresDays) {
  if (expiresDays == null || expiresDays === '') return null;
  const days = Number(expiresDays);
  if (!Number.isSafeInteger(days) || days < 1 || days > 3650) {
    throw new RequestError(400, '有效期须为 1 到 3650 天之间的整数，或选择永不过期。');
  }
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

function publicTokenRow(token, db, profilesByUserId, usersById) {
  const user = usersById.get(token.user_id) ?? null;
  const profile = profilesByUserId.get(token.user_id) ?? null;
  const userActive = Boolean(user && !user.must_change_pwd && profile?.status !== '已离职');
  const expired = Boolean(token.expires_at && Date.parse(token.expires_at) <= Date.now());
  let status = 'active';
  if (token.revoked_at) status = 'revoked';
  else if (expired) status = 'expired';
  else if (!userActive) status = 'user_unavailable';

  return {
    id: token.id,
    name: token.name,
    prefix: token.prefix,
    user_id: token.user_id,
    account: user?.account ?? token.account ?? null,
    user_name: profile?.display_name || user?.name || token.user_name || null,
    user_active: userActive,
    scopes: Array.isArray(token.scopes) ? [...token.scopes] : [OPEN_API_READ_SCOPE],
    allowed_owner_names: Array.isArray(token.allowed_owner_names) ? [...token.allowed_owner_names] : [],
    expires_at: token.expires_at ?? null,
    revoked_at: token.revoked_at ?? null,
    created_at: token.created_at ?? null,
    last_used_at: token.last_used_at ?? null,
    status
  };
}

export function openOpenApi(store, records, options = {}) {
  const tokenLimit = options.tokenRateLimit ?? TOKEN_RATE_LIMIT;
  const tokenWindowMs = options.tokenRateWindowMs ?? TOKEN_RATE_WINDOW_MS;
  const invalidIpLimit = options.invalidIpLimit ?? INVALID_IP_LIMIT;
  const tokenRateLimiter = new WindowRateLimit(tokenWindowMs);
  const invalidIpLimiter = new WindowRateLimit(INVALID_IP_WINDOW_MS);
  const lastUsedFlushedAt = new Map();

  function recordLastUsed(tokenId) {
    const current = Date.now();
    const prev = lastUsedFlushedAt.get(tokenId) ?? 0;
    if (current - prev < LAST_USED_THROTTLE_MS) return;
    lastUsedFlushedAt.set(tokenId, current);
    const stamp = new Date(current).toISOString();
    store.update(db => {
      const target = (db.openApiTokens ?? []).find(item => item.id === tokenId);
      if (target) target.last_used_at = stamp;
    });
  }

  return {
    listTokens(actor) {
      requirePrimaryAdmin(actor);
      const db = store.read();
      const usersById = new Map(db.users.map(user => [user.id, user]));
      const profilesByUserId = new Map(db.profiles.map(profile => [profile.owner_id, profile]));
      const tokens = [...(db.openApiTokens ?? [])]
        .sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
        .map(token => publicTokenRow(token, db, profilesByUserId, usersById));
      const users = db.users
        .filter(account => profilesByUserId.get(account.id)?.status !== '已离职' && !account.must_change_pwd)
        .map(account => {
          const profile = profilesByUserId.get(account.id);
          return {
            id: account.id,
            account: account.account,
            name: profile?.display_name || account.name,
            team: profile?.team || '',
            role: isPrimaryAdmin(account) ? '超级管理员' : (userPermissions(account).length ? '已授权成员' : '成员')
          };
        })
        .sort((a, b) => String(a.account).localeCompare(String(b.account), 'zh-CN'));
      return { tokens, users };
    },

    createToken(actor, { name, userId, allowedOwnerNames, expiresDays } = {}) {
      requirePrimaryAdmin(actor);
      const label = typeof name === 'string' ? name.trim() : '';
      if (!label || label.length > 80) {
        throw new RequestError(400, '请填写 1 到 80 个字符的密钥用途名称。');
      }
      const targetUserId = Number(userId);
      if (!Number.isSafeInteger(targetUserId) || targetUserId < 1) {
        throw new RequestError(400, '请选择有效的绑定成员账号。');
      }
      const ownerWhitelist = parseOwnerWhitelist(allowedOwnerNames);
      const expiresAt = parseExpiry(expiresDays);
      const plain = TOKEN_PREFIX + randomBytes(32).toString('hex');
      const tokenHash = hashToken(plain);
      const prefix = plain.slice(0, 16);

      const publicRow = store.update(db => {
        const user = db.users.find(item => item.id === targetUserId);
        if (!user) throw new RequestError(404, '未找到所选成员账号。');
        const profile = db.profiles.find(item => item.owner_id === targetUserId) ?? null;
        if (profile?.status === '已离职') {
          throw new RequestError(409, '已离职成员账号不可绑定 API 密钥。');
        }
        if (user.must_change_pwd) {
          throw new RequestError(409, '该账号尚未完成首次密码修改，请先登录后再绑定。');
        }
        if (!Array.isArray(db.openApiTokens)) db.openApiTokens = [];
        const nextId = Number.isSafeInteger(db.seq.openApiToken) ? db.seq.openApiToken : 1;
        db.seq.openApiToken = nextId + 1;
        const row = {
          id: nextId,
          name: label,
          prefix,
          token_hash: tokenHash,
          user_id: user.id,
          account: user.account,
          user_name: profile?.display_name || user.name,
          scopes: [OPEN_API_READ_SCOPE],
          allowed_owner_names: ownerWhitelist,
          expires_at: expiresAt,
          revoked_at: null,
          created_at: now(),
          created_by_id: actor.id,
          last_used_at: null
        };
        db.openApiTokens.push(row);
        return publicTokenRow(
          row,
          db,
          new Map(db.profiles.map(item => [item.owner_id, item])),
          new Map(db.users.map(item => [item.id, item]))
        );
      });

      return { token: publicRow, secret: plain };
    },

    revokeToken(actor, { tokenId } = {}) {
      requirePrimaryAdmin(actor);
      const id = Number(tokenId);
      if (!Number.isSafeInteger(id) || id < 1) {
        throw new RequestError(400, '密钥编号无效。');
      }
      const publicRow = store.update(db => {
        const row = (db.openApiTokens ?? []).find(item => item.id === id);
        if (!row) throw new RequestError(404, '未找到此 API 密钥。');
        if (!row.revoked_at) row.revoked_at = now();
        return publicTokenRow(
          row,
          db,
          new Map(db.profiles.map(item => [item.owner_id, item])),
          new Map(db.users.map(item => [item.id, item]))
        );
      });
      lastUsedFlushedAt.delete(id);
      return { token: publicRow };
    },

    authenticate(req, clientIp) {
      const header = req.headers.authorization;
      const match = typeof header === 'string' ? header.match(/^Bearer\s+(\S+)$/i) : null;
      if (!match) {
        invalidIpLimiter.check(String(clientIp || 'unknown'), invalidIpLimit, '鉴权失败次数过多，请稍后重试。');
        throw new RequestError(401, '缺少有效的 Authorization: Bearer <API_TOKEN> 请求头。');
      }
      const digest = hashToken(match[1]);
      const db = store.read();
      const matched = (db.openApiTokens ?? []).find(item => hashesEqual(item.token_hash, digest)) ?? null;
      if (!matched) {
        invalidIpLimiter.check(String(clientIp || 'unknown'), invalidIpLimit, '鉴权失败次数过多，请稍后重试。');
        throw new RequestError(401, 'API Token 无效。');
      }
      if (matched.revoked_at) {
        throw new RequestError(401, 'API Token 已被吊销。');
      }
      if (matched.expires_at && Date.parse(matched.expires_at) <= Date.now()) {
        throw new RequestError(401, 'API Token 已过期。');
      }
      const user = db.users.find(item => item.id === matched.user_id) ?? null;
      const profile = user ? (db.profiles.find(item => item.owner_id === user.id) ?? null) : null;
      if (!user || user.must_change_pwd || profile?.status === '已离职') {
        throw new RequestError(401, 'API Token 绑定的账号已停用或不可用。');
      }

      tokenRateLimiter.check(`token:${matched.id}`, tokenLimit, '请求过于频繁，请稍后重试。');
      recordLastUsed(matched.id);

      return { token: matched, user, profile };
    },

    health() {
      return { status: 'ok', time: new Date().toISOString() };
    },

    me(auth) {
      return {
        account: auth.user.account,
        name: auth.profile?.display_name || auth.user.name,
        user_id: auth.user.id,
        scopes: Array.isArray(auth.token.scopes) ? [...auth.token.scopes] : [OPEN_API_READ_SCOPE],
        allowed_owner_names: Array.isArray(auth.token.allowed_owner_names) ? [...auth.token.allowed_owner_names] : [],
        expires_at: auth.token.expires_at ?? null
      };
    },

    tasks(auth, params = {}) {
      if (!Array.isArray(auth.token.scopes) || !auth.token.scopes.includes(OPEN_API_READ_SCOPE)) {
        throw new RequestError(403, '该 API Token 无任务读取权限。');
      }
      return records.openApiTasks(auth.user, params, {
        allowedOwnerNames: auth.token.allowed_owner_names
      });
    },

    workload(auth, params = {}) {
      if (!Array.isArray(auth.token.scopes) || !auth.token.scopes.includes(OPEN_API_READ_SCOPE)) {
        throw new RequestError(403, '该 API Token 无工作量读取权限。');
      }
      return records.openApiWorkload(auth.user, params, {
        allowedOwnerNames: auth.token.allowed_owner_names
      });
    }
  };
}
