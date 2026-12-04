import { readFile } from 'node:fs/promises';
import { describeWorkSchedule, PRIORITY_RESPONSE_HOURS, TASK_KINDS } from '../public/task-planning.mjs';
import { RequestError } from './store.mjs';

function chatMessages(messages) {
  if (!Array.isArray(messages) || messages.length > 9 || messages.length % 2 !== 1) {
    throw new RequestError(400, '请发送一条问题。');
  }
  return messages.map((message, index) => {
    const role = index % 2 === 0 ? 'user' : 'assistant';
    const limit = role === 'user' ? 2000 : 4000;
    const content = typeof message?.content === 'string' ? message.content.trim() : '';
    if (message?.role !== role || !content || content.length > limit) {
      throw new RequestError(400, '问答内容无效或过长。');
    }
    return { role, content };
  });
}

export async function loadAiHelp(env, fetchCompletion = fetch) {
  const key = env.API_KEY?.trim();
  if (!key) return null;
  try {
    const base = new URL(env.BASE_URL?.trim() || 'https://api.deepseek.com');
    if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) throw new Error();
    if (!base.pathname.endsWith('/')) base.pathname += '/';
    const endpoint = new URL('chat/completions', base);
    const model = env.MODEL_ID?.trim() || 'deepseek-flash';
    const [manual, { default: MarkdownIt }] = await Promise.all([
      readFile(new URL('../docs/ai-help.md', import.meta.url), 'utf8'),
      import('markdown-it')
    ]);
    if (!manual.trim()) throw new Error();

    const systemPrompt = [
      '你是工程小管家的使用助手。用用户的语言回答使用问题，优先给出具体入口、步骤和适用权限。可以使用 Markdown。\n' +
        '以随版本发布的下面这份说明和当前规则为准。信息不够时说明不确定；不要猜测记录、编造规则、生成未知链接或声称已代用户操作。',
      manual,
      '## 当前程序规则\n' +
        '任务类型：' + Object.values(TASK_KINDS).join('、') + '\n' +
        '优先级与响应时限：' + Object.entries(PRIORITY_RESPONSE_HOURS)
          .map(([priority, hours]) => priority + ' ' + (hours == null ? '不设响应时限' : hours + ' 个工作小时')).join('、') + '\n' +
        describeWorkSchedule()
    ].join('\n\n');

    const markdown = new MarkdownIt({ html: false, breaks: true });
    markdown.validateLink = url => /^https?:\/\//i.test(url);
    markdown.renderer.rules.image = (tokens, index) => markdown.utils.escapeHtml(tokens[index].content);
    markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
      tokens[index].attrSet('target', '_blank');
      tokens[index].attrSet('rel', 'noopener noreferrer');
      return renderer.renderToken(tokens, index, options);
    };
    markdown.renderer.rules.table_open = () => '<div class="ai-help-table"><table>';
    markdown.renderer.rules.table_close = () => '</table></div>\n';

    return async (messages, signal) => {
      const history = chatMessages(messages);
      const timeout = AbortSignal.timeout(30_000);
      let answer;
      try {
        const response = await fetchCompletion(endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model,
            messages: [{ role: 'system', content: systemPrompt }, ...history],
            thinking: { type: 'disabled' },
            max_tokens: 1600
          }),
          signal: AbortSignal.any([signal, timeout])
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error();
        }
        const reply = (await response.json())?.choices?.[0]?.message?.content;
        answer = typeof reply === 'string' ? reply.trim() : '';
      } catch {
        if (timeout.aborted) throw new RequestError(504, 'AI 回答超时，请重试。');
        throw new RequestError(502, 'AI 暂时无法回答，请稍后重试。');
      }
      if (!answer) throw new RequestError(502, 'AI 未返回回答，请重试。');
      return { answer, html: markdown.render(answer) };
    };
  } catch {
    console.error('AI 问答未启用，请检查服务配置、功能说明和依赖。');
    return null;
  }
}
