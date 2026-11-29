import AiBot from '@wecom/aibot-node-sdk';
import { readWecomDirectConfig } from '../../backend/wecom-direct-notifications.mjs';
import { readBridgeConfig, startBridge } from './bridge.mjs';
import { startDirectNotifications } from './direct-notifications.mjs';

const secret = process.env.WECOM_BOT_SECRET?.trim();
const redact = value => secret ? String(value).replaceAll(secret, '[REDACTED]') : String(value);
const logger = {
  debug() {},
  info: message => console.info(redact(message)),
  warn: message => console.warn(redact(message)),
  error: message => console.error(redact(message))
};

try {
  let directConfig;
  if (process.env.WECOM_DM_MODE?.trim() === 'self_bot') {
    try { directConfig = readWecomDirectConfig(process.env); }
    catch (error) { logger.error('企微私聊未启用：' + error.message); }
  }
  const config = readBridgeConfig(process.env, Boolean(directConfig));
  if (!config) {
    console.info('FAE 企业微信 Bridge 已关闭。设置 WECOM_ENABLED=true 后重启服务。');
  } else {
    const client = new AiBot.WSClient({ ...config, maxReconnectAttempts: -1, logger });
    const stopNotifications = directConfig ? startDirectNotifications(client, directConfig, logger) : null;
    const stopBridge = startBridge(client, logger, () => {
      stopNotifications?.();
      process.exitCode = 1;
    });
    const stop = () => {
      stopNotifications?.();
      stopBridge();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }
} catch (error) {
  logger.error(error.message);
  process.exitCode = 1;
}
