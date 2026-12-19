import type { AIModel, AIModelDefaultTasks } from '../services/ai/types/ai-model';
import type { Novel, CoverHistoryItem } from './novel';
import type { SyncConfig, SyncProvider } from './sync';
import type { Memory } from './memory';
import type { AppLocale } from './locale';

/** 「通用设置」分区的稳定序号：首次进入设置页（没有保存过分区）时打开它 */
export const GENERAL_SETTINGS_TAB = 10;
/** 设置页「同步」分区的稳定序号（顶栏同步状态弹窗的「前往同步设置」直接打开这里） */
export const SYNC_SETTINGS_TAB = 2;
/** 设置页「嵌入」分区的保存索引（任务中心后台向量化区的「嵌入设置」直接打开这里） */
export const EMBEDDING_SETTINGS_TAB = 7;

export interface ReadingBackgroundSettings {
  enabled: boolean;
  style: 'moonlit' | 'orbit';
  speed: number;
  /** 透明度百分比，100 时完全不可见 */
  transparency: number;
}

export function normalizeReadingBackground(
  value?: Partial<ReadingBackgroundSettings>,
): ReadingBackgroundSettings {
  const speed = value?.speed;
  const transparency = value?.transparency;
  return {
    enabled: typeof value?.enabled === 'boolean' ? value.enabled : true,
    style: value?.style === 'orbit' ? 'orbit' : 'moonlit',
    speed:
      typeof speed === 'number' && Number.isFinite(speed)
        ? Math.min(1.5, Math.max(0.25, speed))
        : 0.75,
    transparency:
      typeof transparency === 'number' && Number.isFinite(transparency)
        ? Math.min(100, Math.max(0, Math.round(transparency)))
        : 72,
  };
}

/** 月詠桌宠开关：缺省视为开启 */
export function isDeskPetEnabled(settings: Pick<AppSettings, 'showDeskPet'> | undefined): boolean {
  return settings?.showDeskPet !== false;
}

/**
 * 任务默认模型配置
 * 键为任务类型，值为模型 ID 或 null（表示未设置）
 */
export type TaskDefaultModels = {
  [K in keyof AIModelDefaultTasks]?: string | null;
};

/**
 * 记忆注入设置
 */
export interface MemoryInjectionSettings {
  /**
   * 字符预算：一次翻译注入记忆的总字符数上限
   * 默认值：2000
   */
  charBudget: number;
  /**
   * 是否启用语义检索（本地嵌入)
   * 默认值：true
   */
  enableSemantic: boolean;
  /**
   * 最低分数阈值：低于此分的记忆不会被注入
   * 默认值：0.3（最大得分 1.0）
   */
  minScoreThreshold: number;
  /**
   * 是否已看过"语义记忆检索"首次使用温和提示
   * 默认值：false
   */
  hasSeenIntro: boolean;
  /**
   * 嵌入模型是否已成功下载并缓存过
   * 默认值：false。首次初始化成功后设为 true，
   * 用于区分"从未下载"和"已缓存可预热"两种场景。
   */
  embeddingModelCached: boolean;
}

/**
 * 网站-代理映射条目
 */
export interface ProxySiteMappingEntry {
  /**
   * 是否启用此映射规则
   * 默认值：true
   */
  enabled?: boolean;
  /**
   * 可用的代理 URL 列表
   */
  proxies: string[];
}

export const AGENT_MCP_PERMISSION_MODES = ['read_only', 'translate_and_edit', 'full'] as const;
export type AgentMcpPermissionMode = (typeof AGENT_MCP_PERMISSION_MODES)[number];

export const AGENT_MCP_WRITE_MODES = ['append', 'overwrite'] as const;
export type AgentMcpWriteMode = (typeof AGENT_MCP_WRITE_MODES)[number];

export const DEFAULT_AGENT_MCP_PORT = 48321;

/**
 * 外部 Agent / MCP 与 WebMCP 的设备本地配置（绝不参与 Gist 同步或备份导出）
 */
export interface AgentMcpSettings {
  /** 是否开启 Electron 本地 Streamable HTTP MCP 服务端（默认关闭） */
  desktopServerEnabled: boolean;
  /** 本地 MCP 服务端监听端口（仅 127.0.0.1，范围 1024..65535，默认 48321） */
  desktopPort: number;
  /** 本地 MCP 服务端 Bearer Token（32 字节 hex，本机生成与轮换） */
  desktopAuthToken: string;
  /** 是否开启浏览器端 WebMCP 注册（默认关闭；Electron 端忽略） */
  webMcpEnabled: boolean;
  /** 外部工具权限分级（默认 translate_and_edit） */
  permissionMode: AgentMcpPermissionMode;
  /** 批量写回译文默认模式（默认 append 新增版本并选中） */
  defaultWriteMode: AgentMcpWriteMode;
  /** 外部写类工具成功执行后是否弹出轻量 Toast 提示（默认开启） */
  notifyOnWrite: boolean;
}

export const DEFAULT_AGENT_MCP_SETTINGS: AgentMcpSettings = {
  desktopServerEnabled: false,
  desktopPort: DEFAULT_AGENT_MCP_PORT,
  desktopAuthToken: '',
  webMcpEnabled: false,
  permissionMode: 'translate_and_edit',
  defaultWriteMode: 'append',
  notifyOnWrite: true,
};

/**
 * 应用设置接口
 */
export interface AppSettings {
  /** 用户明确选择的界面语言；缺失时按本机系统语言匹配，不伪造同步偏好。 */
  uiLocale?: AppLocale;
  /**
   * 最后编辑时间
   */
  lastEdited: Date;
  /**
   * 爬虫并发数限制（同时进行的请求数量）
   * 默认值：3
   */
  scraperConcurrencyLimit: number;
  /**
   * 章节任务队列「最大同时进行任务」（翻译 / 润色 / 校对共享）
   * 取值 1–5，默认 2；读取时一律经 pickTaskQueueMaxConcurrent 钳制
   */
  taskQueueMaxConcurrent?: number;
  /**
   * 各任务的默认 AI 模型配置
   * 键为任务类型（translation、proofreading、termsTranslation、assistant）
   * 值为模型 ID 或 null（表示未设置）
   */
  taskDefaultModels?: TaskDefaultModels;
  /** 各任务模型选择的修改时间（毫秒）；独立于标签页、代理等应用设置。 */
  taskDefaultModelsUpdatedAt?: Partial<Record<keyof AIModelDefaultTasks, number>>;
  /**
   * 最后打开的设置标签页（稳定序号，见 useSettingsPage 的 SETTINGS_TAB_DEFS）
   * 默认值：GENERAL_SETTINGS_TAB（通用设置）
   */
  lastOpenedSettingsTab?: number;
  /**
   * 是否启用代理
   * 默认值：true
   */
  proxyEnabled?: boolean;
  /**
   * 代理 URL 模板
   * 格式：http://abc.xyz?url={url}
   * 其中 {url} 会被替换为实际要请求的 URL
   * 默认值：https://api.allorigins.win/raw?url={url}
   */
  proxyUrl?: string;
  /**
   * @deprecated 已退役：抓取不再在代理列表中轮转，改由 Firecrawl 回退兜底。仅为读取兼容保留。
   */
  proxyAutoSwitch?: boolean;
  /**
   * @deprecated 已退役：由 firecrawlAutoAddMapping 取代。仅为读取兼容保留。
   */
  proxyAutoAddMapping?: boolean;
  /**
   * 网站-代理映射关系
   * 键为根域名（如 "kakuyomu.jp"），值为映射配置（启用状态 + 按优先级排列的代理 URL 列表）。
   * 列表中可包含保留令牌 'firecrawl'（见 FIRECRAWL_MAPPING_TOKEN），表示经 Firecrawl 抓取。
   */
  proxySiteMapping?: Record<string, ProxySiteMappingEntry>;
  /**
   * 用户自定义的代理列表
   * 每个代理包含名称和 URL
   * 默认包含一些预设代理
   */
  proxyList?: Array<{
    id: string;
    name: string;
    url: string;
    description?: string;
  }>;
  /**
   * Tavily 搜索 API Key
   * 用于网络搜索功能 (https://tavily.com/)
   */
  tavilyApiKey?: string | undefined;
  /**
   * Firecrawl API Key（https://firecrawl.dev/）
   * 未配置时使用 keyless 模式（按 IP 每日限额）
   */
  firecrawlApiKey?: string | undefined;
  /** 各 API Key 的修改时间（毫秒）；字段缺失但时间存在表示明确清空。 */
  apiKeysUpdatedAt?: Partial<Record<'tavilyApiKey' | 'firecrawlApiKey', number>>;
  /**
   * 是否启用 Firecrawl 回退（网页抓取被拦截时，以及 AI 助手 / 导入的网络搜索与网页读取）
   * 默认值：true
   */
  firecrawlFallbackEnabled?: boolean;
  /**
   * 回退成功时是否自动把 firecrawl 置顶写入该站点的网站映射
   * 默认值：true
   */
  firecrawlAutoAddMapping?: boolean;
  /**
   * 书籍列表排序选项
   * 默认值：'default'
   */
  booksSortOption?: string;
  /**
   * 是否已关闭首次启动快速开始弹窗
   * 默认值：false（首次启动会自动展示）
   */
  quickStartDismissed?: boolean;
  /**
   * 是否在桌面端右下角显示月詠桌宠（转述翻译与助手进度）
   * 默认值：true（缺省视为开启）
   */
  showDeskPet?: boolean;
  /** 桌面和平板章节阅读的页边背景偏好 */
  readingBackground?: ReadingBackgroundSettings;
  /** 只在修改阅读背景时推进，不随设置标签切换改变。 */
  readingBackgroundUpdatedAt?: number;
  /**
   * 记忆注入相关设置
   */
  memoryInjection?: MemoryInjectionSettings;
  /**
   * 全局开关:是否启用本地嵌入(Transformers.js + Bekko a25m)。
   * 默认值:false(用户主动开启,避免首次启动就触发 ~190 MiB 模型下载)
   *
   * 关闭时:
   * - 应用启动不 warmup / 不下载嵌入模型
   * - EmbeddingQueue 收到的任务保留但不处理,等开启后再消费
   * - `query_chapter` 工具直接返回"功能未启用"错误
   * - 记忆检索降级为纯关键词(不走语义打分，访问时间不参与相关性排序)
   *
   * 此开关是"总电源",作用域覆盖记忆 + 章节两类嵌入;`memoryInjection.enableSemantic`
   * 只是记忆注入打分管线里的语义信号子开关,在总开关为 true 时才有意义。
   */
  enableLocalEmbedding?: boolean;
  /**
   * 外部 Agent / MCP 与 WebMCP 设备本地配置（不参与 Gist 同步与备份导出）
   */
  agentMcp?: AgentMcpSettings;
  /**
   * 当前设备选中的同步方式（N 选 1，设备本地配置，不参与远端同步与备份导出）
   */
  syncProvider?: SyncProvider;
}

export interface Settings {
  aiModels: AIModel[];
  sync: SyncConfig[];
  novels: Novel[];
  coverHistory?: CoverHistoryItem[];
  memories?: Memory[];
  appSettings?: AppSettings;
}

export interface ExportResult {
  success: boolean;
  message?: string;
  error?: string;
}

export interface ImportResult {
  success: boolean;
  message?: string;
  error?: string;
  /** 可选字段缺失表示文件中没有该部分（导入时保持本机数据不变），空数组表示清空 */
  data?: {
    models?: AIModel[];
    sync?: SyncConfig[];
    novels?: Novel[];
    coverHistory?: CoverHistoryItem[];
    memories?: Memory[];
    appSettings?: AppSettings;
  };
}
