import { App, message as staticMessage } from 'antd';

type MessageInstance = ReturnType<typeof App.useApp>['message'];

/**
 * 全局提示。<NotifyBridge /> 挂载后换成 App.useApp() 的实例（可读取主题），之前用静态方法兜底。
 */
let current: MessageInstance = staticMessage;

export function setMessageInstance(instance: MessageInstance) {
  current = instance;
}

export const notify = {
  success: (text: string) => void current.success(text),
  error: (text: string) => void current.error(text),
  info: (text: string) => void current.info(text),
  warning: (text: string) => void current.warning(text),
};
