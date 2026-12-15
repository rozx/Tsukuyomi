import type { EmbeddingBackend, WebGpuPowerPreference } from './embedding';

export const RERANK_QUERY_LIMIT = 128;

export interface RankRequest {
  query: string;
  passages: string[];
  powerPreference?: WebGpuPowerPreference;
}

export interface RankWarmupRequest {
  powerPreference?: WebGpuPowerPreference;
}

export type RankWorkerMessage = RankRequest | RankWarmupRequest | null;

export type RankReply =
  | { status: 'loading'; percent?: number | undefined }
  | { status: 'ready'; backend: EmbeddingBackend; logits?: number[] | undefined }
  | { status: 'failed' };

export type RankState = RankReply | { status: 'idle' };
