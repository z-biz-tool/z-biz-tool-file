import {
  Alert,
  Button,
  Card,
  Col,
  Progress,
  Row,
  Space,
  Spin,
  Statistic,
  Table,
  Tag,
  Typography,
} from "antd";
import {
  ClearOutlined,
  DeleteOutlined,
  FileSearchOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import type { JunkCategory, JunkReport, ScanProgress } from "../../ipc_contract";
import { formatBytes } from "../../lib/format";
import { RISK_LABELS, riskColor } from "../../lib/ui";
import { EmptyState } from "../../../../_shared";

const { Text } = Typography;

interface Props {
  report: JunkReport | null;
  selectedIds: string[];
  onSelectedIdsChange: (ids: string[]) => void;
  scanning: boolean;
  cleaning: boolean;
  /** 后端逐目录推送的进度帧；null 表示还没有收到 */
  progress: ScanProgress | null;
  cancelRequested: boolean;
  onScan: () => void;
  onCancelScan: () => void;
  onRequestCleanup: () => void;
}

export function CleanupTab({
  report,
  selectedIds,
  onSelectedIdsChange,
  scanning,
  cleaning,
  progress,
  cancelRequested,
  onScan,
  onCancelScan,
  onRequestCleanup,
}: Props) {
  // 百分比只按"扫完的目录数 / 白名单放行的目录数"算，不预估时间也不补合成点。
  const percent =
    progress && progress.totalPaths > 0
      ? Math.min(100, Math.round((progress.scannedPaths / progress.totalPaths) * 100))
      : 0;

  // 清理是长任务但后端**没有**进度帧也没有中断通路：这里只给"在删多少"这种
  // 可观测的量（来自扫描结果里已勾选类别的合计），不编造百分比、不假装能取消。
  const selectedFiles = (report?.categories ?? [])
    .filter((c) => selectedIds.includes(c.id))
    .reduce((sum, c) => sum + c.fileCount, 0);
  const selectedBytes = (report?.categories ?? [])
    .filter((c) => selectedIds.includes(c.id))
    .reduce((sum, c) => sum + c.sizeBytes, 0);

  return (
    <Card
      title={
        <Space>
          <ClearOutlined style={{ color: "var(--ant-color-success)" }} />
          <span>垃圾文件扫描与清理</span>
        </Space>
      }
      extra={
        <Space>
          {/* antd 的 loading 按钮仍可点击，不 disabled 就会重复下发扫描 */}
          <Button
            type="primary"
            icon={<SearchOutlined />}
            onClick={onScan}
            loading={scanning}
            disabled={scanning}
          >
            扫描垃圾
          </Button>
          {scanning && (
            <Button danger onClick={onCancelScan} disabled={cancelRequested}>
              {cancelRequested ? "取消中…" : "取消扫描"}
            </Button>
          )}
          <Button
            danger
            icon={<DeleteOutlined />}
            loading={cleaning}
            disabled={!report || selectedIds.length === 0 || scanning}
            onClick={onRequestCleanup}
          >
            清理选中 ({selectedIds.length})
          </Button>
        </Space>
      }
    >
      {cleaning && (
        <div style={{ marginBottom: 16 }}>
          <Space size={8}>
            <Spin size="small" />
            <Text type="secondary" style={{ fontSize: 12 }}>
              正在删除所选 {selectedIds.length} 类、共 {selectedFiles.toLocaleString()} 个文件（预计释放{" "}
              {formatBytes(selectedBytes)}）。后端不提供逐个进度，也无法中途停止 ——
              不画进度条是因为没有真实进度可画；详情与结果在确认框里。
            </Text>
          </Space>
        </div>
      )}
      {scanning && (
        <div style={{ marginBottom: 16 }}>
          <Progress percent={percent} status={cancelRequested ? "exception" : "active"} />
          <Space orientation="vertical" size={2}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              {progress
                ? `已扫描 ${progress.scannedPaths} / ${progress.totalPaths} 个目录 · 当前目录 ${progress.currentPathFiles.toLocaleString()} 个文件 · 累计 ${progress.foundFiles.toLocaleString()} 个 / ${formatBytes(progress.foundBytes)}`
                : "正在准备扫描清单…"}
            </Text>
            {progress?.currentPath && (
              <Text type="secondary" code style={{ fontSize: 11, wordBreak: "break-all" }}>
                {progress.currentPath}
              </Text>
            )}
          </Space>
        </div>
      )}
      {!report ? (
        <EmptyState
          icon={<ClearOutlined style={{ fontSize: 56, color: "var(--ant-color-text-tertiary)" }} />}
          title="点击“扫描垃圾”开始分析"
          description="扫描缓存、临时文件、回收站等；受保护目录会被自动跳过。"
          action={
            <Button type="primary" icon={<SearchOutlined />} onClick={onScan}>
              扫描垃圾
            </Button>
          }
        />
      ) : (
        <>
          {report.cancelled && (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 16 }}
              title="本次扫描已被取消"
              description="下面的结果只包含取消前扫完的部分，不代表可清理空间的全貌；如需完整数据请重新扫描。"
            />
          )}
          <Row gutter={16} style={{ marginBottom: 16 }}>
            <Col span={8}>
              <Statistic
                title="可清理空间"
                value={formatBytes(report.totalSizeBytes)}
                styles={{ content: { color: "var(--ant-color-success)", fontSize: 28 } }}
              />
            </Col>
            <Col span={8}>
              <Statistic
                title="可清理文件数"
                value={report.totalFiles.toLocaleString()}
                prefix={<FileSearchOutlined />}
              />
            </Col>
            <Col span={8}>
              <Statistic
                title="扫描耗时"
                value={`${report.scanTimeMs} ms`}
                styles={{ content: { color: "var(--ant-color-primary)" } }}
              />
            </Col>
          </Row>

          <Table<JunkCategory>
            rowKey="id"
            rowSelection={{
              selectedRowKeys: selectedIds,
              onChange: (keys) => onSelectedIdsChange(keys as string[]),
            }}
            columns={[
              {
                title: "类别",
                dataIndex: "name",
                render: (name: string, record) => (
                  <Space orientation="vertical" size={0}>
                    <strong>{name}</strong>
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      {record.description}
                    </Text>
                  </Space>
                ),
              },
              {
                title: "风险等级",
                dataIndex: "riskLevel",
                width: 100,
                render: (level: string) => (
                  <Tag color={riskColor(level)}>{RISK_LABELS[level] ?? level}</Tag>
                ),
              },
              {
                title: "文件数",
                dataIndex: "fileCount",
                width: 120,
                render: (n: number) => n.toLocaleString(),
              },
              {
                title: "占用空间",
                dataIndex: "sizeBytes",
                width: 150,
                render: (size: number) => (
                  <span style={{ fontWeight: 600, color: "var(--ant-color-success)" }}>
                    {formatBytes(size)}
                  </span>
                ),
              },
              {
                title: "路径",
                dataIndex: "paths",
                render: (paths: string[]) => (
                  <Space orientation="vertical" size={0}>
                    {paths.slice(0, 2).map((p, i) => (
                      <Text key={i} code style={{ fontSize: 11 }}>
                        {p}
                      </Text>
                    ))}
                    {paths.length > 2 && (
                      <Text type="secondary" style={{ fontSize: 11 }}>
                        …等 {paths.length} 个
                      </Text>
                    )}
                  </Space>
                ),
              },
            ]}
            dataSource={report.categories}
            pagination={false}
            size="middle"
          />
        </>
      )}
    </Card>
  );
}
