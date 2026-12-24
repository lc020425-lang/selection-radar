import { ApiOutlined, ExclamationCircleOutlined, PlusOutlined, ReloadOutlined, SaveOutlined, ThunderboltOutlined } from '@ant-design/icons';
import type { AiConfigUpdate, AiTestResponse, ExchangeRate, Settings, WebSearchPluginId } from '@radar/contracts';
import { WEB_SEARCH_PLUGINS_META } from '@radar/contracts';
import type { TableColumnsType } from 'antd';
import {
  Alert,
  Button,
  Card,
  Col,
  Form,
  Input,
  InputNumber,
  Modal,
  Row,
  Segmented,
  Select,
  Skeleton,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
} from 'antd';
import { useEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router-dom';
import type { EventRow } from '../api/hooks';
import {
  useAiConfig,
  useChangePassword,
  useEvents,
  usePurge,
  useRates,
  useSaveAiConfig,
  useSaveRates,
  useSaveSettings,
  useSettings,
  useTestAi,
} from '../api/hooks';
import { TimeAgo } from '../components/common';
import { UsersCard } from '../components/UsersCard';
import { fmtDateTime, fmtFullTime } from '../lib/format';
import { notify } from '../lib/notify';

// ---------------------------------------------------------------- 采集与指标设置

function FieldHint({ children }: { children: string }) {
  return <span className="field-hint">{children}</span>;
}

function SettingsForm() {
  const settings = useSettings();
  const save = useSaveSettings();
  const [form] = Form.useForm<Settings>();

  useEffect(() => {
    if (settings.data) form.setFieldsValue(settings.data);
  }, [settings.data, form]);

  if (settings.isPending) return <Skeleton active paragraph={{ rows: 8 }} />;

  return (
    <Form<Settings>
      form={form}
      layout="vertical"
      onFinish={(v) => {
        const p = v.collector.pacing;
        if (p.scrollMinPx > p.scrollMaxPx) return notify.error('最小滚动距离不能大于最大值');
        if (p.waitMinMs > p.waitMaxMs) return notify.error('最短等待不能大于最长等待');
        save.mutate(
          { ...v, collector: { ...v.collector, riskKeywords: (v.collector.riskKeywords ?? []).map((k) => k.trim()).filter(Boolean) } },
          { onSuccess: () => notify.success('设置已保存，指标会在后台按新规则重算') },
        );
      }}
    >
      <Card title="采集节奏与风控识别" id="pacing" className="section-card" extra={<FieldHint>下次执行采集任务时生效</FieldHint>}>
        <div className="muted" style={{ marginBottom: 16 }}>
          模拟人工浏览：每次随机滚动一段距离，再随机等待一会。数值越保守越不容易触发风控，但采集更慢。
        </div>
        <Row gutter={24}>
          <Col xs={24} md={12}>
            <Form.Item label="每次滚动距离（像素）" required>
              <Space size={8} align="center">
                <Form.Item name={['collector', 'pacing', 'scrollMinPx']} noStyle rules={[{ required: true }]}>
                  <InputNumber min={100} max={5000} step={50} placeholder="最小" style={{ width: 130 }} />
                </Form.Item>
                <span className="muted">~</span>
                <Form.Item name={['collector', 'pacing', 'scrollMaxPx']} noStyle rules={[{ required: true }]}>
                  <InputNumber min={100} max={5000} step={50} placeholder="最大" style={{ width: 130 }} />
                </Form.Item>
                <span className="muted">px</span>
              </Space>
            </Form.Item>
          </Col>
          <Col xs={24} md={12}>
            <Form.Item label="每次滚动后等待（毫秒）" required>
              <Space size={8} align="center">
                <Form.Item name={['collector', 'pacing', 'waitMinMs']} noStyle rules={[{ required: true }]}>
                  <InputNumber min={300} max={60000} step={100} placeholder="最短" style={{ width: 130 }} />
                </Form.Item>
                <span className="muted">~</span>
                <Form.Item name={['collector', 'pacing', 'waitMaxMs']} noStyle rules={[{ required: true }]}>
                  <InputNumber min={300} max={60000} step={100} placeholder="最长" style={{ width: 130 }} />
                </Form.Item>
                <span className="muted">ms</span>
              </Space>
            </Form.Item>
          </Col>
          <Col xs={24} md={6}>
            <Form.Item
              name={['collector', 'pacing', 'idleScrollsBeforeEnd']}
              label="判定到底"
              rules={[{ required: true }]}
              extra="连续多少次滚动没有新商品，就认为本页结束"
            >
              <InputNumber min={2} max={50} addonAfter="次" style={{ width: '100%' }} />
            </Form.Item>
          </Col>
          <Col xs={24} md={6}>
            <Form.Item
              name={['collector', 'pacing', 'pageLoadTimeoutSec']}
              label="页面加载超时"
              rules={[{ required: true }]}
              extra="超过这个时间页面还没出商品就算失败"
            >
              <InputNumber min={10} max={300} addonAfter="秒" style={{ width: '100%' }} />
            </Form.Item>
          </Col>
          <Col xs={24} md={6}>
            <Form.Item
              name={['collector', 'pacing', 'blockedCooldownMin']}
              label="风控冷却"
              rules={[{ required: true }]}
              extra="遇到验证码 / 风控后暂停自动采集的时长"
            >
              <InputNumber min={0} max={1440} addonAfter="分钟" style={{ width: '100%' }} />
            </Form.Item>
          </Col>
          <Col xs={24} md={6}>
            <Form.Item
              name={['collector', 'pacing', 'betweenRunsSec']}
              label="任务间隔"
              rules={[{ required: true }]}
              extra="一个任务结束后，等多久再领下一个"
            >
              <InputNumber min={0} max={3600} addonAfter="秒" style={{ width: '100%' }} />
            </Form.Item>
          </Col>
        </Row>
      </Card>

      <Card title="风控拦截词" id="behavior" className="section-card">
        <Form.Item name={['collector', 'passiveEnabled']} hidden>
          <Switch />
        </Form.Item>
        <Form.Item
          name={['collector', 'riskKeywords']}
          label="风控关键词"
          extra="页面标题或网址命中这些词时判定为风控 / 验证码页面，触发手动过码接管或将对应代理节点置入冷却期。输入后按回车添加。"
        >
          <Select mode="tags" open={false} suffixIcon={null} tokenSeparators={[',', '，']} placeholder="输入关键词后按回车，例如：captcha、verify、robot" maxCount={100} />
        </Form.Item>
      </Card>

      <Card title="指标口径" id="metrics" className="section-card" extra={<FieldHint>保存后所有商品在后台重算</FieldHint>}>
        <Row gutter={24}>
          <Col xs={24} md={8}>
            <Form.Item
              name="newProductDays"
              label="新品天数"
              rules={[{ required: true }]}
              extra="上架时间在这个天数以内才算「新品」"
            >
              <InputNumber min={7} max={180} addonAfter="天" style={{ width: '100%' }} />
            </Form.Item>
          </Col>
          <Col xs={24} md={8}>
            <Form.Item
              name="painRatingMax"
              label="差评改款：评分上限"
              rules={[{ required: true }]}
              extra="评分不高于这个值"
            >
              <InputNumber min={1} max={5} step={0.1} addonAfter="分" style={{ width: '100%' }} />
            </Form.Item>
          </Col>
          <Col xs={24} md={8}>
            <Form.Item
              name="painMinReviews"
              label="差评改款：最少评论数"
              rules={[{ required: true }]}
              extra="评论足够多，说明有需求、差评可信"
            >
              <InputNumber min={0} max={100000} addonAfter="条" style={{ width: '100%' }} />
            </Form.Item>
          </Col>
        </Row>
      </Card>

      <div className="form-save-bar">
        <Space>
          <Button type="primary" htmlType="submit" icon={<SaveOutlined />} loading={save.isPending}>
            保存设置
          </Button>
          <Button onClick={() => settings.data && form.setFieldsValue(settings.data)}>撤销修改</Button>
        </Space>
      </div>
    </Form>
  );
}

// ---------------------------------------------------------------- 汇率

interface RateRow {
  currency: string;
  usdPerUnit: number | null;
  updatedAt: string | null;
  isNew?: boolean;
}

const PRIORITY_CURRENCIES = ['USD', 'CNY', 'EUR', 'GBP', 'JPY', 'KRW', 'CAD', 'AUD', 'MXN', 'SGD'];

function RatesCard() {
  const rates = useRates();
  const save = useSaveRates();
  const [rows, setRows] = useState<RateRow[]>([]);
  const [newCode, setNewCode] = useState('');
  const [filterCode, setFilterCode] = useState('');

  useEffect(() => {
    if (rates.data) {
      const sorted = [...rates.data].sort((a, b) => {
        const ia = PRIORITY_CURRENCIES.indexOf(a.currency);
        const ib = PRIORITY_CURRENCIES.indexOf(b.currency);
        if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
        return a.currency.localeCompare(b.currency);
      });
      setRows(sorted.map((r: ExchangeRate) => ({ ...r })));
    }
  }, [rates.data]);

  const original = useMemo(() => new Map((rates.data ?? []).map((r) => [r.currency, r.usdPerUnit])), [rates.data]);
  const changed = rows.filter((r) => r.usdPerUnit != null && r.usdPerUnit > 0 && original.get(r.currency) !== r.usdPerUnit);
  const visibleRows = useMemo(() => {
    const q = filterCode.trim().toUpperCase();
    return q ? rows.filter((r) => r.currency.includes(q)) : rows;
  }, [rows, filterCode]);

  const columns: TableColumnsType<RateRow> = [
    { title: '币种', dataIndex: 'currency', width: 100, render: (v: string, r) => <b>{v}{r.isNew && <Tag className="mini-tag" color="blue" style={{ marginLeft: 6 }}>新</Tag>}</b> },
    {
      title: '1 单位 = 多少美元',
      dataIndex: 'usdPerUnit',
      width: 200,
      render: (v: number | null, r) => (
        <InputNumber
          value={v}
          min={0}
          step={0.0001}
          stringMode={false}
          style={{ width: 160 }}
          status={v == null || v <= 0 ? 'error' : undefined}
          onChange={(nv) => setRows((prev) => prev.map((x) => (x.currency === r.currency ? { ...x, usdPerUnit: typeof nv === 'number' ? nv : null } : x)))}
        />
      ),
    },
    {
      title: '1 美元 ≈',
      key: 'inverse',
      width: 160,
      render: (_, r) =>
        r.usdPerUnit && r.usdPerUnit > 0 ? (
          <span className="muted">
            {(1 / r.usdPerUnit).toLocaleString('zh-CN', { maximumFractionDigits: 2 })} {r.currency}
          </span>
        ) : (
          '—'
        ),
    },
    {
      title: '更新时间',
      dataIndex: 'updatedAt',
      render: (v: string | null) => (v ? <TimeAgo iso={v} staleDays={30} /> : <span className="muted">未保存</span>),
    },
  ];

  const addCurrency = () => {
    const code = newCode.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(code)) return notify.error('请输入 3 位币种代码，例如 EUR');
    if (rows.some((r) => r.currency === code)) return notify.warning(`${code} 已存在`);
    setRows((prev) => [{ currency: code, usdPerUnit: null, updatedAt: null, isNew: true }, ...prev]);
    setNewCode('');
    setFilterCode('');
  };

  return (
    <Card
      title="汇率"
      id="rates"
      className="section-card"
      extra={
        <Space wrap>
          <Input.Search
            allowClear
            size="small"
            value={filterCode}
            onChange={(e) => setFilterCode(e.target.value)}
            placeholder="筛选币种，如 KRW"
            style={{ width: 150 }}
          />
          <Button
            type="primary"
            icon={<SaveOutlined />}
            disabled={changed.length === 0}
            loading={save.isPending}
            onClick={() =>
              save.mutate(
                changed.map((r) => ({ currency: r.currency, usdPerUnit: r.usdPerUnit! })),
                { onSuccess: () => notify.success(`已更新 ${changed.length} 个币种，美元价已重算`) },
              )
            }
          >
            保存{changed.length ? `（${changed.length}）` : ''}
          </Button>
        </Space>
      }
    >
      <div className="muted" style={{ marginBottom: 12 }}>
        用于把各站点本币价格换算成美元，便于跨站比较和按美元筛选；成本毛利试算用 CNY 汇率。常用币种已排在前面。
      </div>
      <Table<RateRow>
        size="small"
        rowKey="currency"
        columns={columns}
        dataSource={visibleRows}
        loading={rates.isPending}
        scroll={{ x: 'max-content' }}
        style={{ maxWidth: 680 }}
        pagination={{ pageSize: 12, hideOnSinglePage: true, size: 'small', showTotal: (t) => `共 ${t} 个币种` }}
      />
      <Space.Compact style={{ marginTop: 12 }}>
        <Input
          value={newCode}
          onChange={(e) => setNewCode(e.target.value)}
          onPressEnter={addCurrency}
          placeholder="新增币种，如 EUR"
          maxLength={3}
          style={{ width: 180, textTransform: 'uppercase' }}
        />
        <Button icon={<PlusOutlined />} onClick={addCurrency}>
          添加
        </Button>
      </Space.Compact>
    </Card>
  );
}

// ---------------------------------------------------------------- 修改密码

function PasswordCard() {
  const change = useChangePassword();
  const [form] = Form.useForm<{ currentPassword: string; newPassword: string; confirm: string }>();
  return (
    <Card title="修改密码" id="password" className="section-card">
      <Form
        form={form}
        layout="vertical"
        style={{ maxWidth: 360 }}
        onFinish={(v) =>
          change.mutate(
            { currentPassword: v.currentPassword, newPassword: v.newPassword },
            { onSuccess: () => notify.success('密码已修改，请用新密码重新登录') },
          )
        }
      >
        <Form.Item name="currentPassword" label="当前密码" rules={[{ required: true, message: '请输入当前密码' }]}>
          <Input.Password autoComplete="current-password" />
        </Form.Item>
        <Form.Item
          name="newPassword"
          label="新密码"
          rules={[
            { required: true, message: '请输入新密码' },
            { min: 6, message: '至少 6 位' },
            { max: 256 },
          ]}
        >
          <Input.Password autoComplete="new-password" />
        </Form.Item>
        <Form.Item
          name="confirm"
          label="确认新密码"
          dependencies={['newPassword']}
          rules={[
            { required: true, message: '请再次输入新密码' },
            ({ getFieldValue }) => ({
              validator: (_, value) =>
                !value || getFieldValue('newPassword') === value ? Promise.resolve() : Promise.reject(new Error('两次输入不一致')),
            }),
          ]}
        >
          <Input.Password autoComplete="new-password" />
        </Form.Item>
        <Button type="primary" htmlType="submit" loading={change.isPending}>
          修改密码
        </Button>
        <div className="muted" style={{ marginTop: 8 }}>
          修改后所有设备都会退出登录。
        </div>
      </Form>
    </Card>
  );
}

// ---------------------------------------------------------------- 事件日志

const LEVEL_COLORS: Record<string, string> = { info: 'default', warn: 'warning', error: 'error' };
const LEVEL_LABELS: Record<string, string> = { info: '信息', warn: '警告', error: '错误' };

function EventsCard() {
  const events = useEvents();
  const [levelFilter, setLevelFilter] = useState<'all' | 'warn' | 'error'>('all');
  const allRows = events.data ?? [];
  const warnCount = allRows.filter((e) => e.level === 'warn').length;
  const errorCount = allRows.filter((e) => e.level === 'error').length;
  const visibleRows = useMemo(
    () => (levelFilter === 'all' ? allRows : allRows.filter((e) => e.level === levelFilter)),
    [allRows, levelFilter],
  );
  const columns: TableColumnsType<EventRow> = [
    {
      title: '时间',
      dataIndex: 'at',
      width: 120,
      render: (v: string) => <Tooltip title={fmtFullTime(v)}>{fmtDateTime(v)}</Tooltip>,
    },
    {
      title: '级别',
      dataIndex: 'level',
      width: 70,
      render: (v: string) => <Tag color={LEVEL_COLORS[v] ?? 'default'}>{LEVEL_LABELS[v] ?? v}</Tag>,
    },
    { title: '类型', dataIndex: 'kind', width: 160, render: (v: string) => <code className="raw">{v}</code> },
    { title: '操作人', dataIndex: 'actor', width: 100, render: (v: string | null) => v ?? <span className="muted">系统</span> },
    { title: '内容', dataIndex: 'message' },
  ];
  return (
    <Card
      title="事件日志"
      id="events"
      className="section-card"
      extra={
        <Space size={8} wrap>
          <Segmented<'all' | 'warn' | 'error'>
            size="small"
            value={levelFilter}
            onChange={setLevelFilter}
            options={[
              { value: 'all', label: `全部 (${allRows.length})` },
              { value: 'warn', label: `警告 (${warnCount})` },
              { value: 'error', label: `错误 (${errorCount})` },
            ]}
          />
          <Button size="small" icon={<ReloadOutlined />} onClick={() => void events.refetch()} loading={events.isFetching} />
        </Space>
      }
    >
      <Table<EventRow>
        size="small"
        rowKey={(r) => String(r.id)}
        columns={columns}
        dataSource={visibleRows}
        loading={events.isPending}
        scroll={{ x: 'max-content' }}
        pagination={{ pageSize: 15, hideOnSinglePage: true, size: 'small' }}
        locale={{ emptyText: levelFilter === 'all' ? '暂无事件' : `暂无${LEVEL_LABELS[levelFilter] ?? ''}级事件` }}
      />
    </Card>
  );
}

// ---------------------------------------------------------------- 危险区

const PURGE_PHRASE = '清空采集数据';

function DangerZone() {
  const purge = usePurge();
  const [text, setText] = useState('');
  const ok = text.trim() === PURGE_PHRASE;
  return (
    <Card title="危险区" id="danger" className="section-card danger-card">
      <div className="danger-row">
        <div>
          <div className="danger-title">清空采集数据</div>
          <div className="muted">
            删除所有观测记录、日指标、排名记录和运行历史，以及没有人工数据的商品。
            <br />
            <b>会保留：</b>采集任务、采集节点、设置、汇率，以及有关注 / 备注 / 标签 / 成本的商品（它们的历史数据同样会被清空）。
          </div>
        </div>
        <Space direction="vertical" align="end">
          <Input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={`输入「${PURGE_PHRASE}」以确认`}
            style={{ width: 240 }}
            status={text && !ok ? 'warning' : undefined}
          />
          <Button
            danger
            type="primary"
            disabled={!ok}
            loading={purge.isPending}
            onClick={() =>
              Modal.confirm({
                title: '确认清空采集数据？',
                icon: <ExclamationCircleOutlined />,
                content: '此操作不可撤销。正在运行的任务会被取消。',
                okText: '清空',
                okButtonProps: { danger: true },
                onOk: () =>
                  purge.mutateAsync().then((res) => {
                    setText('');
                    notify.success(`已清空，删除了 ${res.deletedProducts} 个商品`);
                  }),
              })
            }
          >
            清空采集数据
          </Button>
        </Space>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- 页面

// ---------------------------------------------------------------- AI 模型与原生联网搜索插件

function AiConfigCard() {
  const aiCfg = useAiConfig();
  const saveAi = useSaveAiConfig();
  const testAi = useTestAi();
  const [form] = Form.useForm<AiConfigUpdate>();
  const [testResult, setTestResult] = useState<AiTestResponse | null>(null);
  const selectedPlugin = Form.useWatch('searchPlugin', form) ?? 'auto_detect';
  const pluginMeta = WEB_SEARCH_PLUGINS_META.find((m) => m.id === selectedPlugin);

  useEffect(() => {
    if (!aiCfg.data) return;
    form.setFieldsValue({
      enabled: aiCfg.data.enabled,
      baseUrl: aiCfg.data.baseUrl,
      apiKey: '',
      model: aiCfg.data.model,
      embeddingModel: aiCfg.data.embeddingModel,
      searchPlugin: aiCfg.data.searchPlugin,
      searchApiKey: '',
      customSearchJson: aiCfg.data.customSearchJson,
      cacheDays: aiCfg.data.cacheDays,
    });
  }, [aiCfg.data, form]);

  if (aiCfg.isPending) return <Skeleton active paragraph={{ rows: 5 }} />;
  const cur = aiCfg.data;

  const runTest = async () => {
    const v = await form.validateFields();
    setTestResult(null);
    testAi.mutate(
      { ...v, testWebSearch: v.searchPlugin !== 'none' },
      {
        onSuccess: (res) => {
          setTestResult(res);
          notify.success(`连接成功（${res.latencyMs}ms · 协议 ${res.resolvedPlugin}）`);
        },
      },
    );
  };

  return (
    <Card
      title={
        <Space size={8}>
          <ApiOutlined />
          <span>AI 模型与原生联网搜索插件</span>
          {cur?.hasApiKey ? <Tag color="green">已配置密钥 {cur.apiKeyMasked}</Tag> : <Tag color="orange">待配置密钥</Tag>}
        </Space>
      }
      id="ai"
      className="section-card"
      extra={<FieldHint>兼容任意 OpenAI 格式接口与各模型原生联网搜索</FieldHint>}
    >
      <Form<AiConfigUpdate>
        form={form}
        layout="vertical"
        onFinish={(v) => {
          saveAi.mutate(v, {
            onSuccess: () => {
              form.setFieldsValue({ apiKey: '', searchApiKey: '' });
              notify.success('AI 模型与联网插件配置已保存');
            },
          });
        }}
      >
        <Row gutter={16}>
          <Col xs={24} md={11}>
            <Form.Item
              name="baseUrl"
              label="OpenAI 兼容接口地址 (Base URL)"
              rules={[{ required: true, message: '请填写接口地址' }]}
              extra="如 https://api.openai.com/v1、OpenRouter、阿里百炼、中转网关地址"
            >
              <Input placeholder="https://api.openai.com/v1" />
            </Form.Item>
          </Col>
          <Col xs={24} md={8}>
            <Form.Item
              name="apiKey"
              label="接口密钥 (API Key)"
              extra={cur?.hasApiKey ? `已保存 ${cur.apiKeyMasked}，留空保持不变` : '填写 sk-... 密钥，后端加密保存且脱敏回显'}
            >
              <Input.Password placeholder={cur?.hasApiKey ? '留空保持已保存密钥不变' : 'sk-...'} autoComplete="new-password" />
            </Form.Item>
          </Col>
          <Col xs={24} md={5}>
            <Form.Item name="enabled" label="启用 AI 分析" valuePropName="checked">
              <Switch checkedChildren="启用" unCheckedChildren="停用" />
            </Form.Item>
          </Col>
        </Row>

        <Row gutter={16}>
          <Col xs={24} md={8}>
            <Form.Item
              name="model"
              label="分析与联网主模型"
              rules={[{ required: true, message: '请填写模型名' }]}
              extra="如 gpt-4o / gemini-2.5-pro / qwen-plus / kimi-k2 / glm-4-plus / sonar-pro"
            >
              <Input placeholder="gpt-4o" />
            </Form.Item>
          </Col>
          <Col xs={24} md={11}>
            <Form.Item
              name="searchPlugin"
              label="原生联网搜索插件"
              rules={[{ required: true }]}
              extra={pluginMeta?.desc}
            >
              <Select<WebSearchPluginId>
                options={WEB_SEARCH_PLUGINS_META.map((m) => ({ value: m.id, label: m.label }))}
              />
            </Form.Item>
          </Col>
          <Col xs={24} md={5}>
            <Form.Item name="cacheDays" label="全网情报缓存" rules={[{ required: true }]} extra="有效期内免重复烧钱">
              <InputNumber min={1} max={90} addonAfter="天" style={{ width: '100%' }} />
            </Form.Item>
          </Col>
        </Row>

        <Row gutter={16}>
          <Col xs={24} md={10}>
            <Form.Item
              name="embeddingModel"
              label="语义向量模型（可选增强）"
              extra="如 text-embedding-3-small / bge-m3；留空也能用内置字符相似度聚类同款"
            >
              <Input placeholder="可选：留空则使用内置词法+类目聚类" />
            </Form.Item>
          </Col>
          {selectedPlugin === 'tavily_external' && (
            <Col xs={24} md={14}>
              <Form.Item
                name="searchApiKey"
                label="Tavily 搜索引擎 API Key"
                extra={cur?.hasSearchApiKey ? `已保存 ${cur.searchApiKeyMasked}，留空保持不变` : '前往 tavily.com 获取 tvly-... 密钥'}
              >
                <Input.Password placeholder={cur?.hasSearchApiKey ? '留空保持不变' : 'tvly-...'} autoComplete="new-password" />
              </Form.Item>
            </Col>
          )}
          {selectedPlugin === 'custom_json' && (
            <Col xs={24} md={14}>
              <Form.Item
                name="customSearchJson"
                label="自定义中转站联网参数 JSON"
                extra='该 JSON 会直接合并进 /chat/completions 请求体，例如 {"enable_internet": true}'
              >
                <Input placeholder='{"enable_internet": true}' />
              </Form.Item>
            </Col>
          )}
        </Row>

        <Space wrap>
          <Button type="primary" htmlType="submit" icon={<SaveOutlined />} loading={saveAi.isPending}>
            保存 AI 配置
          </Button>
          <Button icon={<ThunderboltOutlined />} loading={testAi.isPending} onClick={() => void runTest()}>
            测试模型与联网搜索
          </Button>
        </Space>

        {testResult && (
          <Alert
            type="success"
            showIcon
            style={{ marginTop: 14 }}
            message={`模型 ${testResult.model} 响应成功（耗时 ${testResult.latencyMs}ms · 生效联网插件：${testResult.resolvedPlugin} · 提取引用 ${testResult.citations.length} 条）`}
            description={
              <div>
                <div style={{ whiteSpace: 'pre-wrap', marginBottom: testResult.citations.length ? 6 : 0 }}>{testResult.replyPreview}</div>
                {testResult.citations.length > 0 && (
                  <div style={{ fontSize: 12 }}>
                    来源链接：
                    {testResult.citations.slice(0, 4).map((c, idx) => (
                      <a key={idx} href={c.url} target="_blank" rel="noreferrer" style={{ marginRight: 10 }}>
                        [{idx + 1}] {c.domain || c.title}
                      </a>
                    ))}
                  </div>
                )}
              </div>
            }
          />
        )}
      </Form>
    </Card>
  );
}

export function SettingsPage() {
  const location = useLocation();
  const [activeTab, setActiveTab] = useState<string>('users');

  useEffect(() => {
    const h = location.hash.replace('#', '');
    if (!h) return;
    if (h === 'users' || h === 'password') setActiveTab('users');
    else if (h === 'ai') setActiveTab('ai');
    else if (h === 'pacing' || h === 'behavior' || h === 'metrics') setActiveTab('collector');
    else if (h === 'rates' || h === 'events' || h === 'danger') setActiveTab('system');
  }, [location.hash]);

  return (
    <div className="page">
      <Tabs
        activeKey={activeTab}
        onChange={setActiveTab}
        items={[
          {
            key: 'users',
            label: '团队席位与登录安全',
            children: (
              <Row gutter={18}>
                <Col xs={24} xl={15}>
                  <UsersCard />
                </Col>
                <Col xs={24} xl={9}>
                  <PasswordCard />
                </Col>
              </Row>
            ),
          },
          {
            key: 'ai',
            label: 'AI 模型与联网网关',
            children: <AiConfigCard />,
          },
          {
            key: 'collector',
            label: '采集风控与选品口径',
            children: <SettingsForm />,
          },
          {
            key: 'system',
            label: '多币种汇率与审计维护',
            children: (
              <Row gutter={18}>
                <Col xs={24} xl={10}>
                  <RatesCard />
                  <DangerZone />
                </Col>
                <Col xs={24} xl={14}>
                  <EventsCard />
                </Col>
              </Row>
            ),
          },
        ]}
      />
    </div>
  );
}
