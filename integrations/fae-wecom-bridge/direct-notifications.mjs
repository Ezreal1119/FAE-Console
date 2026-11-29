const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const userIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,63}$/;

export function startDirectNotifications(client, { port, token }, logger) {
  const base = `http://127.0.0.1:${port}/internal/wecom-dm/self_bot`;
  const controller = new AbortController();
  const sent = new Map();
  let authenticated = false;
  let active;
  let unavailable = false;

  async function request(operation, body) {
    const response = await fetch(base + '/' + operation, {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3000)])
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('通知接口不可用。');
    }
    return response.json();
  }

  async function deliver() {
    const { notice } = await request('claim', {});
    if (!notice || !authenticated || controller.signal.aborted) return;
    if (!uuidPattern.test(notice.id) || !uuidPattern.test(notice.claim) || !userIdPattern.test(notice.recipient) ||
        typeof notice.text !== 'string' || !notice.text.trim() || Buffer.byteLength(notice.text) > 4096) {
      throw new Error('通知内容无效。');
    }
    const now = Date.now();
    for (const [id, expiresAt] of sent) if (expiresAt <= now) sent.delete(id);
    let outcome = 'sent';
    if (!sent.has(notice.id)) {
      try {
        await client.sendMessage(notice.recipient, { msgtype: 'markdown', markdown: { content: notice.text } });
        sent.set(notice.id, now + 24 * 60 * 60_000);
      } catch {
        outcome = 'retry';
      }
    }
    await request('ack', { id: notice.id, claim: notice.claim, outcome });
  }

  function pump() {
    if (!authenticated || active || controller.signal.aborted) return;
    active = deliver().then(() => { unavailable = false; }, () => {
      if (!unavailable && !controller.signal.aborted) logger.warn('企微私聊暂不可用，待发送通知将保留。');
      unavailable = true;
    }).finally(() => { active = undefined; });
  }

  client.on('authenticated', () => { authenticated = true; pump(); });
  client.on('disconnected', () => { authenticated = false; });
  const timer = setInterval(pump, 5000);
  timer.unref();
  return function stop() {
    clearInterval(timer);
    controller.abort();
  };
}
