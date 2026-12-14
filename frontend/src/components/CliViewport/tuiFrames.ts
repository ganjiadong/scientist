/**
 * Phase 3 · CLI 原生 TUI 接管的帧类型（下行在 `api/types.ts`，上行在这里）
 *
 * 下行（服务端 → 浏览器）：`ready` / `data` / `exit` / `error` / `heartbeat`
 * 上行（浏览器 → 服务端）：`input` / `resize` / `ping`
 *
 * 与容器终端（`api/terminal.ts`）的协议一致 —— 复用的是同一个 `TerminalRegistry` PTY。
 */
export type {
  AgentTuiDataFrame,
  AgentTuiErrorFrame,
  AgentTuiExitFrame,
  AgentTuiHeartbeatFrame,
  AgentTuiReadyFrame,
  AgentTuiServerFrame,
} from '../../api/types'

export type AgentTuiClientFrame =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'ping' }
