/**
 * Phase 3 · CLI 原生视口组件套件（统一出口）
 *
 * `<CliAgentViewport />` 是唯一入口；其余组件在需要单独复用时从这里取
 * （例如流水线步骤只有事件、没有会话时，可以只用 `<CliStreamTimeline />`）。
 */
export { CliAgentViewport, CLI_RUNNER_KINDS, CLI_SANDBOX_MODES, type CliAgentViewportProps } from './CliAgentViewport'
export { CliStreamTimeline, type CliStreamTimelineProps } from './CliStreamTimeline'
export { CliComposer, CLI_SLASH_COMMANDS, detectTrigger, type CliComposerProps, type CliSlashCommand } from './CliComposer'
export { CliStatusBar, type CliStatusBarProps } from './CliStatusBar'
export { CliRawTuiTerminal, type CliRawTuiTerminalProps } from './CliRawTuiTerminal'
export {
  applySessionFrame,
  applyUcipEvent,
  emptyCliStreamState,
  formatTokens,
  historyBlocksOf,
  isUcipEventType,
  planProgress,
  withHistory,
  UCIP_EVENT_TYPES,
  type CliApprovalBlock,
  type CliAssistantBlock,
  type CliBlock,
  type CliDiffBlock,
  type CliDividerBlock,
  type CliExecBlock,
  type CliHistoryBlock,
  type CliStreamState,
  type CliThinkingBlock,
  type CliUsageState,
} from './ucipReducer'
export type { AgentTuiClientFrame, AgentTuiServerFrame } from './tuiFrames'
