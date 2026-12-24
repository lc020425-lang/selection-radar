import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp, ConfigProvider, theme } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import dayjs from 'dayjs';
import 'dayjs/locale/zh-cn';
import relativeTime from 'dayjs/plugin/relativeTime';
import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { isApiError } from './api/client';
import { qk } from './api/hooks';
import { App } from './App';
import { notify, setMessageInstance } from './lib/notify';
import './styles.css';

dayjs.extend(relativeTime);
dayjs.locale('zh-cn');

function handleError(err: unknown, silent: boolean) {
  if (isApiError(err) && err.status === 401) {
    // 会话失效：清空当前用户，登录守卫会跳到登录页
    queryClient.setQueryData(qk.me, null);
    return;
  }
  if (silent) return;
  notify.error(err instanceof Error ? err.message : '操作失败');
}

const queryClient: QueryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: (err, query) => handleError(err, Boolean(query.meta?.silent)),
  }),
  mutationCache: new MutationCache({
    onError: (err, _vars, _ctx, mutation) => handleError(err, Boolean(mutation.meta?.silent)),
  }),
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      refetchOnWindowFocus: false,
      retry: (count, err) => {
        if (isApiError(err) && err.status > 0 && err.status < 500) return false;
        return count < 1;
      },
    },
    mutations: { retry: false },
  },
});

function NotifyBridge() {
  const { message } = AntApp.useApp();
  useEffect(() => setMessageInstance(message), [message]);
  return null;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ConfigProvider
      locale={zhCN}
      theme={{
        algorithm: theme.defaultAlgorithm,
        token: {
          colorPrimary: '#2563eb',
          colorInfo: '#2563eb',
          borderRadius: 8,
          colorBgLayout: '#f4f6fa',
          fontFamily:
            "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Helvetica Neue', Arial, sans-serif",
        },
        components: {
          Layout: { headerBg: '#ffffff', headerHeight: 56, headerPadding: '0 24px' },
          Table: { headerBg: '#f8fafc', rowHoverBg: '#f5f8ff' },
          Card: { headerFontSize: 15 },
        },
      }}
    >
      <AntApp>
        <NotifyBridge />
        <QueryClientProvider client={queryClient}>
          <BrowserRouter>
            <App />
          </BrowserRouter>
        </QueryClientProvider>
      </AntApp>
    </ConfigProvider>
  </StrictMode>,
);
