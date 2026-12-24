import { LockOutlined, UserOutlined } from '@ant-design/icons';
import { Alert, Button, Card, Form, Input, Typography } from 'antd';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { useLogin, useMe } from '../api/hooks';

export function LoginPage() {
  const me = useMe();
  const login = useLogin();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const rawNext = params.get('next');
  const next = rawNext && rawNext.startsWith('/') && !rawNext.startsWith('//') && !rawNext.startsWith('/login') ? rawNext : '/discover';

  if (me.data) return <Navigate to={next} replace />;

  return (
    <div className="login-page">
      <Card className="login-card" variant="borderless">
        <div className="login-brand">
          <svg width="40" height="40" viewBox="0 0 32 32" aria-hidden>
            <rect width="32" height="32" rx="8" fill="#2563eb" />
            <circle cx="16" cy="16" r="9" fill="none" stroke="#fff" strokeWidth="2.5" />
            <path d="M16 16 L23 9" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" />
            <circle cx="16" cy="16" r="2.6" fill="#fff" />
          </svg>
          <div>
            <Typography.Title level={3} style={{ margin: 0 }}>
              选品雷达
            </Typography.Title>
            <Typography.Text type="secondary">跨境电商榜单追踪与选品工作台</Typography.Text>
          </div>
        </div>
        {login.isError && (
          <Alert
            type="error"
            showIcon
            style={{ marginBottom: 16 }}
            message={login.error instanceof Error ? login.error.message : '登录失败'}
          />
        )}
        <Form
          layout="vertical"
          size="large"
          requiredMark={false}
          onFinish={(values: { username: string; password: string }) =>
            login.mutate(values, { onSuccess: () => navigate(next, { replace: true }) })
          }
        >
          <Form.Item name="username" label="用户名" rules={[{ required: true, message: '请输入用户名' }]}>
            <Input prefix={<UserOutlined />} autoComplete="username" autoFocus />
          </Form.Item>
          <Form.Item name="password" label="密码" rules={[{ required: true, message: '请输入密码' }]}>
            <Input.Password prefix={<LockOutlined />} autoComplete="current-password" />
          </Form.Item>
          <Button type="primary" htmlType="submit" block loading={login.isPending}>
            登录
          </Button>
        </Form>
      </Card>
    </div>
  );
}
