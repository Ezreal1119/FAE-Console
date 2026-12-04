export function bindAiHelp(request) {
  const trigger = document.getElementById('nav-ai-help');
  const dialog = document.getElementById('ai-help-dialog');
  const transcript = dialog.querySelector('.ai-help-transcript');
  const log = dialog.querySelector('[role="log"]');
  const intro = dialog.querySelector('.ai-help-intro');
  const form = dialog.querySelector('form');
  const input = form.querySelector('textarea');
  const send = form.querySelector('[type="submit"]');
  const status = form.querySelector('[role="status"]');
  const error = form.querySelector('[role="alert"]');
  let history = [];
  let pending;

  function reset() {
    pending?.abort();
    pending = undefined;
    history = [];
    log.replaceChildren();
    intro.hidden = false;
    input.value = '';
    input.readOnly = false;
    send.disabled = false;
    status.textContent = '';
    error.textContent = '';
  }

  function createMessage(label, kind) {
    const entry = document.createElement('div');
    entry.className = 'ai-help-message ai-help-' + kind;
    const heading = document.createElement('strong');
    heading.textContent = label;
    const body = document.createElement('div');
    body.className = 'ai-help-message-body';
    entry.append(heading, body);
    return { entry, body };
  }

  trigger.addEventListener('click', () => {
    if (trigger.hidden || dialog.open) return;
    reset();
    dialog.showModal();
  });
  dialog.querySelector('.dialog-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { if (!dialog.open) reset(); });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const question = input.value.trim();
    if (!dialog.open || pending || !question) return;
    const controller = new AbortController();
    pending = controller;
    const user = { role: 'user', content: question };
    const { entry, body } = createMessage('你', 'question');
    body.textContent = question;
    intro.hidden = true;
    log.append(entry);
    transcript.scrollTop = transcript.scrollHeight;
    input.value = '';
    input.readOnly = true;
    send.disabled = true;
    error.textContent = '';
    status.textContent = '正在生成回答…';

    try {
      const result = await request('/api/ai/help', {
        method: 'POST', signal: controller.signal, body: { messages: [...history, user] }
      });
      if (pending !== controller || !dialog.open) return;
      const message = createMessage('AI 使用助手', 'answer');
      // The server renders Markdown with raw HTML disabled.
      message.body.innerHTML = result.html;
      log.append(message.entry);
      transcript.scrollTop = message.entry.offsetTop;
      history = [...history, user, { role: 'assistant', content: result.answer.slice(0, 4000) }].slice(-8);
    } catch (failure) {
      if (pending !== controller || !dialog.open) return;
      entry.remove();
      intro.hidden = log.childElementCount > 0;
      input.value = question;
      error.textContent = failure.message;
    } finally {
      if (pending === controller && dialog.open) {
        pending = undefined;
        input.readOnly = false;
        send.disabled = false;
        status.textContent = '';
        if (document.activeElement === document.body) input.focus({ preventScroll: true });
      }
    }
  });

  return enabled => {
    trigger.hidden = !enabled;
    if (!enabled && dialog.open) dialog.close();
  };
}
