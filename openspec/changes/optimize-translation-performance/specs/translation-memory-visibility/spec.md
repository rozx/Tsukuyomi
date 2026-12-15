# translation-memory-visibility Spec Delta

## MODIFIED Requirements

### Requirement: Chapter memory preview panel

The book details page SHALL show the memories that would be injected for the current chapter. While foreground translation tasks are running and the chapter memory popover is closed, memory-change notifications SHALL be deferred and coalesced until the popover opens or active translation tasks complete; during background embedding queue runs, streaming `embedding-updated` events SHALL be coalesced without prematurely clearing the displayed preview count.

#### Scenario: Preview states

- **GIVEN** the user opens the chapter memory popover
- **WHEN** the panel renders
- **THEN** it shows "检索记忆中..." while loading, "未参考记忆" when nothing is selected, and otherwise "AI 参考了 N 条记忆" followed by one row per memory with its summary

#### Scenario: Preview refreshes

- **GIVEN** the chapter memory preview is shown
- **WHEN** the selected chapter or its paragraph count changes, or a memory is saved or deleted from the detail dialog
- **THEN** the preview is recomputed

#### Scenario: Opening a memory

- **GIVEN** the preview lists memories
- **WHEN** the user clicks a row or its view button
- **THEN** the memory detail dialog opens for that memory

#### Scenario: Deferring memory change refreshes while translating with closed popover

- **GIVEN** a chapter memory preview is already computed, foreground translation tasks are active, and the chapter memory popover is closed
- **WHEN** memory create, update, or `embedding-updated` events fire for the current book
- **THEN** the preview SHALL NOT immediately run full-chapter semantic memory scoring while the popover remains closed and translation is active
- **AND** the previously displayed preview count SHALL remain intact without flickering to zero
- **AND** when the user opens the memory popover or all active translation tasks finish, the preview SHALL recompute once to reflect the accumulated changes

#### Scenario: Coalescing background embedding-updated bursts

- **GIVEN** the background embedding queue is actively processing batches (`EmbeddingQueue.isRunning() === true`)
- **WHEN** multiple `embedding-updated` events arrive for the current book
- **THEN** the preview SHALL preserve existing displayed references during the debounce window and coalesce refreshes using a longer trailing delay
