import { getToolName, isDataUIPart, isToolUIPart } from 'ai'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import { type LocalAgentPlanEntry, LocalAgentPlanSchema } from '@shared/ai/localAgent'
import { normalizeTaskStatus, parseTaskGetResult } from '@shared/ai/taskGetResult'
import { type DeferredToolResultRef, isDeferredToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import { readCherryCallMeta } from '@shared/data/types/uiParts'
import { isPlainRecord } from '@shared/utils/type'

import { normalizeStoredMessagePart } from './legacyPartNormalizer'

export const SYNTHETIC_TASK_PLAN_DATA_ID = 'task-plan'

const PARENT_METADATA_NAMESPACES = ['claude-code', 'cherry'] as const
const PARENT_METADATA_FIELDS = ['providerMetadata', 'callProviderMetadata', 'resultProviderMetadata'] as const
const TITLE_KEYS = ['subject', 'task', 'description', 'activeForm'] as const
const ID_KEYS = ['id', 'taskId', 'task_id'] as const

type ToolPart = Extract<CherryMessagePart, { type: string; toolCallId: string }>

function hasParentToolCallId(part: CherryMessagePart): boolean {
  const direct = (part as unknown as { parentToolUseId?: unknown }).parentToolUseId
  if (typeof direct === 'string' && direct.length > 0) return true

  for (const field of PARENT_METADATA_FIELDS) {
    const metadata = (part as unknown as Record<string, unknown>)[field]
    if (!isPlainRecord(metadata)) continue
    for (const namespace of PARENT_METADATA_NAMESPACES) {
      const entry = metadata[namespace]
      if (!isPlainRecord(entry)) continue
      const parentId = entry.parentToolCallId ?? entry.parentToolUseId
      if (typeof parentId === 'string' && parentId.length > 0) return true
    }
  }
  return false
}

function asTaskString(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function firstTaskString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = asTaskString(record[key])
    if (value) return value
  }
  return undefined
}

function isOrdinalTaskTitle(value: string | undefined): boolean {
  return !!value && /^#?\d+$/.test(value.trim())
}

function getTaskId(record: Record<string, unknown>): string | undefined {
  return firstTaskString(record, ID_KEYS)
}

function getTaskTitle(record: Record<string, unknown>, fallback?: string): string | undefined {
  for (const key of TITLE_KEYS) {
    const value = record[key]
    if (isPlainRecord(value)) {
      const nested = getTaskTitle(value)
      if (nested && !isOrdinalTaskTitle(nested)) return nested
    }
    const title = asTaskString(value)
    if (title && !isOrdinalTaskTitle(title)) return title
  }
  return fallback && !isOrdinalTaskTitle(fallback) ? fallback : undefined
}

function getTaskActiveText(record: Record<string, unknown>): string | undefined {
  return firstTaskString(record, ['activeText', 'activeForm', 'description'])
}

function isDeletedTaskStatus(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === 'deleted'
}

type TaskPlanToolName = 'TodoWrite' | 'TaskCreate' | 'TaskUpdate' | 'TaskList' | 'TaskGet'

function resolveCanonicalTool(part: ToolPart): CanonicalToolCall | undefined {
  return readCherryCallMeta(part)?.canonicalTool ?? readCherryCallMeta(normalizeStoredMessagePart(part))?.canonicalTool
}

function resolveTaskPlanTool(
  part: ToolPart,
  includeTaskGet = false
): { name: TaskPlanToolName; canonical: CanonicalToolCall } | undefined {
  const canonical = resolveCanonicalTool(part)
  if (!canonical) return undefined
  if (canonical.kind === 'todo_write') return { name: 'TodoWrite', canonical }
  if (canonical.kind === 'task_control') {
    switch (canonical.action) {
      case 'get':
        return includeTaskGet ? { name: 'TaskGet', canonical } : undefined
      case 'create':
        return { name: 'TaskCreate', canonical }
      case 'update':
        return { name: 'TaskUpdate', canonical }
      case 'list':
        return { name: 'TaskList', canonical }
      default:
        return undefined
    }
  }
  return undefined
}

function isExplicitlyFailedTaskPlanResult(
  part: ToolPart,
  toolName: TaskPlanToolName,
  canonical: CanonicalToolCall
): boolean {
  if (canonical.status === 'failed') return true
  const output = 'output' in part && part.output !== undefined ? part.output : canonical.output
  return isExplicitlyFailedTaskPlanOutput(output, toolName)
}

function isExplicitlyFailedTaskPlanOutput(output: unknown, toolName: TaskPlanToolName): boolean {
  if (!isPlainRecord(output)) return false
  const wrapped = isPlainRecord(output.content) ? output.content : undefined
  if (output.isError === true || wrapped?.isError === true) return true
  return toolName === 'TaskUpdate' && (output.success === false || wrapped?.success === false)
}

function resolveEligibleTaskPlanTool(part: ToolPart, includeTaskGet = false) {
  if (part.state !== 'output-available' && part.state !== 'input-available') return
  const resolved = resolveTaskPlanTool(part, includeTaskGet)
  if (!resolved || isExplicitlyFailedTaskPlanResult(part, resolved.name, resolved.canonical)) return
  return resolved
}

export function getFailedTaskPlanCanonicalTool(part: CherryMessagePart): CanonicalToolCall | undefined {
  if (!isToolUIPart(part) || part.state !== 'output-available' || ('preliminary' in part && Boolean(part.preliminary)))
    return undefined
  const resolved = resolveTaskPlanTool(part, true)
  if (resolved) {
    return isExplicitlyFailedTaskPlanResult(part, resolved.name, resolved.canonical) ? resolved.canonical : undefined
  }
  const rawName = getToolName(part).trim()
  if (rawName === 'todo_write' && 'output' in part && isExplicitlyFailedTaskPlanOutput(part.output, 'TodoWrite')) {
    return { kind: 'todo_write', rawName, todos: [] }
  }
  return undefined
}

function getTaskControlInput(part: ToolPart, canonical: CanonicalToolCall): unknown {
  if (canonical.kind === 'task_control' && canonical.rawInput !== undefined) {
    return canonical.rawInput
  }
  return 'input' in part ? part.input : undefined
}

function getTaskControlOutput(part: ToolPart, canonical: CanonicalToolCall): unknown {
  if ('output' in part && part.output !== undefined) return part.output
  return canonical.kind === 'task_control' ? canonical.output : undefined
}

function hasNonEmptyRawTodoInput(part: ToolPart): boolean {
  if (!('input' in part) || !isPlainRecord(part.input)) return false
  for (const key of ['todos', 'items', 'steps'] as const) {
    const raw = part.input[key]
    if (Array.isArray(raw) && raw.length > 0) return true
  }
  return false
}

function getTodoSnapshotEntries(part: ToolPart, canonical: CanonicalToolCall): LocalAgentPlanEntry[] | undefined {
  if (canonical.kind !== 'todo_write') return undefined
  if (part.state !== 'output-available' && part.state !== 'input-available') return undefined

  const entries: LocalAgentPlanEntry[] = canonical.todos.flatMap((todo, index) => {
    const content = todo.content.trim()
    if (!content) return []
    const activeForm =
      typeof todo.activeForm === 'string' && todo.activeForm.trim() ? todo.activeForm.trim() : undefined

    return [
      {
        id: `todo:${index}:${content}`,
        content,
        status: normalizeTaskStatus(todo.status) ?? 'pending',
        ...(activeForm ? { activeForm } : {})
      }
    ]
  })

  // Guard against upstream normalizers dropping unparseable items into `todos: []`:
  // only an actually empty snapshot may clear an existing or native plan.
  if (entries.length === 0 && (part.state === 'input-available' || hasNonEmptyRawTodoInput(part))) {
    return undefined
  }
  return entries
}

function getNextTaskOrdinalId(taskMap: ReadonlyMap<string, LocalAgentPlanEntry>): string {
  for (let index = 1; index <= taskMap.size + 1; index += 1) {
    const id = String(index)
    if (!taskMap.has(id)) return id
  }
  return String(taskMap.size + 1)
}

interface TaskPlanLedgerState {
  tasks: Map<string, LocalAgentPlanEntry>
  currentPlanTaskIds?: Set<string>
  planMessageId?: string
  listSnapshotMessageId?: string
  // Lookups refine display status only. A null base marks a row with no local writer.
  lookupBaseStatuses?: Map<string, LocalAgentPlanEntry['status'] | null>
}

function settledTaskGet(part: ToolPart, output: unknown) {
  if (part.state !== 'output-available' || part.preliminary) return
  return parseTaskGetResult(output)
}

function syntheticPlanSlot(parts: readonly CherryMessagePart[]): 'stored' | 'append' | number {
  let rollbackIndex: number | undefined
  for (const [index, part] of parts.entries()) {
    if (part.type !== 'data-agent-plan' || part.id !== SYNTHETIC_TASK_PLAN_DATA_ID) continue
    // ReplyLedger rolls back an optimistic plan with {}. Even { entries: [] } is a stored snapshot.
    if (rollbackIndex !== undefined || !isPlainRecord(part.data) || Object.keys(part.data).length > 0) return 'stored'
    rollbackIndex = index
  }
  return rollbackIndex ?? 'append'
}

export function hasHistoricalTaskGetCandidate(parts: readonly CherryMessagePart[]): boolean {
  return (
    syntheticPlanSlot(parts) !== 'stored' &&
    parts.some((part) => {
      if (!isToolUIPart(part) || hasParentToolCallId(part)) return false
      const resolved = resolveEligibleTaskPlanTool(part, true)
      return (
        resolved?.name === 'TaskGet' && Boolean(settledTaskGet(part, getTaskControlOutput(part, resolved.canonical)))
      )
    })
  )
}

function applyTaskLedgerPart(
  state: TaskPlanLedgerState,
  part: ToolPart,
  canonical: CanonicalToolCall,
  fallbackId: string,
  toolName: Exclude<TaskPlanToolName, 'TodoWrite'>,
  messageId: string,
  resolveDeferredOutput?: (ref: DeferredToolResultRef) => unknown
): 'applied' | 'ignored' | 'unresolved-deferred' {
  const taskMap = state.tasks
  const input = getTaskControlInput(part, canonical)
  const rawOutput = getTaskControlOutput(part, canonical)
  let output = rawOutput
  if (part.state === 'output-available' && isDeferredToolOutput(rawOutput)) {
    const resolved = resolveDeferredOutput?.(rawOutput.$deferredToolResult)
    if (resolved !== undefined) {
      if (isExplicitlyFailedTaskPlanOutput(resolved, toolName)) return 'ignored'
      output = resolved
    } else if (toolName === 'TaskList') {
      return 'unresolved-deferred'
    }
  }

  if (toolName === 'TaskGet') {
    const task = settledTaskGet(part, output)
    if (!task) return 'ignored'
    const { subject, status } = task
    const id = task.id ?? (isPlainRecord(input) ? getTaskId(input) : undefined) ?? fallbackId
    if (state.currentPlanTaskIds && !state.currentPlanTaskIds.has(id)) return 'ignored'
    const existing = taskMap.get(id)
    state.lookupBaseStatuses ??= new Map()
    if (!state.lookupBaseStatuses.has(id)) state.lookupBaseStatuses.set(id, existing?.status ?? null)
    const activeForm = existing?.activeForm
    taskMap.set(id, { id, content: subject, status, ...(activeForm ? { activeForm } : {}) })
    return 'applied'
  }

  if (toolName === 'TaskCreate') {
    if (!state.currentPlanTaskIds && state.lookupBaseStatuses) {
      for (const [id, base] of state.lookupBaseStatuses) {
        if (base !== null) continue
        taskMap.delete(id)
        state.lookupBaseStatuses.delete(id)
      }
    }
    let currentPlanCompleted = taskMap.size > 0
    for (const [id, task] of taskMap) {
      if ((state.lookupBaseStatuses?.get(id) ?? task.status) !== 'completed') {
        currentPlanCompleted = false
        break
      }
    }
    const currentPlanFromEarlierMessage =
      state.currentPlanTaskIds !== undefined && state.planMessageId !== undefined && state.planMessageId !== messageId
    const listOnlyFromEarlierMessage =
      state.currentPlanTaskIds === undefined &&
      taskMap.size > 0 &&
      state.listSnapshotMessageId !== undefined &&
      state.listSnapshotMessageId !== messageId
    if (currentPlanCompleted || currentPlanFromEarlierMessage || listOnlyFromEarlierMessage) {
      taskMap.clear()
      state.lookupBaseStatuses = undefined
      state.currentPlanTaskIds = new Set()
      state.planMessageId = messageId
      state.listSnapshotMessageId = undefined
    } else if (taskMap.size === 0 && !state.currentPlanTaskIds) {
      state.currentPlanTaskIds = new Set()
      state.planMessageId = messageId
    }

    const inputRecord = isPlainRecord(input) ? input : {}
    const outputRecord = isPlainRecord(output) ? output : {}
    const outputTask = isPlainRecord(outputRecord.task) ? outputRecord.task : undefined
    const outputTextId =
      typeof output === 'string' ? output.match(/^Task #(\S+) created successfully:/)?.[1] : undefined
    const id =
      (outputTask ? getTaskId(outputTask) : undefined) ?? outputTextId ?? getNextTaskOrdinalId(taskMap) ?? fallbackId
    const content = (outputTask ? getTaskTitle(outputTask) : undefined) ?? getTaskTitle(inputRecord, id) ?? id
    const activeForm = getTaskActiveText(inputRecord)
    state.lookupBaseStatuses?.delete(id)
    taskMap.set(id, {
      id,
      content,
      status: 'pending',
      ...(activeForm ? { activeForm } : {})
    })
    state.currentPlanTaskIds?.add(id)
    return 'applied'
  }

  if (toolName === 'TaskUpdate') {
    const inputRecord = isPlainRecord(input) ? input : {}
    const id = getTaskId(inputRecord) ?? (isPlainRecord(output) ? getTaskId(output) : undefined) ?? fallbackId
    const taskStatus = inputRecord.status ?? (isPlainRecord(output) ? output.status : undefined)
    if (isDeletedTaskStatus(taskStatus)) {
      if (part.state !== 'output-available') return 'ignored'
      const deleted = (isPlainRecord(output) && output.success === true) || output === `Updated task #${id} deleted`
      if (!deleted) return 'ignored'
      taskMap.delete(id)
      state.lookupBaseStatuses?.delete(id)
      state.currentPlanTaskIds?.delete(id)
      return 'applied'
    }
    const existing = taskMap.get(id)
    const base = state.lookupBaseStatuses?.get(id)
    state.lookupBaseStatuses?.delete(id)
    const status = normalizeTaskStatus(inputRecord.status)
    const content = getTaskTitle(inputRecord, existing?.content ?? id) ?? existing?.content ?? id
    const activeForm = getTaskActiveText(inputRecord) ?? existing?.activeForm
    taskMap.set(id, {
      id,
      content,
      status: status ?? (base === undefined ? existing?.status : base) ?? 'pending',
      ...(activeForm ? { activeForm } : {})
    })
    return 'applied'
  }

  if (toolName === 'TaskList') {
    if (part.state !== 'output-available') return 'ignored'

    let rows: unknown[]
    if (isPlainRecord(output) && Array.isArray(output.tasks)) {
      rows = output.tasks
    } else if (typeof output === 'string' && /^no tasks found\b/i.test(output.trim())) {
      rows = []
    } else {
      return 'ignored'
    }

    if (state.currentPlanTaskIds === undefined && state.listSnapshotMessageId === undefined) {
      state.listSnapshotMessageId = messageId
    }
    const snapshotTaskIds = new Set<string>()
    for (const task of rows) {
      if (!isPlainRecord(task)) continue
      const id = getTaskId(task)
      if (!id) continue
      snapshotTaskIds.add(id)
      if (isDeletedTaskStatus(task.status)) {
        taskMap.delete(id)
        state.lookupBaseStatuses?.delete(id)
        state.currentPlanTaskIds?.delete(id)
        continue
      }
      const content = getTaskTitle(task, id)
      if (!content) continue
      if (state.currentPlanTaskIds && !state.currentPlanTaskIds.has(id)) continue
      state.lookupBaseStatuses?.delete(id)
      taskMap.set(id, {
        id,
        content,
        status: normalizeTaskStatus(task.status) ?? 'pending'
      })
    }
    for (const id of taskMap.keys()) {
      if (!snapshotTaskIds.has(id)) {
        taskMap.delete(id)
        state.lookupBaseStatuses?.delete(id)
        state.currentPlanTaskIds?.delete(id)
      }
    }
    return 'applied'
  }

  return 'ignored'
}

export function hasTaskPlanToolPart(parts: readonly CherryMessagePart[]): {
  hasAny: boolean
  hasIncrementalLedger: boolean
} {
  let hasAny = false
  let hasIncrementalLedger = false
  for (const part of parts) {
    if (!isToolUIPart(part) || hasParentToolCallId(part)) continue
    const resolved = resolveTaskPlanTool(part)
    if (!resolved) continue
    hasAny = true
    if (resolved.name !== 'TodoWrite') {
      hasIncrementalLedger = true
      break
    }
  }
  return { hasAny, hasIncrementalLedger }
}

export interface AppliedTaskPlanMessage {
  writer: 'tool' | 'native' | 'none'
  entries?: LocalAgentPlanEntry[]
  hasUnresolvedDeferred?: boolean
}

interface TaskPlanProjectorOptions {
  includeTaskGet?: boolean
  resolveDeferredOutput?: (ref: DeferredToolResultRef) => unknown
}

export function createTaskPlanProjector(options?: TaskPlanProjectorOptions) {
  const { applyMessage } = createTaskPlanProjectorInternal(options)
  return { applyMessage }
}

function createTaskPlanProjectorInternal(options?: TaskPlanProjectorOptions) {
  let ledgerState: TaskPlanLedgerState = { tasks: new Map() }
  let inheritedLedger: TaskPlanLedgerState | undefined
  let snapshotEntries: LocalAgentPlanEntry[] | undefined
  let isNativePlanOwner = false
  let activeNativePlanId: string | undefined

  return {
    beginPage() {
      // Older scope constrains lookups, but page-local writers start with their own ledger.
      if (
        ledgerState.tasks.size > 0 ||
        ledgerState.currentPlanTaskIds !== undefined ||
        ledgerState.listSnapshotMessageId !== undefined
      ) {
        inheritedLedger = ledgerState
        ledgerState = { tasks: new Map() }
      } else {
        ledgerState.lookupBaseStatuses = undefined
      }
    },
    applyMessage(messageId: string, parts: readonly CherryMessagePart[]): AppliedTaskPlanMessage {
      let hasUnresolvedDeferred = false
      let writer: 'tool' | 'native' | 'none' = 'none'
      let storedEntries: LocalAgentPlanEntry[] | undefined
      const lastRootTaskCreateIndex = options?.includeTaskGet
        ? parts.findLastIndex(
            (part) =>
              isToolUIPart(part) &&
              !hasParentToolCallId(part) &&
              resolveEligibleTaskPlanTool(part)?.name === 'TaskCreate'
          )
        : -1

      for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
        const part = parts[partIndex]
        if (hasParentToolCallId(part)) continue

        if (isDataUIPart(part) && part.type === 'data-agent-plan') {
          const planId = 'id' in part && typeof part.id === 'string' ? part.id : undefined
          if (planId === SYNTHETIC_TASK_PLAN_DATA_ID && !options?.includeTaskGet) continue
          const parsed = LocalAgentPlanSchema.safeParse(part.data)
          if (!parsed.success) continue
          if (planId === SYNTHETIC_TASK_PLAN_DATA_ID) {
            if (parsed.data.entries?.length) storedEntries = parsed.data.entries
            continue
          }

          if (parsed.data.removed === true) {
            if (
              isNativePlanOwner &&
              snapshotEntries !== undefined &&
              (planId === undefined || planId === activeNativePlanId)
            ) {
              snapshotEntries = []
              isNativePlanOwner = false
              activeNativePlanId = undefined
              writer = 'native'
              hasUnresolvedDeferred = false
            }
            continue
          }

          if (Array.isArray(parsed.data.entries)) {
            snapshotEntries = parsed.data.entries
            isNativePlanOwner = true
            activeNativePlanId = planId
            writer = 'native'
            hasUnresolvedDeferred = false
          }
          continue
        }

        if (!isToolUIPart(part)) continue
        const resolved = resolveEligibleTaskPlanTool(part, options?.includeTaskGet)
        if (!resolved) continue
        if (
          resolved.name === 'TaskGet' &&
          (isNativePlanOwner ||
            Boolean(snapshotEntries?.length) ||
            (!ledgerState.currentPlanTaskIds && partIndex < lastRootTaskCreateIndex))
        ) {
          continue
        }

        const terminal = part.state === 'output-available' && !('preliminary' in part && Boolean(part.preliminary))
        const fallbackId = part.toolCallId || `${messageId}-${partIndex}`
        if (resolved.name === 'TodoWrite') {
          const entries = getTodoSnapshotEntries(part, resolved.canonical)
          if (entries !== undefined) {
            if (terminal) hasUnresolvedDeferred = false
            snapshotEntries = entries
            isNativePlanOwner = false
            activeNativePlanId = undefined
            writer = 'tool'
          }
          continue
        }

        if (resolved.name === 'TaskGet' && inheritedLedger) {
          const inheritedResult = applyTaskLedgerPart(
            inheritedLedger,
            part,
            resolved.canonical,
            fallbackId,
            'TaskGet',
            messageId
          )
          if (inheritedResult !== 'applied') continue
          if (
            ledgerState.listSnapshotMessageId === undefined &&
            ledgerState.currentPlanTaskIds === undefined &&
            !ledgerState.lookupBaseStatuses
          ) {
            ledgerState.lookupBaseStatuses = new Map()
            for (const [id, entry] of inheritedLedger.tasks) {
              if (ledgerState.tasks.has(id)) continue
              ledgerState.tasks.set(id, { ...entry })
              ledgerState.lookupBaseStatuses.set(id, null)
            }
          }
        }

        const ledgerResult = applyTaskLedgerPart(
          ledgerState,
          part,
          resolved.canonical,
          fallbackId,
          resolved.name,
          messageId,
          options?.resolveDeferredOutput
        )
        if (ledgerResult === 'unresolved-deferred') {
          hasUnresolvedDeferred = true
        }
        if (ledgerResult !== 'applied') continue
        if (resolved.name === 'TaskList' && ledgerState.currentPlanTaskIds === undefined && terminal) {
          hasUnresolvedDeferred = false
        }
        if (resolved.name === 'TaskCreate') {
          inheritedLedger = undefined
        } else if (inheritedLedger && resolved.name !== 'TaskGet') {
          applyTaskLedgerPart(inheritedLedger, part, resolved.canonical, fallbackId, resolved.name, messageId)
        }
        snapshotEntries = undefined
        isNativePlanOwner = false
        activeNativePlanId = undefined
        writer = 'tool'
      }

      // Older records can retain the snapshot without the tool that produced it.
      if (writer === 'none' && storedEntries) {
        snapshotEntries = storedEntries
        isNativePlanOwner = false
        activeNativePlanId = undefined
      }
      const outcome: AppliedTaskPlanMessage = { writer }
      if (writer === 'tool') outcome.entries = snapshotEntries ?? Array.from(ledgerState.tasks.values())
      if (hasUnresolvedDeferred) outcome.hasUnresolvedDeferred = true
      return outcome
    }
  }
}

export interface LegacyTaskPlanHistoryItem {
  id: string
  role: string
  parts?: CherryMessagePart[]
  partIds?: string[]
  partPositions?: (number | null)[]
}

/**
 * Pass prior items and page items in oldest-to-newest session order.
 * Only page items receive synthetic data-agent-plan parts.
 */
export function synthesizeLegacyHistoryTaskPlans<T extends LegacyTaskPlanHistoryItem>(
  items: readonly T[],
  options?: { priorItems?: Iterable<LegacyTaskPlanHistoryItem>; includeTaskGet?: boolean }
): void {
  const projector = createTaskPlanProjectorInternal({ includeTaskGet: options?.includeTaskGet ?? true })
  for (const prior of options?.priorItems ?? []) {
    if (prior.role === 'assistant' && prior.parts?.length) projector.applyMessage(prior.id, prior.parts)
  }
  if (options?.priorItems !== undefined) projector.beginPage()
  for (const item of items) {
    if (item.role !== 'assistant' || !Array.isArray(item.parts) || item.parts.length === 0) continue

    const outcome = projector.applyMessage(item.id, item.parts)
    if (outcome.writer !== 'tool' || outcome.entries === undefined) continue

    const slot = syntheticPlanSlot(item.parts)
    if (slot === 'stored') continue

    const plan: CherryMessagePart = {
      type: 'data-agent-plan',
      id: SYNTHETIC_TASK_PLAN_DATA_ID,
      data: { entries: outcome.entries }
    }
    if (slot !== 'append') {
      if (options?.includeTaskGet !== false) item.parts = item.parts.with(slot, plan)
      continue
    }
    item.parts = [...item.parts, plan]
    if (Array.isArray(item.partIds)) {
      item.partIds = [...item.partIds, `${SYNTHETIC_TASK_PLAN_DATA_ID}:${item.id}`]
    }
    if (Array.isArray(item.partPositions)) {
      item.partPositions = [...item.partPositions, null]
    }
  }
}
