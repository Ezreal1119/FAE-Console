import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { RequestError } from './store.mjs';

const lifetimeMs = 24 * 60 * 60_000;
const leaseMs = 60_000;
const retryDelays = [15_000, 60_000, 300_000];
const userIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,63}$/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = value => createHash('sha256').update(value).digest();

export function readWecomDirectConfig(env) {
  const mode = env.WECOM_DM_MODE?.trim() || 'off';
  if (mode === 'off') return null;
  if (!['shared_bot', 'self_bot'].includes(mode)) throw new Error('WECOM_DM_MODE 须为 off、shared_bot 或 self_bot。');
  const token = env.WECOM_DM_API_TOKEN?.trim();
  if (!/^[\x21-\x7e]{32,256}$/.test(token ?? '')) throw new Error('请配置有效的 WECOM_DM_API_TOKEN（至少 32 字符）。');
  const port = Number(env.WECOM_DM_PORT || 4174);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('WECOM_DM_PORT 无效。');
  const testUserId = env.WECOM_DM_TEST_USER_ID?.trim();
  if (testUserId && !userIdPattern.test(testUserId)) throw new Error('WECOM_DM_TEST_USER_ID 无效。');
  return { mode, token, port, testUserId };
}

function boundRecipient(db, userId) {
  const recipient = db.users.find(user => user.id === userId)?.wecom_userid;
  if (!userIdPattern.test(recipient ?? '') || db.profiles.some(person => person.owner_id === userId && person.status === '已离职')) return null;
  return recipient;
}

function renderNotice(message) {
  const url = new URL('https://fae-work-console.patrick-shenzhen.cn/');
  if (message.target_type === 'task' && Number.isSafeInteger(message.target_id)) url.searchParams.set('task', message.target_id);
  const summary = Array.from([message.title, message.body].filter(Boolean).join('\n')).slice(0, 750).join('')
    .replace(/[\\<>`*_~[\]]/g, '\\$&');
  return `【工程小管家】\n${summary}\n\n[查看通知](${url.href})`;
}

export function openWecomDirectNotifications(store, config, clock = Date.now) {
  const authHeader = digest('Bearer ' + config.token);
  const allowed = recipient => !config.testUserId || recipient === config.testUserId;
  const ready = (job, now) => job.status === 'pending' && job.availableAt <= now && (!job.leaseUntil || job.leaseUntil <= now);

  return {
    authorize(header) {
      return typeof header === 'string' && timingSafeEqual(digest(header), authHeader);
    },

    enqueue(db, message) {
      const recipient = boundRecipient(db, message.recipient_id);
      if (!recipient || !allowed(recipient)) return;
      const timestamp = clock();
      (db.wecomDirectDeliveries ??= []).push({
        id: randomUUID(), messageId: message.id, accountId: message.recipient_id, recipient,
        text: renderNotice(message), status: 'pending', attempts: 0, availableAt: timestamp, expiresAt: timestamp + lifetimeMs
      });
    },

    claim() {
      const now = clock();
      if (!store.read().wecomDirectDeliveries?.some(job => job.expiresAt <= now || ready(job, now))) return { notice: null };
      return store.update(db => {
        db.wecomDirectDeliveries = db.wecomDirectDeliveries.filter(job => job.expiresAt > now);
        for (const job of db.wecomDirectDeliveries) {
          if (!ready(job, now)) continue;
          if (!allowed(job.recipient) || boundRecipient(db, job.accountId) !== job.recipient) {
            job.status = 'skipped';
            continue;
          }
          job.claim = randomUUID();
          job.leaseUntil = now + leaseMs;
          return { notice: { id: job.id, claim: job.claim, recipient: job.recipient, text: job.text } };
        }
        return { notice: null };
      });
    },

    acknowledge({ id, claim, outcome }) {
      if (typeof id !== 'string' || !uuidPattern.test(id) || typeof claim !== 'string' || !uuidPattern.test(claim) ||
          !['sent', 'retry'].includes(outcome)) throw new RequestError(400, '通知回执参数无效。');
      const job = store.read().wecomDirectDeliveries?.find(item => item.id === id);
      const now = clock();
      if (job?.claim === claim && job.status === 'sent' && outcome === 'sent') return {};
      if (!job || job.claim !== claim || job.status !== 'pending' || job.leaseUntil <= now || job.expiresAt <= now) {
        throw new RequestError(409, '通知领取已失效。');
      }
      return store.update(db => {
        const current = db.wecomDirectDeliveries.find(item => item.id === id);
        if (outcome === 'sent') {
          current.status = 'sent';
        } else {
          const delay = retryDelays[current.attempts++];
          if (delay === undefined) current.status = 'failed';
          else current.availableAt = now + delay;
          delete current.claim;
          delete current.leaseUntil;
        }
        return {};
      });
    }
  };
}
