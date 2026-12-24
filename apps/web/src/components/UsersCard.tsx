import { KeyOutlined, PlusOutlined, SafetyCertificateOutlined, TeamOutlined, UserOutlined } from '@ant-design/icons';
import type { UserCreateInput, UserRole, UserRow, UserUpdateInput } from '@radar/contracts';
import { USER_ROLE_LABELS } from '@radar/contracts';
import type { TableColumnsType } from 'antd';
import {
  Alert,
  Button,
  Card,
  Form,
  Input,
  Modal,
  Popconfirm,
  Radio,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
} from 'antd';
import { useState } from 'react';
import { useCreateUser, useDeleteUser, useMe, useUpdateUser, useUsers } from '../api/hooks';
import { TimeAgo } from './common';
import { fmtDateTime } from '../lib/format';
import { notify } from '../lib/notify';

export function UsersCard() {
  const me = useMe();
  const usersQ = useUsers();
  const createUser = useCreateUser();
  const updateUser = useUpdateUser();
  const deleteUser = useDeleteUser();

  const [createOpen, setCreateOpen] = useState(false);
  const [editing, setEditing] = useState<UserRow | null>(null);
  const [createForm] = Form.useForm<UserCreateInput>();
  const [editForm] = Form.useForm<UserUpdateInput>();

  const currentUserId = me.data?.id ?? 0;

  const openEdit = (u: UserRow) => {
    setEditing(u);
    editForm.setFieldsValue({
      displayName: u.displayName ?? '',
      role: u.role,
      newPassword: '',
    });
  };

  const columns: TableColumnsType<UserRow> = [
    {
      title: '登录账号 / 姓名备注',
      key: 'username',
      width: 210,
      render: (_, u) => (
        <div>
          <Space size={6}>
            <span style={{ fontWeight: 600 }}>{u.username}</span>
            {u.id === currentUserId && (
              <Tag color="geekblue" className="mini-tag">
                当前登录
              </Tag>
            )}
          </Space>
          <div className="cell-sub">{u.displayName || <span className="muted">未填备注姓名</span>}</div>
        </div>
      ),
    },
    {
      title: '角色权限',
      dataIndex: 'role',
      width: 130,
      render: (r: UserRole) =>
        r === 'admin' ? (
          <Tag color="blue" icon={<SafetyCertificateOutlined />}>
            {USER_ROLE_LABELS.admin}
          </Tag>
        ) : (
          <Tag color="green" icon={<UserOutlined />}>
            {USER_ROLE_LABELS.user}
          </Tag>
        ),
    },
    {
      title: '私有选品笔记',
      dataIndex: 'notesCount',
      width: 115,
      align: 'center',
      render: (n: number) => (n > 0 ? `${n} 条` : <span className="muted">0</span>),
    },
    {
      title: '最近登录',
      dataIndex: 'lastLoginAt',
      width: 130,
      render: (v: string | null) => (v ? <TimeAgo iso={v} /> : <span className="muted">尚未登录</span>),
    },
    {
      title: '创建时间',
      dataIndex: 'createdAt',
      width: 125,
      render: (v: string) => <span className="muted">{fmtDateTime(v)}</span>,
    },
    {
      title: '状态',
      dataIndex: 'enabled',
      width: 80,
      render: (v: boolean, u) => (
        <Tooltip title={u.id === currentUserId ? '不能停用当前登录的管理员账号' : v ? '点击停用（立即踢下线）' : '点击恢复启用'}>
          <Switch
            size="small"
            checked={v}
            disabled={u.id === currentUserId}
            onChange={(checked) =>
              updateUser.mutate(
                { id: u.id, body: { enabled: checked } },
                { onSuccess: () => notify.success(checked ? `已启用账号 ${u.username}` : `已停用账号 ${u.username}`) },
              )
            }
          />
        </Tooltip>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 155,
      render: (_, u) => (
        <Space size={4}>
          <Button type="link" size="small" icon={<KeyOutlined />} style={{ padding: '0 4px' }} onClick={() => openEdit(u)}>
            编辑 / 重置密码
          </Button>
          {u.id !== currentUserId && (
            <Popconfirm
              title={`确认删除账号「${u.username}」？`}
              description="删除后该租户名下的私有关注与备注也会一并清除（共享商品库不受影响）。"
              okText="删除"
              okButtonProps={{ danger: true }}
              onConfirm={() => deleteUser.mutate(u.id, { onSuccess: () => notify.success('账号已删除') })}
            >
              <Button type="link" size="small" danger style={{ padding: '0 4px' }}>
                删除
              </Button>
            </Popconfirm>
          )}
        </Space>
      ),
    },
  ];

  return (
    <Card
      id="users"
      className="section-card users-card"
      title={
        <Space size={8} wrap>
          <TeamOutlined />
          <span>多租户账号与权限管理</span>
          <Tag color="blue" style={{ margin: 0 }}>{usersQ.data?.length ?? 0} 个账号</Tag>
        </Space>
      }
      extra={
        <Button
          type="primary"
          size="small"
          icon={<PlusOutlined />}
          onClick={() => {
            createForm.resetFields();
            createForm.setFieldsValue({ role: 'user' });
            setCreateOpen(true);
          }}
        >
          新建账号
        </Button>
      }
    >
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 14 }}
        message="权限与租户数据隔离说明"
        description={
          <div style={{ fontSize: 13 }}>
            <div>
              <b>普通用户（User）：</b>登录后呈现纯净的 <b>「选品库」</b>、<b>「竞品店铺」</b> 与 <b>「AI 智选」</b>，可直接浏览选品库、跟踪竞品店铺动销、导出 CSV 并使用 AI 问答 / 同款聚类 / 单品三合一深挖；<b>完全隐藏且后端拦截</b>采集调度、代理池、API 密钥与系统管理接口。每位用户拥有<b>独立隔离</b>的「我的关注」、备注、标签、1688 成本毛利试算与 AI 分析历史。
            </div>
            <div style={{ marginTop: 4 }}>
              <b>管理员（Admin）：</b>拥有完整权限，管理采集引擎、买家登录账号池、代理 IP 池、AI 网关密钥、汇率、系统参数与多租户账号。
            </div>
          </div>
        }
      />

      <Table<UserRow>
        rowKey="id"
        size="small"
        columns={columns}
        dataSource={usersQ.data ?? []}
        loading={usersQ.isPending}
        scroll={{ x: 'max-content' }}
        pagination={{ pageSize: 10, hideOnSinglePage: true, size: 'small' }}
      />

      {/* 新建账号弹窗 */}
      <Modal
        open={createOpen}
        title="新建租户 / 团队账号"
        okText="创建账号"
        onCancel={() => setCreateOpen(false)}
        confirmLoading={createUser.isPending}
        onOk={async () => {
          const v = await createForm.validateFields();
          createUser.mutate(
            {
              username: v.username.trim(),
              displayName: v.displayName?.trim() || null,
              password: v.password,
              role: v.role,
            },
            {
              onSuccess: (created) => {
                notify.success(`已创建${created.role === 'admin' ? '管理员' : '普通用户'}账号：${created.username}`);
                setCreateOpen(false);
              },
            },
          );
        }}
        destroyOnClose
      >
        <Form<UserCreateInput> form={createForm} layout="vertical" requiredMark="optional">
          <Form.Item
            name="username"
            label="登录账号（用户名）"
            rules={[
              { required: true, whitespace: true, message: '请输入登录用户名' },
              { min: 2, max: 40, message: '长度 2~40 个字符' },
            ]}
          >
            <Input placeholder="例如：user01 或 xiaowang" autoComplete="off" />
          </Form.Item>
          <Form.Item name="displayName" label="姓名 / 部门备注（可选）">
            <Input placeholder="例如：选品运营 - 小王" autoComplete="off" />
          </Form.Item>
          <Form.Item
            name="password"
            label="初始登录密码"
            rules={[
              { required: true, message: '请设置初始密码' },
              { min: 6, message: '密码至少 6 位' },
            ]}
            extra="员工登录后可在右上角个人菜单自行修改密码。"
          >
            <Input.Password placeholder="至少 6 位" autoComplete="new-password" />
          </Form.Item>
          <Form.Item name="role" label="账号角色权限" rules={[{ required: true }]}>
            <Radio.Group>
              <Space direction="vertical">
                <Radio value="user">
                  <b>普通用户</b> — 仅查看选品数据 + 使用 AI 智选（隐藏采集引擎、代理池、API 密钥与后台管理）
                </Radio>
                <Radio value="admin">
                  <b>管理员</b> — 全部权限（包含采集调度、代理 IP、AI 接口配置与多租户账号管理）
                </Radio>
              </Space>
            </Radio.Group>
          </Form.Item>
        </Form>
      </Modal>

      {/* 编辑账号 / 重置密码弹窗 */}
      <Modal
        open={editing != null}
        title={editing ? `编辑账号：${editing.username}` : '编辑账号'}
        okText="保存修改"
        onCancel={() => setEditing(null)}
        confirmLoading={updateUser.isPending}
        onOk={async () => {
          if (!editing) return;
          const v = await editForm.validateFields();
          const patch: UserUpdateInput = {
            displayName: v.displayName?.trim() || null,
            role: v.role,
            ...(v.newPassword?.trim() ? { newPassword: v.newPassword.trim() } : {}),
          };
          updateUser.mutate(
            { id: editing.id, body: patch },
            {
              onSuccess: () => {
                notify.success('账号信息已更新');
                setEditing(null);
              },
            },
          );
        }}
        destroyOnClose
      >
        <Form<UserUpdateInput> form={editForm} layout="vertical" requiredMark="optional">
          <Form.Item name="displayName" label="姓名 / 部门备注">
            <Input placeholder="例如：选品运营 - 小王" />
          </Form.Item>
          <Form.Item
            name="role"
            label="角色权限"
            extra={editing?.id === currentUserId ? '当前正在登录的管理员不可将自己降为普通用户' : undefined}
          >
            <Radio.Group disabled={editing?.id === currentUserId}>
              <Radio value="user">普通用户（看数据 + 用 AI）</Radio>
              <Radio value="admin">管理员（全权限）</Radio>
            </Radio.Group>
          </Form.Item>
          <Form.Item
            name="newPassword"
            label="重置密码（留空则不修改原密码）"
            rules={[{ min: 6, message: '新密码至少 6 位' }]}
            extra="填写保存后，该账号之前的登录会话会立即失效。"
          >
            <Input.Password placeholder="留空保持原密码不变" autoComplete="new-password" />
          </Form.Item>
        </Form>
      </Modal>
    </Card>
  );
}
