import {
  ApiOutlined,
  CheckCircleFilled,
  ClusterOutlined,
  CodeOutlined,
  CompassOutlined,
  DisconnectOutlined,
  ExportOutlined,
  GlobalOutlined,
  KeyOutlined,
  LinkOutlined,
  PlusOutlined,
  RobotOutlined,
  SendOutlined,
  SettingOutlined,
  SyncOutlined,
  ThunderboltOutlined,
  ToolOutlined,
} from '@ant-design/icons';
import type { AgentEngine, AiReport, McpToolDescriptor, Platform, ProductCluster } from '@radar/contracts';
import { PLATFORM_LABELS, WEB_SEARCH_PLUGINS_META } from '@radar/contracts';
import type { TableColumnsType } from 'antd';
import {
  Alert,
  Button,
  Card,
  Col,
  Empty,
  Input,
  List,
  Popconfirm,
  Row,
  Segmented,
  Select,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { WebIntelListItem } from '../api/hooks';
import {
  useAiAsk,
  useAiClusters,
  useAiIntelList,
  useAiOrganize,
  useAiOverview,
  useAiReports,
  useBindLocalCodex,
  useMcpWorkbench,
  useMe,
  useRotateMcpToken,
} from '../api/hooks';
import { PageHeader, ProductThumb, StatBlock, TimeAgo } from '../components/common';
import { PlatformTag } from '../components/PlatformTag';
import { DASH, fmtCny, fmtDateTime, fmtInt, fmtPct, fmtUsd } from '../lib/format';
import { notify } from '../lib/notify';
import { ProductDrawer } from './ProductDrawer';

interface PresetPromptItem {
  label: string;
  kind: 'daily_brief' | 'arbitrage' | 'ask' | 'task_ops';
  adminOnly?: boolean;
  prompt: string;
}

const PRESET_PROMPTS: readonly PresetPromptItem[] = [
  {
    label: '精准多维筛品 + 1688 毛利精算',
    kind: 'daily_brief',
    prompt:
      '请先调用 MCP 工具查看全库大盘并精准筛选售价 $12~$65、7天销量表现突出的前 6 款高潜力商品，结合实时联网搜索核查 Amazon 参考价与 1688 源头拿货成本，调用毛利精算工具给出单件净利与立项优先级。',
  },
  {
    label: '快速上目标监控任务',
    kind: 'task_ops',
    adminOnly: true,
    prompt:
      '请先查看当前已有的监控任务避免重复，然后帮我在 Walmart 和 eBay 美国站各快速新建一个「露营户外照明 (camping lantern flashlight)」的热销监控榜单（目标 60 条、每 24 小时巡检），并返回创建结果。',
  },
  {
    label: '差评痛点挖掘与改款方案',
    kind: 'ask',
    prompt:
      '请调用 MCP 套利与痛点工具找出库内有真实销量和评论基数但评分 ≤ 4.2 分的商品，联网检索消费者常见差评槽点，给出低成本微创新改款方案与定价区间。',
  },
  {
    label: '竞品店铺与活跃卖家拆解',
    kind: 'arbitrage',
    prompt:
      '请调用 MCP 店铺工具查看当前重点跟踪的竞品店铺及榜单活跃第三方卖家排行，挑出动销最强的前 3 家卖家，透视其主力价格带与热卖单品结构。',
  },
];

function AiStatusHeader({ onSwitchTab }: { onSwitchTab: (tab: string) => void }) {
  const me = useMe();
  const isAdmin = me.data?.role === 'admin';
  const ov = useAiOverview();
  const organize = useAiOrganize();
  const d = ov.data;
  const pluginLabel = WEB_SEARCH_PLUGINS_META.find((m) => m.id === d?.searchPlugin)?.label ?? d?.searchPlugin ?? DASH;

  return (
    <>
      {d && !d.configured && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 14 }}
          message="尚未检测到本地 Codex 或内置模型密钥"
          description={
            isAdmin
              ? '本机登录 Codex CLI 即可零配置直连 MCP 选品工作台；也可前往「系统管理 → AI 与联网插件」填入任意 OpenAI 兼容接口密钥。'
              : '请联系管理员配置 AI 模型或开启 Codex Agent 服务。'
          }
          action={
            isAdmin ? (
              <Link to="/settings#ai">
                <Button type="primary" size="small" icon={<SettingOutlined />}>
                  配置模型密钥
                </Button>
              </Link>
            ) : undefined
          }
        />
      )}

      <div className="stat-row stat-row-4">
        <StatBlock
          label="Agent 引擎 · MCP 工具链"
          value={
            d
              ? d.codexAvailable
                ? `Codex · ${d.mcpToolCount} 工具`
                : d.configured
                  ? d.model
                  : '待配置'
              : DASH
          }
          sub={
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span>
                {d?.codexAvailable ? `${d.codexVersion} · 支持内置对话双切` : pluginLabel}
              </span>
              <a
                href="#mcp"
                onClick={(e) => {
                  e.preventDefault();
                  onSwitchTab('mcp');
                }}
              >
                MCP 总线
              </a>
            </div>
          }
          tone={d?.codexAvailable || d?.configured ? 'good' : 'warn'}
        />
        <StatBlock
          label="AI 结构化建档"
          value={d ? `${fmtInt(d.profiledProducts)} / ${fmtInt(d.totalProducts)}` : DASH}
          sub={
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span>标准品名 · 1688词</span>
              <Button
                type="link"
                size="small"
                style={{ padding: 0, height: 'auto' }}
                icon={<SyncOutlined spin={organize.isPending} />}
                loading={organize.isPending}
                onClick={() =>
                  organize.mutate(
                    { limit: 32, forceReanalyze: false },
                    {
                      onSuccess: (res) =>
                        notify.success(`本次整理建档 ${res.profiled} 个商品，全库共聚合出 ${res.clusters} 个同款簇`),
                    },
                  )
                }
              >
                整理新商品
              </Button>
            </div>
          }
          tone={d && d.profiledProducts > 0 ? 'good' : 'default'}
        />
        <StatBlock
          label="跨平台同款簇"
          value={d ? fmtInt(d.clusterCount) : DASH}
          sub={d ? `其中高价差/跨站套利簇 ${fmtInt(d.arbitrageClusterCount)} 组` : undefined}
        />
        <StatBlock
          label="全网三合一情报"
          value={d ? fmtInt(d.intelSnapshotCount) : DASH}
          sub="Amazon比价 · 差评痛点 · 1688毛利缓存"
        />
      </div>
    </>
  );
}

// ---------------------------------------------------------------- Tab 1: 双引擎 Agent 选品与任务工作台

function AnalystTab({ onOpenProduct }: { onOpenProduct: (id: number) => void }) {
  const me = useMe();
  const isAdmin = me.data?.role === 'admin';
  const ov = useAiOverview();
  const reports = useAiReports(25);
  const ask = useAiAsk();

  const [engine, setEngine] = useState<AgentEngine>('codex_mcp');
  const [codexModel, setCodexModel] = useState<string>('');
  const [engineInitialized, setEngineInitialized] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [enableWeb, setEnableWeb] = useState(true);
  const [continueSession, setContinueSession] = useState(true);
  const [activeId, setActiveId] = useState<number | null>(null);

  useEffect(() => {
    if (engineInitialized || !ov.data) return;
    setEngine(ov.data.codexAvailable ? 'codex_mcp' : 'builtin_api');
    if (ov.data.defaultCodexModel) {
      setCodexModel(ov.data.defaultCodexModel);
    }
    setEngineInitialized(true);
  }, [ov.data, engineInitialized]);

  const list = reports.data ?? [];
  const current: AiReport | null = list.find((r) => r.id === activeId) ?? list[0] ?? null;
  const resumableSessionId =
    engine === 'codex_mcp' && continueSession && current?.agentEngine === 'codex_mcp' && current?.sessionId
      ? current.sessionId
      : null;

  const visiblePresets = PRESET_PROMPTS.filter((p) => !p.adminOnly || isAdmin);

  const submit = (text: string, kind: PresetPromptItem['kind'] = 'ask', forceFreshSession = false) => {
    const q = text.trim();
    if (!q) return notify.warning('请输入选品分析或任务创建指令');
    ask.mutate(
      {
        prompt: q,
        engine,
        codexModel: engine === 'codex_mcp' && codexModel ? codexModel : undefined,
        sessionId: forceFreshSession ? null : resumableSessionId,
        enableWebSearch: enableWeb,
        kind,
      },
      {
        onSuccess: (rep) => {
          setActiveId(rep.id);
          setPrompt('');
          const toolCnt = rep.toolCalls?.length ?? 0;
          notify.success(
            rep.agentEngine === 'codex_mcp'
              ? `Codex Agent 执行完成${toolCnt > 0 ? `（调用了 ${toolCnt} 次 MCP/检索工具）` : ''}`
              : 'AI 选品分析报告已生成',
          );
        },
      },
    );
  };

  return (
    <Row gutter={18}>
      <Col xs={24} xl={16}>
        <Card
          className="section-card"
          title={
            <div className="ai-card-title-wrap">
              <span>选品与任务 Agent 工作台</span>
              <div className="segmented-scroll-wrap">
                <Segmented<AgentEngine>
                  size="small"
                  value={engine}
                  onChange={(v) => setEngine(v)}
                  options={[
                    {
                      value: 'codex_mcp',
                      label: (
                        <Space size={4}>
                          <RobotOutlined />
                          <span>本地 Codex · MCP 直连</span>
                        </Space>
                      ),
                    },
                    {
                      value: 'builtin_api',
                      label: (
                        <Space size={4}>
                          <GlobalOutlined />
                          <span>内置对话 · 联网插件</span>
                        </Space>
                      ),
                    },
                  ]}
                />
              </div>
            </div>
          }
          extra={
            engine === 'codex_mcp' ? (
              <Space size={8} wrap>
                {(ov.data?.codexModels?.length ?? 0) > 0 && (
                  <Select
                    size="small"
                    style={{ minWidth: 158 }}
                    value={codexModel || ov.data?.defaultCodexModel || undefined}
                    onChange={(v) => setCodexModel(v)}
                    options={(ov.data?.codexModels ?? []).map((m) => ({
                      value: m,
                      label: m,
                    }))}
                  />
                )}
                <span className="muted" style={{ fontSize: 12 }}>
                  {ov.data?.codexAvailable
                    ? `${ov.data.codexVersion} · ${ov.data.mcpToolCount} 个 MCP 工具`
                    : '未检测到本机 Codex CLI'}
                </span>
              </Space>
            ) : (
              <span className="muted" style={{ fontSize: 12 }}>
                保留内置多模型 API + 10 种原生联网搜索插件
              </span>
            )
          }
        >
          <div style={{ marginBottom: 10 }}>
            <span className="muted" style={{ marginRight: 8, fontSize: 12 }}>
              快捷指令：
            </span>
            <Space size={[6, 6]} wrap>
              {visiblePresets.map((p, idx) => (
                <Button
                  key={idx}
                  size="small"
                  icon={<ThunderboltOutlined />}
                  disabled={ask.isPending}
                  onClick={() => submit(p.prompt, p.kind, true)}
                >
                  {p.label}
                </Button>
              ))}
            </Space>
          </div>

          <Input.TextArea
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onPressEnter={(e) => {
              if ((e.ctrlKey || e.metaKey) && !ask.isPending) {
                e.preventDefault();
                submit(prompt);
              }
            }}
            placeholder={
              engine === 'codex_mcp'
                ? isAdmin
                  ? '直接用自然语言查数、算毛利或快速上任务，例如：「帮我查库里 7 天销量 > 30、评分 ≤ 4.2 的宠物用品，并给排名第一的卖家建一个店铺跟踪任务」（Ctrl+Enter 发送）'
                  : '直接用自然语言精准找品或算毛利，例如：「帮我筛出美客多和 Walmart 上单价 $15~$40 的新品，按 ¥25 拿货价测算净毛利率并把前 3 款标为备选」'
                : '例如：帮我找出库里单价 $15~$45、7天销量高的家居或宠物商品，联网查 Amazon 同款售价、差评痛点和 1688 预估利润率…'
            }
          />

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 10, flexWrap: 'wrap', gap: 8 }}>
            <Space size={14} wrap>
              <Space size={6}>
                <Switch checked={enableWeb} onChange={setEnableWeb} size="small" />
                <span style={{ fontSize: 12.5 }}>
                  {engine === 'codex_mcp' ? '同时开启 Codex 实时联网搜索' : '启用内置原生联网搜索插件'}
                </span>
              </Space>

              {engine === 'codex_mcp' && current?.agentEngine === 'codex_mcp' && current?.sessionId && (
                <Space size={6}>
                  <Switch checked={continueSession} onChange={setContinueSession} size="small" />
                  <Tooltip title={`会话 ID: ${current.sessionId}（关闭则开启全新独立上下文）`}>
                    <span style={{ fontSize: 12.5, color: continueSession ? '#2563eb' : '#64748b' }}>
                      顺着当前报告多轮追问
                    </span>
                  </Tooltip>
                </Space>
              )}
            </Space>

            <Space size={8}>
              {engine === 'codex_mcp' && resumableSessionId && (
                <Button size="small" icon={<PlusOutlined />} disabled={ask.isPending} onClick={() => submit(prompt, 'ask', true)}>
                  新开话题发送
                </Button>
              )}
              <Button type="primary" icon={<SendOutlined />} loading={ask.isPending} onClick={() => submit(prompt)}>
                {ask.isPending ? (engine === 'codex_mcp' ? 'Codex 正在调库执行…' : '正在联网分析…') : '发送执行'}
              </Button>
            </Space>
          </div>
        </Card>

        {current ? (
          <Card
            title={current.title}
            className="section-card"
            extra={
              <Space size={6} wrap>
                <Tag color={current.agentEngine === 'codex_mcp' ? 'purple' : 'blue'}>
                  {current.agentEngine === 'codex_mcp' ? <RobotOutlined /> : null} {current.modelUsed}
                </Tag>
                {current.webSearchUsed ? (
                  <Tag color="green">
                    <GlobalOutlined /> 已联网核查
                  </Tag>
                ) : (
                  <Tag>仅库内数据</Tag>
                )}
                <span className="muted" style={{ fontSize: 12 }}>
                  {fmtDateTime(current.createdAt)}
                </span>
              </Space>
            }
          >
            {current.toolCalls && current.toolCalls.length > 0 && (
              <div
                style={{
                  background: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  borderRadius: 8,
                  padding: '8px 12px',
                  marginBottom: 14,
                }}
              >
                <div style={{ fontSize: 12, fontWeight: 600, color: '#475569', marginBottom: 6 }}>
                  <ToolOutlined /> 本次 Agent 自动调用了 {current.toolCalls.length} 个工作台 MCP / 搜索工具：
                </div>
                <Space size={[6, 6]} wrap>
                  {current.toolCalls.map((tc, idx) => (
                    <Tooltip
                      key={idx}
                      title={
                        <div style={{ fontSize: 12 }}>
                          {tc.argsSummary && <div>参数：{tc.argsSummary}</div>}
                          {tc.resultSummary && <div>返回：{tc.resultSummary}</div>}
                        </div>
                      }
                    >
                      <Tag color={tc.status === 'error' ? 'red' : 'geekblue'} style={{ margin: 0, cursor: 'help' }}>
                        {tc.pack ? `${tc.pack} · ` : ''}
                        <code>{tc.name}</code>
                        {tc.durationMs != null ? ` (${tc.durationMs}ms)` : ''}
                      </Tag>
                    </Tooltip>
                  ))}
                </Space>
              </div>
            )}

            <Typography.Paragraph
              style={{
                whiteSpace: 'pre-wrap',
                lineHeight: 1.75,
                marginBottom: 16,
                overflowWrap: 'anywhere',
                wordBreak: 'break-word',
              }}
            >
              {current.answerMd}
            </Typography.Paragraph>

            {current.referencedProducts.length > 0 && (
              <div style={{ borderTop: '1px solid #eef1f6', paddingTop: 12, marginTop: 12 }}>
                <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>
                  报告关联库内商品（点击打开单品详情与趋势曲线）：
                </div>
                <div className="ai-ref-products">
                  {current.referencedProducts.map((rp) => (
                    <Button
                      key={rp.id}
                      size="small"
                      className="ai-ref-product-btn"
                      title={`#${rp.id} [${PLATFORM_LABELS[rp.platform]}] ${rp.title} · ${fmtUsd(rp.priceUsd)}`}
                      onClick={() => onOpenProduct(rp.id)}
                    >
                      <span className="ai-ref-product-text">
                        #{rp.id} [{PLATFORM_LABELS[rp.platform]}] {rp.title.slice(0, 18)} · {fmtUsd(rp.priceUsd)}
                      </span>
                    </Button>
                  ))}
                </div>
              </div>
            )}

            {current.citations.length > 0 && (
              <div style={{ borderTop: '1px solid #eef1f6', paddingTop: 10, marginTop: 12, fontSize: 12 }}>
                <div className="muted" style={{ marginBottom: 4 }}>
                  <GlobalOutlined /> 全网参考网页来源（{current.citations.length}）：
                </div>
                <Space size={[10, 4]} wrap>
                  {current.citations.map((c, idx) => (
                    <a
                      key={idx}
                      href={c.url}
                      target="_blank"
                      rel="noreferrer"
                      style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}
                    >
                      [{idx + 1}] {c.domain || c.title} <ExportOutlined />
                    </a>
                  ))}
                </Space>
              </div>
            )}
          </Card>
        ) : (
          <Card className="section-card">
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="选择「本地 Codex · MCP 直连」或「内置对话 · 联网插件」，点击上方快捷指令即可直接找数、算账或快速上目标监控任务"
            />
          </Card>
        )}
      </Col>

      <Col xs={24} xl={8}>
        <Card title="执行与分析记录" className="section-card" styles={{ body: { padding: list.length ? '4px 12px' : undefined } }}>
          {list.length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无执行记录" />
          ) : (
            <List
              size="small"
              dataSource={list}
              renderItem={(item) => (
                <List.Item
                  style={{
                    cursor: 'pointer',
                    background: current?.id === item.id ? '#eff6ff' : undefined,
                    borderRadius: 6,
                    padding: '8px 10px',
                  }}
                  onClick={() => setActiveId(item.id)}
                >
                  <div style={{ width: '100%' }}>
                    <div style={{ fontWeight: 500 }} className="ellipsis">
                      {item.title}
                    </div>
                    <div className="cell-sub" style={{ display: 'flex', justifyContent: 'space-between', marginTop: 2 }}>
                      <span>
                        {item.agentEngine === 'codex_mcp' ? 'Codex MCP' : '内置模型'}
                        {item.toolCalls?.length ? ` · ${item.toolCalls.length}次调库` : ''}
                      </span>
                      <TimeAgo iso={item.createdAt} />
                    </div>
                  </div>
                </List.Item>
              )}
            />
          )}
        </Card>
      </Col>
    </Row>
  );
}

// ---------------------------------------------------------------- Tab 2: MCP 服务总线与扩展中心

function McpBusTab() {
  const me = useMe();
  const isAdmin = me.data?.role === 'admin';
  const wbQ = useMcpWorkbench();
  const rotate = useRotateMcpToken();
  const bindCodex = useBindLocalCodex();
  const wb = wbQ.data;

  const toolColumns: TableColumnsType<McpToolDescriptor> = [
    {
      title: '扩展模块包',
      dataIndex: 'packLabel',
      width: 155,
      render: (v: string, r) => (
        <Tag color={r.pack === 'tasks' ? 'purple' : r.pack === 'catalog' ? 'blue' : r.pack === 'shops' ? 'cyan' : 'green'}>
          {v}
        </Tag>
      ),
    },
    {
      title: 'MCP 工具名',
      dataIndex: 'name',
      width: 220,
      render: (v: string) => <code className="raw" style={{ fontWeight: 600 }}>{v}</code>,
    },
    {
      title: '能力名称',
      dataIndex: 'title',
      width: 185,
      render: (v: string) => <span style={{ fontWeight: 500 }}>{v}</span>,
    },
    {
      title: '功能说明',
      dataIndex: 'description',
    },
    {
      title: '权限级别',
      dataIndex: 'access',
      width: 95,
      align: 'center',
      render: (v: 'user' | 'admin') =>
        v === 'admin' ? <Tag color="gold">管理员</Tag> : <Tag color="default">全员可用</Tag>,
    },
  ];

  return (
    <div>
      <Card
        title={
          <Space size={8}>
            <ApiOutlined />
            <span>选品工作台 MCP 服务总线（Streamable HTTP 2025-03-26）</span>
            {wb?.codexAvailable ? (
              <Tag color="green" icon={<CheckCircleFilled />}>
                本机 {wb.codexVersion} 已识别
              </Tag>
            ) : (
              <Tag icon={<DisconnectOutlined />}>未识别到本机 Codex CLI</Tag>
            )}
            {wb?.codexMcpBound && <Tag color="purple">已挂载到全局 Codex</Tag>}
          </Space>
        }
        extra={
          <Space size={8}>
            {isAdmin && wb?.codexAvailable && (
              <Button
                type="primary"
                size="small"
                icon={<LinkOutlined />}
                loading={bindCodex.isPending}
                onClick={() =>
                  bindCodex.mutate(undefined, {
                    onSuccess: (res) => (res.ok ? notify.success(res.message) : notify.error(res.message)),
                  })
                }
              >
                {wb.codexMcpBound ? '重新同步到本机 Codex' : '一键挂载到本机全局 Codex'}
              </Button>
            )}
            <Popconfirm
              title="轮换你的专属 MCP 接入令牌？"
              description="轮换后，如果你在外部客户端（如 Codex 桌面端 / Cursor）手动配置过旧 URL，需同步更新一次。"
              onConfirm={() => rotate.mutate(undefined, { onSuccess: () => notify.success('已生成新的专属 MCP 接入地址') })}
            >
              <Button size="small" icon={<KeyOutlined />} loading={rotate.isPending}>
                轮换接入密钥
              </Button>
            </Popconfirm>
          </Space>
        }
        className="section-card"
      >
        <Row gutter={16}>
          <Col xs={24} lg={12}>
            <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>
              你的专属 Streamable HTTP MCP 服务端地址（按当前账号角色自动隔离权限）：
            </div>
            <div className="key-box">
              <code className="key-text">{wb?.mcpEndpointUrl ?? '加载中…'}</code>
              {wb?.mcpEndpointUrl && <Typography.Text copyable={{ text: wb.mcpEndpointUrl }} />}
            </div>
          </Col>
          <Col xs={24} lg={12}>
            <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>
              命令行一键接入本地 / 远程 Codex（Codex Desktop、CLI、Cursor 通用）：
            </div>
            <div className="key-box">
              <code className="key-text">{wb?.codexAddCommand ?? '加载中…'}</code>
              {wb?.codexAddCommand && <Typography.Text copyable={{ text: wb.codexAddCommand }} />}
            </div>
          </Col>
        </Row>
      </Card>

      <Card
        title={
          <Space size={8}>
            <CodeOutlined />
            <span>已注册的可插拔工作台工具包（共 {wb?.tools.length ?? 0} 个工具）</span>
          </Space>
        }
        extra={
          <span className="muted" style={{ fontSize: 12 }}>
            新增扩展只需在 <code>apps/server/src/mcp/packs/</code> 注册模块即可自动生效
          </span>
        }
        className="section-card"
        styles={{ body: { padding: 0 } }}
      >
        <Table<McpToolDescriptor>
          rowKey="name"
          size="small"
          columns={toolColumns}
          dataSource={wb?.tools ?? []}
          loading={wbQ.isPending}
          scroll={{ x: 'max-content' }}
          pagination={false}
        />
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------- Tab 3: 跨平台同款套利簇

function ClustersTab({ onOpenProduct }: { onOpenProduct: (id: number) => void }) {
  const clusters = useAiClusters(40);
  const organize = useAiOrganize();
  const list = clusters.data ?? [];

  const columns: TableColumnsType<ProductCluster> = [
    {
      title: '同款商品簇（标准名）',
      key: 'name',
      width: 260,
      render: (_, c) => (
        <div>
          <div style={{ fontWeight: 600 }}>{c.titleZh}</div>
          <div className="cell-sub">
            <code>{c.canonicalName}</code>
          </div>
        </div>
      ),
    },
    {
      title: '已铺货平台',
      key: 'platforms',
      width: 170,
      render: (_, c) => (
        <Space size={4} wrap>
          {c.platforms.map((p: Platform) => (
            <Tag key={p} color="blue">
              {PLATFORM_LABELS[p]}
            </Tag>
          ))}
        </Space>
      ),
    },
    {
      title: '蓝海缺口平台',
      key: 'missing',
      width: 170,
      render: (_, c) =>
        c.missingPlatforms.length ? (
          <Space size={4} wrap>
            {c.missingPlatforms.map((p: Platform) => (
              <Tag key={p} color="cyan">
                缺 {PLATFORM_LABELS[p]}
              </Tag>
            ))}
          </Space>
        ) : (
          <span className="muted">五平台均已覆盖</span>
        ),
    },
    {
      title: '价格区间 (USD)',
      key: 'priceRange',
      width: 150,
      render: (_, c) =>
        c.minPriceUsd != null ? (
          <span>
            {fmtUsd(c.minPriceUsd)} ~ {fmtUsd(c.maxPriceUsd)}
          </span>
        ) : (
          DASH
        ),
    },
    {
      title: '最高/最低价差',
      dataIndex: 'priceSpreadRatio',
      width: 120,
      render: (v: number | null) =>
        v != null ? <Tag color={v >= 1.8 ? 'volcano' : v >= 1.3 ? 'green' : 'default'}>{v}x</Tag> : DASH,
    },
    {
      title: '7天合计销量',
      dataIndex: 'totalSales7d',
      width: 110,
      align: 'right',
      render: (v: number) => fmtInt(v),
    },
    {
      title: '簇内链接对比（点选深挖）',
      key: 'items',
      render: (_, c) => (
        <Space size={[6, 6]} wrap>
          {c.items.map((it) => (
            <Button key={it.id} size="small" onClick={() => onOpenProduct(it.id)}>
              {PLATFORM_LABELS[it.platform]}({it.site}) {fmtUsd(it.priceUsd)}
            </Button>
          ))}
        </Space>
      ),
    },
  ];

  return (
    <Card
      title="跨平台同款商品簇（自动归并 Temu / Walmart / eBay / 美客多 / 亚马逊 同款并测算价差）"
      className="section-card"
      extra={
        <Button
          type="primary"
          icon={<SyncOutlined spin={organize.isPending} />}
          loading={organize.isPending}
          onClick={() =>
            organize.mutate(
              { limit: 40, forceReanalyze: false },
              {
                onSuccess: (res) =>
                  notify.success(`已整理 ${res.profiled} 个商品，聚合出 ${res.clusters} 个同款商品簇`),
              },
            )
          }
        >
          批量 AI 建档并重算同款簇
        </Button>
      }
      styles={{ body: { padding: list.length ? 0 : undefined } }}
    >
      {list.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="尚未生成同款簇：请先点击右上角「批量 AI 建档并重算同款簇」，系统会自动清洗标题并归并多平台同款"
        />
      ) : (
        <Table<ProductCluster>
          rowKey="id"
          size="middle"
          columns={columns}
          dataSource={list}
          loading={clusters.isPending}
          scroll={{ x: 1180 }}
          pagination={{ pageSize: 15, hideOnSinglePage: true }}
        />
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- Tab 4: 全网三合一情报库

function WebIntelTab({ onOpenProduct }: { onOpenProduct: (id: number) => void }) {
  const intel = useAiIntelList(40);
  const list = intel.data ?? [];

  const columns: TableColumnsType<WebIntelListItem> = [
    {
      title: '商品',
      key: 'product',
      width: 260,
      render: (_, r) => (
        <div
          style={{ display: 'flex', gap: 10, alignItems: 'center', cursor: r.productId ? 'pointer' : undefined }}
          onClick={() => r.productId && onOpenProduct(r.productId)}
        >
          <ProductThumb src={r.image} size={42} />
          <div style={{ minWidth: 0 }}>
            <div className="ellipsis" style={{ fontWeight: 500 }}>
              {r.productTitle ?? `商品 #${r.productId}`}
            </div>
            <Space size={6}>
              {r.platform && r.site && <PlatformTag platform={r.platform} site={r.site} />}
              <span>{fmtUsd(r.priceUsd)}</span>
            </Space>
          </div>
        </div>
      ),
    },
    {
      title: 'Amazon / 全网零售价带',
      key: 'marketPrice',
      width: 190,
      render: (_, r) => (
        <div>
          <div>Amazon：{r.marketPrice.amazonPriceRangeUsd ?? DASH}</div>
          <div className="cell-sub">独立站：{r.marketPrice.independentSiteRangeUsd ?? DASH}</div>
        </div>
      ),
    },
    {
      title: '1688 成本与预估毛利率',
      key: 'supply',
      width: 190,
      render: (_, r) => (
        <div>
          <div>
            拿货 {fmtCny(r.supply1688.estimatedSupplyCostCny)} · 头程 {fmtCny(r.supply1688.estimatedShippingCny)}
          </div>
          <div className="cell-sub">
            预估毛利：<b>{r.supply1688.estimatedMarginRate != null ? fmtPct(r.supply1688.estimatedMarginRate) : DASH}</b>
          </div>
        </div>
      ),
    },
    {
      title: '高频差评痛点与改款切入点',
      key: 'pain',
      render: (_, r) => (
        <div style={{ fontSize: 12 }}>
          {r.socialPainpoints.painPoints.slice(0, 2).map((p, i) => (
            <div key={i}>• 痛点：{p}</div>
          ))}
          {r.socialPainpoints.redesignIdeas[0] && (
            <div style={{ color: '#16a34a' }}>★ 改款：{r.socialPainpoints.redesignIdeas[0]}</div>
          )}
        </div>
      ),
    },
    {
      title: '立项建议',
      key: 'verdict',
      width: 120,
      render: (_, r) => {
        const v = r.supply1688.verdict;
        if (v === 'strong_buy') return <Tag color="green">强烈推荐</Tag>;
        if (v === 'watch') return <Tag color="orange">谨慎观望</Tag>;
        if (v === 'pass') return <Tag color="red">建议放弃</Tag>;
        return DASH;
      },
    },
    {
      title: '联网来源',
      key: 'citations',
      width: 160,
      render: (_, r) => (
        <div>
          <Tag>{r.searchPlugin}</Tag>
          <div className="cell-sub">{r.citations.length} 条网页引用</div>
        </div>
      ),
    },
  ];

  return (
    <Card
      title="全网三合一深挖情报库（Amazon比价 · 社媒差评痛点 · 1688 成本毛利）"
      className="section-card"
      extra={<span className="muted">在「选品库」或「同款簇」点开任意商品 →「AI 全网深挖」即可生成</span>}
      styles={{ body: { padding: list.length ? 0 : undefined } }}
    >
      {list.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="暂无单品全网深挖记录：在「选品库」页点开任意感兴趣的商品，切换到「AI 全网深挖」标签页点击按钮即可生成"
        />
      ) : (
        <Table<WebIntelListItem>
          rowKey="id"
          size="middle"
          columns={columns}
          dataSource={list}
          loading={intel.isPending}
          scroll={{ x: 1120 }}
          pagination={{ pageSize: 15, hideOnSinglePage: true }}
        />
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- 主页面

export function AiHubPage() {
  const me = useMe();
  const isAdmin = me.data?.role === 'admin';
  const [activeTab, setActiveTab] = useState('analyst');
  const [drawerProductId, setDrawerProductId] = useState<number | null>(null);

  return (
    <div className="page">
      <AiStatusHeader onSwitchTab={setActiveTab} />

      <Tabs
        activeKey={activeTab}
        onChange={setActiveTab}
        tabBarExtraContent={
          isAdmin ? (
            <Link to="/settings#ai">
              <Button size="small" icon={<SettingOutlined />}>
                内置模型与联网配置
              </Button>
            </Link>
          ) : undefined
        }
        items={[
          {
            key: 'analyst',
            label: (
              <Space size={6}>
                <CompassOutlined />
                <span>Agent 选品与任务工作台</span>
              </Space>
            ),
            children: <AnalystTab onOpenProduct={setDrawerProductId} />,
          },
          {
            key: 'mcp',
            label: (
              <Space size={6}>
                <ApiOutlined />
                <span>MCP 服务总线与扩展</span>
              </Space>
            ),
            children: <McpBusTab />,
          },
          {
            key: 'clusters',
            label: (
              <Space size={6}>
                <ClusterOutlined />
                <span>跨平台同款套利簇</span>
              </Space>
            ),
            children: <ClustersTab onOpenProduct={setDrawerProductId} />,
          },
          {
            key: 'intel',
            label: (
              <Space size={6}>
                <GlobalOutlined />
                <span>全网三合一情报库</span>
              </Space>
            ),
            children: <WebIntelTab onOpenProduct={setDrawerProductId} />,
          },
        ]}
      />

      <ProductDrawer productId={drawerProductId} onClose={() => setDrawerProductId(null)} />
    </div>
  );
}
