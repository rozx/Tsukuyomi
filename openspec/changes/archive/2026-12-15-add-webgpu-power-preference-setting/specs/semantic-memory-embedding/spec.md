# semantic-memory-embedding Spec Delta

## MODIFIED Requirements

### Requirement: Local embedding service

The system SHALL generate L2-normalized 384-dimensional mean-pooled embeddings locally in a Web Worker using `@huggingface/transformers` (dynamically imported) with `hotchpotch/bekko-embedding-v1-a25m`. On WebGPU, it SHALL apply the device-local `powerPreference` setting (default `'low-power'`, configurable to `'high-performance'`), keep at least 512 query-cache entries, and pace background `'document'` batches while allowing immediate `'query'` preemption.

#### Scenario: Vector version identifier

- **GIVEN** the embedding service is ready
- **WHEN** it reports its model version
- **THEN** the version string encodes model, dimensions, pooling, and raw-input mode (`bekko-embedding-v1-a25m@384@mean@raw`)
- **AND** memory vectors are tagged with that version plus the memory segmentation suffix (`@ms2`)

#### Scenario: WebGPU initialization uses low-power preference

- **GIVEN** WebGPU is available and no custom WebGPU power preference has been saved on the device
- **WHEN** `EmbeddingRuntime.init()` probes the adapter and initializes `@huggingface/transformers`
- **THEN** `navigator.gpu.requestAdapter` SHALL be invoked with `{ powerPreference: 'low-power' }` first
- **AND** `env.backends.onnx.webgpu.powerPreference` SHALL be set to `'low-power'` before pipeline creation

#### Scenario: WebGPU initialization honors high-performance preference

- **GIVEN** WebGPU is available and the device-local WebGPU power preference is set to `'high-performance'`
- **WHEN** `EmbeddingRuntime.init('high-performance')` or `EmbeddingService.init()` runs
- **THEN** `navigator.gpu.requestAdapter` SHALL be invoked with `{ powerPreference: 'high-performance' }` first
- **AND** `env.backends.onnx.webgpu.powerPreference` SHALL be set to `'high-performance'` before pipeline creation

#### Scenario: Changing WebGPU power preference in settings recreates active worker without syncing

- **GIVEN** the user opens desktop Embedding settings with local embedding enabled
- **WHEN** the user switches the WebGPU power preference between `'low-power'` and `'high-performance'`
- **THEN** the preference SHALL be saved locally on the device (`localStorage`) without modifying synced `AppSettings`
- **AND** if `EmbeddingService` is not idle, it SHALL dispose the existing Worker and initialize a fresh Worker with the new preference
- **AND** if `EmbeddingService` is idle, it SHALL NOT trigger model download or warmup automatically
