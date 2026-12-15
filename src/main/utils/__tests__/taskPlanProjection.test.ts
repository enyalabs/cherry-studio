import { describe, expect, it } from 'vitest'

import { codeBuddyPreset } from '@cherrystudio/agent-runtime-codebuddy-acp'
import { stripCanonicalToolOutput } from '@cherrystudio/agent-runtime/tools'
import type { CherryMessagePart } from '@shared/data/types/message'

import { projectMessagePartForRenderer } from '../messageOutputProjection'
import {
  createTaskPlanProjector,
  hasHistoricalTaskGetCandidate,
  hasTaskPlanToolPart,
  SYNTHETIC_TASK_PLAN_DATA_ID,
  synthesizeLegacyHistoryTaskPlans
} from '../taskPlanProjection'

const toolPart = (
  toolCallId: string,
  toolName: string,
  parentToolCallId?: string,
  state = 'output-available',
  input?: unknown,
  output?: unknown
): CherryMessagePart =>
  ({
    type: 'dynamic-tool',
    toolCallId,
    toolName,
    state,
    input,
    output,
    callProviderMetadata: {
      'claude-code': {
        parentToolCallId: parentToolCallId ?? null
      }
    }
  }) as unknown as CherryMessagePart

const dshToolPart = (
  toolCallId: string,
  toolName: string,
  state: string,
  input?: { todos?: Array<{ id?: string; content: string; status: string; activeForm?: string; priority?: string }> }
): CherryMessagePart =>
  ({
    type: 'dynamic-tool',
    toolCallId,
    toolName,
    state,
    input,
    callProviderMetadata: {
      cherry: {
        transport: 'dsh-agent',
        tool: { type: 'builtin', name: toolName },
        canonicalTool: {
          kind: 'todo_write',
          rawName: toolName,
          todos: input?.todos ?? []
        }
      }
    }
  }) as unknown as CherryMessagePart

describe('main taskPlanProjection', () => {
  it('scans tool parts without tripping on subagent-parented tools or non-task tools', () => {
    expect(hasTaskPlanToolPart([{ type: 'text', text: 'Hello', state: 'done' }])).toEqual({
      hasAny: false,
      hasIncrementalLedger: false
    })
    expect(
      hasTaskPlanToolPart([toolPart('child-todo', 'TodoWrite', 'parent-call', 'output-available', { todos: [] })])
    ).toEqual({
      hasAny: false,
      hasIncrementalLedger: false
    })
    expect(hasTaskPlanToolPart([dshToolPart('todo-1', 'todo_write', 'output-available', { todos: [] })])).toEqual({
      hasAny: true,
      hasIncrementalLedger: false
    })
    expect(
      hasTaskPlanToolPart([toolPart('c-1', 'TaskCreate', undefined, 'output-available', { subject: 'A' })])
    ).toEqual({
      hasAny: true,
      hasIncrementalLedger: true
    })
  })

  it('prefers canonicalTool.todos across harness input schemas and enforces live input-available empty guard', () => {
    const projector = createTaskPlanProjector()
    const antigravityLive: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'ag-1',
      toolName: 'task_boundary',
      state: 'input-available',
      input: { steps: [{ title: 'Inspect runtime', status: 'in_progress' }] },
      callProviderMetadata: {
        cherry: {
          transport: 'acp',
          canonicalTool: {
            kind: 'todo_write',
            rawName: 'task_boundary',
            todos: [
              { content: 'Inspect runtime', status: 'in_progress', activeForm: 'Inspecting runtime' },
              { content: 'Verify UI', status: 'pending' }
            ]
          }
        }
      }
    } as unknown as CherryMessagePart
    const hermesEmptyLive = {
      ...dshToolPart('h-empty', 'todo', 'input-available', { todos: [] }),
      toolName: 'todo',
      input: { items: [] }
    } as unknown as CherryMessagePart
    const failedTodo = dshToolPart('fail-1', 'todo_write', 'output-error', {
      todos: [{ content: 'Broken todo', status: 'in_progress' }]
    })

    const live = projector.applyMessage('m1', [antigravityLive, hermesEmptyLive, failedTodo])
    expect(live).toEqual({
      writer: 'tool',
      entries: [
        {
          id: 'todo:0:Inspect runtime',
          content: 'Inspect runtime',
          status: 'in_progress',
          activeForm: 'Inspecting runtime'
        },
        {
          id: 'todo:1:Verify UI',
          content: 'Verify UI',
          status: 'pending'
        }
      ]
    })

    const settledEmpty = dshToolPart('clear-1', 'todo_write', 'output-available', { todos: [] })
    expect(projector.applyMessage('m2', [settledEmpty])).toEqual({
      writer: 'tool',
      entries: []
    })
  })

  it('handles TaskCreate, TaskUpdate, TaskList scoping, deletions, and multi-message plan transitions', () => {
    const projector1 = createTaskPlanProjector()
    const scoped = projector1.applyMessage('m2', [
      toolPart(
        'create-current',
        'TaskCreate',
        undefined,
        'output-available',
        { subject: 'Start current task', activeForm: 'Starting current task' },
        'Task #11 created successfully: Start current task'
      ),
      toolPart(
        'list-all',
        'TaskList',
        undefined,
        'output-available',
        {},
        {
          tasks: [
            { id: '1', subject: 'Unloaded old task', status: 'completed' },
            { id: '11', subject: 'Start current task', status: 'in_progress' }
          ]
        }
      )
    ])
    expect(scoped.entries).toEqual([{ id: '11', content: 'Start current task', status: 'in_progress' }])

    const projector2 = createTaskPlanProjector()
    expect(
      projector2.applyMessage('m1', [
        toolPart('c1', 'TaskCreate', undefined, 'input-available', { subject: 'Old task' }),
        toolPart('u1', 'TaskUpdate', undefined, 'output-available', { taskId: '1', status: 'completed' })
      ]).entries
    ).toEqual([{ id: '1', content: 'Old task', status: 'completed' }])
    expect(
      projector2.applyMessage('m2', [
        toolPart(
          'c2',
          'TaskCreate',
          undefined,
          'output-available',
          { subject: 'New task' },
          'Task #11 created successfully: New task'
        ),
        toolPart('del-fail', 'TaskUpdate', undefined, 'output-error', { taskId: '11', status: 'deleted' })
      ]).entries
    ).toEqual([{ id: '11', content: 'New task', status: 'pending' }])
    expect(
      projector2.applyMessage('m2', [
        toolPart(
          'c2',
          'TaskCreate',
          undefined,
          'output-available',
          { subject: 'New task' },
          'Task #11 created successfully: New task'
        ),
        toolPart(
          'del-ok',
          'TaskUpdate',
          undefined,
          'output-available',
          { taskId: '11', status: 'deleted' },
          'Updated task #11 deleted'
        )
      ]).entries
    ).toEqual([])

    const projector3 = createTaskPlanProjector()
    expect(
      projector3.applyMessage('m1', [
        toolPart('todos', 'TodoWrite', undefined, 'output-available', {
          todos: [{ content: 'Existing todo', status: 'in_progress' }]
        }),
        toolPart('list-pending', 'TaskList', undefined, 'input-available', {}, { tasks: [] }),
        toolPart('list-empty-obj', 'TaskList', undefined, 'output-available', {}, {})
      ]).entries
    ).toEqual([{ id: 'todo:0:Existing todo', content: 'Existing todo', status: 'in_progress' }])
  })

  it('keeps subagent plans isolated and respects most-recent-writer against native data-agent-plan', () => {
    const projector = createTaskPlanProjector()
    const mainTodo = toolPart('todo-main', 'TodoWrite', undefined, 'output-available', {
      todos: [{ content: 'Main work', status: 'in_progress' }]
    })
    const childTodo = toolPart('todo-child', 'TodoWrite', 'spawn-1', 'output-available', {
      todos: [{ content: 'Child work', status: 'in_progress' }]
    })
    const childTask = toolPart('task-child', 'TaskCreate', 'spawn-1', 'output-available', { subject: 'Child ledger' })
    expect(projector.applyMessage('m1', [mainTodo, childTodo, childTask]).entries).toEqual([
      { id: 'todo:0:Main work', content: 'Main work', status: 'in_progress' }
    ])

    const nativePlan: CherryMessagePart = {
      type: 'data-agent-plan',
      id: 'acp-plan-1',
      data: { entries: [{ content: 'Native ACP step', priority: 'high', status: 'in_progress' }] }
    }
    expect(projector.applyMessage('m2', [nativePlan])).toEqual({ writer: 'native' })
    expect(
      projector.applyMessage('m3', [{ type: 'data-agent-plan', id: 'acp-plan-1', data: { removed: true } }, mainTodo])
    ).toEqual({
      writer: 'tool',
      entries: [{ id: 'todo:0:Main work', content: 'Main work', status: 'in_progress' }]
    })
  })

  it('synthesizes legacy task plans in caller order even when timestamps and IDs disagree', () => {
    const mCreate = {
      id: 'm-z-create',
      role: 'assistant',
      createdAt: 200,
      parts: [
        toolPart(
          'c1',
          'TaskCreate',
          undefined,
          'output-available',
          { subject: 'Restore full task title' },
          { task: { id: '24' } }
        )
      ],
      partIds: ['p1'],
      partPositions: [1]
    }
    const mComplete = {
      id: 'm-a-complete',
      role: 'assistant',
      createdAt: 100,
      parts: [
        toolPart(
          'u1',
          'TaskUpdate',
          undefined,
          'output-available',
          { taskId: '24', status: 'completed' },
          { success: true }
        )
      ],
      partIds: ['p2'],
      partPositions: [2]
    }

    const items = [mCreate, mComplete]
    synthesizeLegacyHistoryTaskPlans(items)

    expect(items.map((item) => item.id)).toEqual(['m-z-create', 'm-a-complete'])
    expect(mCreate.parts.at(-1)).toEqual({
      type: 'data-agent-plan',
      id: SYNTHETIC_TASK_PLAN_DATA_ID,
      data: { entries: [{ id: '24', content: 'Restore full task title', status: 'pending' }] }
    })
    expect(mCreate.partIds).toEqual(['p1', 'task-plan:m-z-create'])
    expect(mCreate.partPositions).toEqual([1, null])
    expect(mComplete.parts.at(-1)).toEqual({
      type: 'data-agent-plan',
      id: SYNTHETIC_TASK_PLAN_DATA_ID,
      data: { entries: [{ id: '24', content: 'Restore full task title', status: 'completed' }] }
    })
    expect(mComplete.partIds).toEqual(['p2', 'task-plan:m-a-complete'])
    expect(mComplete.partPositions).toEqual([2, null])
  })

  it('replays task creation alongside a persisted plan without duplicating the plan', () => {
    const persisted = {
      id: 'm1',
      role: 'assistant',
      parts: [
        toolPart(
          'c2',
          'TaskCreate',
          undefined,
          'output-available',
          { subject: 'Persisted step' },
          { task: { id: '25' } }
        ),
        {
          type: 'data-agent-plan',
          id: SYNTHETIC_TASK_PLAN_DATA_ID,
          data: { entries: [{ id: '25', content: 'Persisted step', status: 'pending' }] }
        }
      ] satisfies CherryMessagePart[]
    }
    const update = {
      id: 'm2',
      role: 'assistant',
      parts: [
        toolPart(
          'u2',
          'TaskUpdate',
          undefined,
          'output-available',
          { taskId: '25', status: 'completed' },
          { success: true }
        )
      ]
    }

    synthesizeLegacyHistoryTaskPlans([persisted, update])

    expect(persisted.parts.filter((part) => part.type === 'data-agent-plan')).toHaveLength(1)
    expect(update.parts.at(-1)).toEqual({
      type: 'data-agent-plan',
      id: SYNTHETIC_TASK_PLAN_DATA_ID,
      data: { entries: [{ id: '25', content: 'Persisted step', status: 'completed' }] }
    })
  })

  it('does not let empty canonical todos with non-empty raw input clobber a native ACP plan, while genuine empty clears work', () => {
    const projector = createTaskPlanProjector()

    const turnWithNativePlanAndMalformedTodo = projector.applyMessage('a1', [
      {
        type: 'data-agent-plan',
        id: 'acp-plan-1',
        data: { entries: [{ content: 'Step 1', status: 'in_progress' }] }
      },
      {
        type: 'dynamic-tool',
        toolCallId: 'todo-bad',
        toolName: 'Tool',
        state: 'output-available',
        input: { todos: [{ title: 'Step 1', status: 'done' }] },
        output: 'updated',
        callProviderMetadata: {
          cherry: {
            canonicalTool: { kind: 'todo_write', rawName: 'SetTodoList', todos: [] }
          }
        }
      } as unknown as CherryMessagePart
    ])

    expect(turnWithNativePlanAndMalformedTodo).toEqual({ writer: 'native' })

    const followupMalformedTodo = projector.applyMessage('a1b', [
      {
        type: 'dynamic-tool',
        toolCallId: 'todo-bad-2',
        toolName: 'Tool',
        state: 'output-available',
        input: { todos: [{ title: 'Step 1', status: 'done' }] },
        output: 'updated',
        callProviderMetadata: {
          cherry: {
            canonicalTool: { kind: 'todo_write', rawName: 'SetTodoList', todos: [] }
          }
        }
      } as unknown as CherryMessagePart
    ])

    expect(followupMalformedTodo).toEqual({ writer: 'none' })

    const explicitClear = projector.applyMessage('a2', [
      dshToolPart('todo-clear', 'todo_write', 'output-available', { todos: [] })
    ])
    expect(explicitClear).toEqual({ writer: 'tool', entries: [] })
  })
})

describe('historical TaskGet', () => {
  const task = { id: '7', subject: 'MCV Inspection Detail', status: 'completed' }
  const get = (output: unknown = { task }, state = 'output-available', parent?: string) =>
    toolPart('get', 'TaskGet', parent, state, { taskId: '7' }, output)
  const canonical = (status: 'completed' | 'failed'): CherryMessagePart => ({
    type: 'dynamic-tool',
    toolCallId: 'query',
    toolName: 'lookup',
    state: 'output-available',
    input: {},
    output: 'Task #7: MCV Inspection Detail\nStatus: completed\nDescription: Inspect',
    callProviderMetadata: {
      cherry: { transport: 'acp', canonicalTool: { kind: 'task_control', action: 'get', status } }
    }
  })
  const history = (...groups: CherryMessagePart[][]) => {
    const items = groups.map((parts, index) => ({ id: String(index), role: 'assistant', parts }))
    synthesizeLegacyHistoryTaskPlans(items)
    return items.map((item) => item.parts)
  }
  const plan = (id: string, content: string, status: string) => ({
    type: 'data-agent-plan',
    id: 'task-plan',
    data: { entries: [{ id, content, status }] }
  })
  const create = toolPart(
    'new',
    'TaskCreate',
    undefined,
    'output-available',
    { subject: 'New' },
    { task: { id: '11' } }
  )

  it('leaves TaskGet parts unchanged when history excludes TaskGet', () => {
    const items = [{ id: 'm', role: 'assistant', parts: [get()] }]
    synthesizeLegacyHistoryTaskPlans(items, { includeTaskGet: false })
    expect(items[0].parts).toEqual([get()])
  })

  it.each([get(), canonical('completed')])('projects $toolName results only on history reads', (part) => {
    expect(hasTaskPlanToolPart([part])).toEqual({ hasAny: false, hasIncrementalLedger: false })
    expect(createTaskPlanProjector().applyMessage('live', [part])).toEqual({ writer: 'none' })
    expect(history([part])).toEqual([[part, plan('7', task.subject, 'completed')]])
  })

  const text = 'Task ID: 7\nSubject: MCV Inspection Detail\nStatus: completed\nDescription: Inspect the details'
  const block = { type: 'text', text } as const
  it.each([
    ['typed', block],
    ['envelope', { output: text }],
    ['plain', text],
    ['content', [{ type: 'content', content: block }]]
  ] as const)('projects WorkBuddy %s terminal results only in history', (carrier, output) => {
    const input = { taskId: '7' }
    const canonicalTool = stripCanonicalToolOutput(
      codeBuddyPreset.protocol.projectToolCall?.({
        name: 'TaskGet',
        title: 'TaskGet',
        status: 'completed',
        rawInput: input,
        ...(carrier === 'content' ? { content: [...output] } : { rawOutput: output })
      })!
    )
    expect(canonicalTool).toMatchObject({ kind: 'task_control', action: 'get' })
    const part: CherryMessagePart = {
      type: 'dynamic-tool',
      toolName: 'TaskGet',
      toolCallId: 'lookup',
      input,
      state: 'output-available',
      output,
      callProviderMetadata: { cherry: { transport: 'acp', canonicalTool: JSON.parse(JSON.stringify(canonicalTool)) } }
    }
    expect(hasTaskPlanToolPart([part]).hasAny).toBe(false)
    expect(createTaskPlanProjector().applyMessage('live', [part])).toEqual({ writer: 'none' })
    expect(history([part])).toEqual([[part, plan('7', task.subject, 'completed')]])
  })

  it('keeps an empty native snapshot until matching or unqualified removal', () => {
    const empty: CherryMessagePart = { type: 'data-agent-plan', id: 'acp', data: { entries: [] } }
    const remove = (id?: string): CherryMessagePart => ({ type: 'data-agent-plan', id, data: { removed: true } })
    expect.soft(history([empty], [get()])[1]).toEqual([get()])
    expect.soft(history([empty], [remove('other')], [get()])[2]).toEqual([get()])
    for (const id of ['acp', undefined]) {
      expect(history([empty], [remove(id)], [get()])[2]).toEqual([get(), plan('7', task.subject, 'completed')])
    }
  })

  it('protects a stored snapshot from removal of the native plan it replaced', () => {
    const makePriorItems = () => {
      const native = { ...plan('1', 'Active', 'pending'), id: 'acp' } as CherryMessagePart
      const saved = plan('11', 'Active', 'pending') as CherryMessagePart
      const removal: CherryMessagePart = { type: 'data-agent-plan', id: 'acp', data: { removed: true } }
      return [native, saved, removal].map((part, index) => ({ id: String(index), role: 'assistant', parts: [part] }))
    }
    expect.soft(history(...makePriorItems().map((item) => item.parts), [get()])[3]).toEqual([get()])

    const priorItems = makePriorItems()
    const page = [{ id: '3', role: 'assistant', parts: [get()] }]
    synthesizeLegacyHistoryTaskPlans(page, { priorItems })
    expect.soft(page[0].parts).toEqual([get()])
    expect(priorItems).toStrictEqual(makePriorItems())
  })

  it('protects a stored snapshot without a writer and allows a genuine todo clear', () => {
    const saved = plan('11', 'Active', 'pending') as CherryMessagePart
    const clear = dshToolPart('clear', 'todo_write', 'output-available', { todos: [] })
    expect(history([saved], [get()], [clear], [get()]).slice(1)).toEqual([
      [get()],
      [clear, { ...saved, data: { entries: [] } }],
      [get(), plan('7', task.subject, 'completed')]
    ])
  })

  it('ignores unfinished, failed, child and unsupported lookups without deleting existing tasks', () => {
    const invalid = [
      ...['input-streaming', 'input-available', 'output-denied', 'output-error'].map((state) => get({ task }, state)),
      { ...get(), preliminary: true },
      canonical('failed'),
      get({ task, isError: true }),
      get({ task, content: { isError: true } }),
      get({ task }, 'output-available', 'parent'),
      get({ task: null }),
      get('Task not found'),
      get(task),
      get(JSON.stringify({ task })),
      get('Found Task #7: Example\nStatus: completed'),
      get('Task #7: Example'),
      get('Task #7: \nStatus: completed'),
      get({ task: { id: '7', description: 'Inspect', title: 'Example', status: 'completed' } }),
      get({ task: { ...task, status: 'unknown' } }),
      get({ task: { ...task, status: 'deleted' } })
    ]
    const update = toolPart('update', 'TaskUpdate', undefined, 'output-available', { taskId: '7', status: 'pending' })
    for (const part of invalid) expect(hasHistoricalTaskGetCandidate([part])).toBe(false)
    expect(hasHistoricalTaskGetCandidate([get()])).toBe(true)
    expect(hasHistoricalTaskGetCandidate([get(), plan('7', task.subject, 'completed') as CherryMessagePart])).toBe(
      false
    )
    const [, ...results] = history([get()], ...invalid.map((part) => [part]), [update])
    expect(results).toEqual([...invalid.map((part) => [part]), [update, plan('7', task.subject, 'pending')]])
  })

  it('replays prior ledger entries without changing earlier rows and respects supplied source order', () => {
    const other = { id: '11', subject: 'New', status: 'pending' }
    const list = toolPart('list', 'TaskList', undefined, 'output-available', {}, { tasks: [other] })
    for (const source of [list, get({ task: other })]) {
      const priorItems = [{ id: 'prior', role: 'assistant', parts: [source] }]
      const page = [
        { id: 'newer-time', role: 'assistant', createdAt: 2, parts: [get()] },
        {
          id: 'earlier-time',
          role: 'assistant',
          createdAt: 1,
          parts: [
            toolPart('update', 'TaskUpdate', undefined, 'output-available', { taskId: '11', status: 'completed' })
          ]
        }
      ]
      synthesizeLegacyHistoryTaskPlans(page, { priorItems })
      expect(priorItems[0].parts).toEqual([source])
      expect(page[0].parts.at(-1)).toMatchObject({
        data: {
          entries: [
            { id: '11', status: 'pending' },
            { id: '7', status: 'completed' }
          ]
        }
      })
      expect(page[1].parts.at(-1)).toMatchObject({
        data: {
          entries: [
            { id: '11', status: 'completed' },
            { id: '7', status: 'completed' }
          ]
        }
      })
    }
  })

  it('respects active snapshots and scoped task membership until a snapshot is cleared', () => {
    const native: CherryMessagePart = {
      type: 'data-agent-plan',
      id: 'acp',
      data: { entries: [{ id: '1', content: 'Active', status: 'pending' }] }
    }
    const todo = dshToolPart('todo', 'todo_write', 'output-available', {
      todos: [{ content: 'Active', status: 'pending' }]
    })
    for (const owner of [native, todo, create]) {
      expect(history([owner], [get()])[1]).toEqual([get()])
    }
    expect(history([native], [{ type: 'data-agent-plan', id: 'acp', data: { removed: true } }], [get()])[2]).toEqual([
      get(),
      plan('7', task.subject, 'completed')
    ])
  })

  it('keeps historical lookups within the plan created in the same reply', () => {
    const old = { ...task, status: 'pending' }
    const current = { id: '11', subject: 'New', status: 'pending' }
    const other = { id: '8', subject: 'Other', status: 'completed' }
    const query = get({ task: old })
    const list = toolPart('list', 'TaskList', undefined, 'output-available', {}, { tasks: [old, current, other] })
    const saved: CherryMessagePart = {
      type: 'data-agent-plan',
      id: 'task-plan',
      data: { entries: [{ id: '11', content: 'New', status: 'pending' }] }
    }
    expect.soft(history([query, create, list])).toEqual([[query, create, list, saved]])

    const later = toolPart('later', 'TaskGet', undefined, 'output-available', { taskId: '8' }, { task: other })
    expect.soft(history([query, create, saved], [later])).toEqual([[query, create, saved], [later]])

    const update = toolPart(
      'progress',
      'TaskGet',
      undefined,
      'output-available',
      { taskId: '11' },
      {
        task: { ...current, status: 'in_progress' }
      }
    )
    const next = toolPart(
      'next',
      'TaskCreate',
      undefined,
      'output-available',
      { subject: 'Next' },
      { task: { id: '12' } }
    )
    expect(history([create, update, next])[0].at(-1)).toMatchObject({
      data: {
        entries: [
          { id: '11', status: 'in_progress' },
          { id: '12', status: 'pending' }
        ]
      }
    })
  })

  it('starts a fresh plan after an unfinished query-only snapshot', () => {
    const query = get({ task: { ...task, status: 'in_progress' } })
    expect(history([query], [create])).toEqual([
      [query, plan('7', task.subject, 'in_progress')],
      [create, plan('11', 'New', 'pending')]
    ])
  })

  it('keeps an existing synthetic plan intact', () => {
    const saved: CherryMessagePart = { type: 'data-agent-plan', id: 'task-plan', data: { entries: [] } }
    expect(history([get(), saved])).toEqual([[get(), saved]])
  })
})

describe('historical TaskGet at a page boundary', () => {
  const entry = (id: string, status = 'pending', content = 'Task ' + id) => ({ id, content, status })
  const create = (id: string) =>
    toolPart('create-' + id, 'TaskCreate', undefined, 'output-available', { subject: 'Task ' + id }, { task: { id } })
  const get = (id: string, status = 'completed', subject = 'Task ' + id) =>
    toolPart('get-' + id, 'TaskGet', undefined, 'output-available', { taskId: id }, { task: { id, subject, status } })
  const list = (...ids: string[]) =>
    toolPart(
      'list',
      'TaskList',
      undefined,
      'output-available',
      {},
      {
        tasks: ids.map((id) => ({ id, subject: 'Task ' + id, status: 'pending' }))
      }
    )
  const update = (id: string, status: string) =>
    toolPart('update-' + id, 'TaskUpdate', undefined, 'output-available', { taskId: id, status }, { success: true })
  const page = (prior: CherryMessagePart[][], ...groups: CherryMessagePart[][]) => {
    const items = groups.map((parts, index) => ({ id: 'page-' + index, role: 'assistant', parts }))
    synthesizeLegacyHistoryTaskPlans(items, {
      priorItems: prior.map((parts, index) => ({ id: 'prior-' + index, role: 'assistant', parts }))
    })
    return items.map(({ parts }) => {
      const plans = parts.filter((part) => part.type === 'data-agent-plan')
      expect(plans.length).toBeLessThanOrEqual(1)
      return plans[0]?.data.entries
    })
  }
  const one = [[create('1')]]
  const siblings = [[create('7'), create('11')]]
  const done = (id: string) => entry(id, 'completed')

  it('keeps an inherited lookup when a later TaskCreate fails in the same reply', () => {
    const failed = toolPart(
      'failed',
      'TaskCreate',
      undefined,
      'output-available',
      { subject: 'Wrong' },
      { isError: true }
    )
    expect(page(siblings, [get('7'), failed])).toEqual([[done('7'), entry('11')]])
  })

  it('fills a TaskCreate rollback marker on the lookup page but respects an explicit clear', () => {
    const failed = toolPart('failed', 'TaskCreate', undefined, 'output-error', { subject: 'Wrong' })
    const rollback: CherryMessagePart = { type: 'data-agent-plan', id: 'task-plan', data: {} }
    const reply = [get('7'), failed, rollback]
    expect.soft(hasHistoricalTaskGetCandidate(reply)).toBe(true)
    expect.soft(page(siblings, reply)).toEqual([[done('7'), entry('11')]])
    expect(rollback.data).toEqual({})

    const clear = [get('7'), failed, { ...rollback, data: { entries: [] } }]
    expect(hasHistoricalTaskGetCandidate(clear)).toBe(false)
    expect(page(siblings, clear)).toEqual([[]])
  })

  it('keeps an independent list before or after an excluded lookup', () => {
    expect(page(one, [get('2'), list('2')])).toEqual([[entry('2')]])
    expect(page(one, [get('2')], [list('2')])).toEqual([undefined, [entry('2')]])
    expect(page(one, [list('2')], [get('3')])).toEqual([[entry('2')], undefined])
  })

  it('refines a page list without dropping its other tasks in the same or a later reply', () => {
    expect(page(one, [list('1', '2'), get('1')])).toEqual([[done('1'), entry('2')]])
    expect(page(one, [list('1', '2')], [get('1')])).toEqual([
      [entry('1'), entry('2')],
      [done('1'), entry('2')]
    ])
  })

  it('retains scoped siblings across consecutive lookups and resets on fresh creation', () => {
    expect(page(siblings, [get('7')], [get('11')])).toEqual([
      [done('7'), entry('11')],
      [done('7'), done('11')]
    ])
    expect(page(siblings, [get('7')], [create('12')])).toEqual([[done('7'), entry('11')], [entry('12')]])
  })

  it('retains query-only siblings for subsequent updates', () => {
    for (const prior of [list('11'), get('11', 'pending')]) {
      expect(page([[prior]], [get('7')], [update('11', 'completed')])).toEqual([
        [entry('11'), done('7')],
        [done('11'), done('7')]
      ])
    }
  })

  it('processes lookups between page creates in part order', () => {
    expect(page(one, [create('11'), get('11', 'in_progress'), create('12')])).toEqual([
      [entry('11', 'in_progress'), entry('12')]
    ])
  })

  it('lets the first confirmed list establish the reset boundary after a lookup', () => {
    const reply = [list('2'), create('3')]
    const expected = [entry('2'), entry('3')]
    expect(page(one, [get('1')], reply)).toEqual([[done('1')], expected])
    expect(page(one, reply)).toEqual([expected])
  })

  it('keeps a list and create together after a direct history lookup', () => {
    const history = createTaskPlanProjector({ includeTaskGet: true })
    expect(history.applyMessage('lookup', [get('1')]).entries).toEqual([done('1')])
    expect(history.applyMessage('reply', [list('2'), create('3')]).entries).toEqual([entry('2'), entry('3')])
  })

  it('retains the first genuine list marker across later lists', () => {
    expect(page([], [list('1')], [list('2'), create('3')])).toEqual([[entry('1')], [entry('3')]])
  })

  it('keeps an update after inherited carry when a create discards lookup-only tasks', () => {
    expect(page(one, [get('1')], [update('2', 'pending'), create('3')])).toEqual([
      [done('1')],
      [entry('2', 'pending', '2'), entry('3')]
    ])
  })

  it('keeps a page update made before inherited carry', () => {
    const updated = entry('2', 'pending', '2')
    const result = page(one, [update('2', 'pending')], [get('1')], [create('3')])
    expect(result[0]).toEqual([updated])
    expect(result[1]).toEqual(expect.arrayContaining([updated, done('1')]))
    expect(result[2]).toEqual([updated, entry('3')])
  })

  it.each(['#27832', 'Inspect history'])('refines %s without completing the creation scope', (subject) => {
    const reply = [create('11'), get('11', 'completed', subject), create('12')]
    const expected = [entry('11', 'completed', subject), entry('12')]
    expect(page(one, reply)).toEqual([expected])
    expect(createTaskPlanProjector({ includeTaskGet: true }).applyMessage('reply', reply).entries).toEqual(expected)
  })

  it('ignores completed lookups between live creates', () => {
    const reply = [create('11'), get('11', 'completed', '#27832'), create('12')]
    expect(createTaskPlanProjector().applyMessage('reply', reply).entries).toEqual([entry('11'), entry('12')])
  })

  it('keeps the original writer status across repeated lookups and subsequent creates', () => {
    const reply = [create('11'), get('11'), get('11'), create('12'), update('12', 'completed'), create('13')]
    expect(page(one, reply)).toEqual([[done('11'), done('12'), entry('13')]])
  })

  it('resets on explicit update completion after a lookup', () => {
    expect(page(one, [create('11'), get('11'), update('11', 'completed'), create('12')])).toEqual([[entry('12')]])
  })

  it('resets on confirmed list completion with or without a lookup', () => {
    const completed = toolPart(
      'list',
      'TaskList',
      undefined,
      'output-available',
      {},
      {
        tasks: [{ id: '11', subject: 'Task 11', status: 'completed' }]
      }
    )
    expect(page(one, [create('11'), completed, create('12')])).toEqual([[entry('12')]])
    expect(page(one, [create('11'), get('11'), completed, create('12')])).toEqual([[entry('12')]])
  })

  it('preserves writer completion when a lookup displays work in progress', () => {
    const reply = [create('11'), update('11', 'completed'), get('11', 'in_progress'), create('12')]
    expect(page(one, reply)).toEqual([[entry('12')]])
  })

  it('uses pending for a title-only update of a lookup-only task', () => {
    const rename = toolPart('rename', 'TaskUpdate', undefined, 'output-available', { taskId: '1', subject: 'Renamed' })
    expect(page(one, [get('1')], [rename, create('3')])).toEqual([
      [done('1')],
      [entry('1', 'pending', 'Renamed'), entry('3')]
    ])
  })

  it('remembers confirmed deletions even when the inherited scope is empty', () => {
    expect(page([...one, [update('1', 'deleted')]], [get('2')])).toEqual([undefined])
    expect(page(siblings, [update('7', 'deleted')], [get('7')], [get('11')])).toEqual([[], undefined, [done('11')]])
  })

  it('respects inherited owners, matching clears and stored snapshot deduplication', () => {
    const native: CherryMessagePart = {
      type: 'data-agent-plan',
      id: 'acp',
      data: { entries: [{ id: '1', content: 'Active', status: 'pending' }] }
    }
    const saved = { ...native, id: 'task-plan' }
    const empty: CherryMessagePart = { ...native, data: { entries: [] } }
    const todo = dshToolPart('todo', 'todo_write', 'output-available', {
      todos: [{ content: 'Active', status: 'pending' }]
    })
    for (const owner of [native, empty, todo, saved, create('11')]) {
      expect(page([[owner]], [get('7')])).toEqual([undefined])
    }
    expect(page([[native], [{ ...native, data: { removed: true } }]], [get('7')])).toEqual([[done('7')]])
    expect(page([[todo], [dshToolPart('clear', 'todo_write', 'output-available', { todos: [] })]], [get('7')])).toEqual(
      [[done('7')]]
    )
    expect(page([[saved]], [get('7'), saved])).toEqual([saved.data.entries])
  })

  it.each(['#27832', '27832', '#7', '7'])('projects explicit numeric subject %s', (subject) => {
    expect(page([], [get('7', 'completed', subject)])).toEqual([[entry('7', 'completed', subject)]])
  })
})

describe('plan write eligibility', () => {
  const todos = { todos: [{ content: 'Step 1', status: 'pending' }] }
  const todo = toolPart('todo', 'TodoWrite', undefined, 'output-available', todos, 'ok')
  const create = toolPart(
    'create',
    'TaskCreate',
    undefined,
    'output-available',
    { subject: 'Step 1' },
    { task: { id: '1' } }
  )
  const native: CherryMessagePart = {
    type: 'data-agent-plan',
    id: 'native',
    data: { entries: [{ content: 'Step 1', status: 'pending' }] }
  }
  const update = { taskId: '1', status: 'completed' }
  const deletion = { taskId: '1', status: 'deleted' }
  const stringFailure = toolPart(
    'string',
    'TodoWrite',
    undefined,
    'output-available',
    {
      todos: [{ content: 'Wrong', status: 'pending' }]
    },
    { isError: true, content: 'Cannot save' }
  )
  const rejected = [
    stringFailure,
    toolPart('empty', 'TodoWrite', undefined, 'output-available', { todos: [] }, { isError: true }),
    {
      ...dshToolPart('builtin', 'todo_write', 'output-available', todos),
      output: { content: { isError: true } }
    } as CherryMessagePart,
    toolPart('failed-create', 'TaskCreate', undefined, 'output-error', { subject: 'Wrong' }),
    toolPart('failed-update', 'TaskUpdate', undefined, 'output-error', update),
    toolPart('failed-delete', 'TaskUpdate', undefined, 'output-error', deletion),
    toolPart('unconfirmed', 'TaskUpdate', undefined, 'output-available', deletion, {}),
    toolPart('pending-delete', 'TaskUpdate', undefined, 'input-available', deletion),
    toolPart('unsuccessful', 'TaskUpdate', undefined, 'output-available', update, {
      success: false,
      error: 'Task unavailable'
    }),
    toolPart('content-error', 'TaskUpdate', undefined, 'output-available', update, {
      success: false,
      content: 'Task unavailable'
    }),
    toolPart('wrapped', 'TaskUpdate', undefined, 'output-available', update, { content: { success: false } }),
    toolPart('list', 'TaskList', undefined, 'output-available', {}, { isError: true, tasks: [] }),
    {
      ...toolPart('canonical', 'TaskUpdate', undefined, 'output-available', update, {}),
      callProviderMetadata: { cherry: { canonicalTool: { kind: 'task_control', action: 'update', status: 'failed' } } }
    } as CherryMessagePart,
    ...['output-denied', 'approval-requested', 'approval-responded', 'input-streaming', 'cancelled'].map((state) =>
      toolPart(state, 'TaskCreate', undefined, state, { subject: 'Wrong' })
    )
  ]
  it.each(rejected.map((part) => ({ id: 'toolCallId' in part ? part.toolCallId : '', part })))(
    'ignores $id with and without an existing plan',
    ({ part }) => {
      for (const prior of [[], [todo], [create], [native]]) {
        const projector = createTaskPlanProjector()
        const expected = projector.applyMessage('first', prior)
        expect(createTaskPlanProjector().applyMessage('first', [...prior, part])).toEqual(expected)
        expect(projector.applyMessage('second', [part])).toEqual({ writer: 'none' })
      }
    }
  )
  it('applies a successful task failure status and confirmed deletion', () => {
    const projector = createTaskPlanProjector()
    projector.applyMessage('first', [create])
    expect(
      projector.applyMessage('second', [
        toolPart(
          'update',
          'TaskUpdate',
          undefined,
          'output-available',
          { taskId: '1', status: 'failed' },
          { success: true }
        )
      ]).entries
    ).toEqual([{ id: '1', content: 'Step 1', status: 'error' }])
    expect(
      projector.applyMessage('third', [
        toolPart('delete', 'TaskUpdate', undefined, 'output-available', deletion, { success: true })
      ])
    ).toEqual({ writer: 'tool', entries: [] })
  })
  it('keeps the prior task through inline and deferred failures in history', () => {
    const failed = projectMessagePartForRenderer(
      toolPart(
        'large',
        'TaskUpdate',
        undefined,
        'output-available',
        { ...update, subject: 'Wrong' },
        { success: false, error: 'x'.repeat(33 * 1024) }
      ),
      'agent-session:test',
      'c'
    )
    const history = [
      { role: 'assistant', id: 'a', parts: [create] },
      { role: 'assistant', id: 'b', parts: [stringFailure] },
      { role: 'assistant', id: 'c', parts: [failed] },
      {
        role: 'assistant',
        id: 'd',
        parts: [
          toolPart(
            'next',
            'TaskUpdate',
            undefined,
            'output-available',
            { taskId: '1', status: 'in_progress' },
            { success: true }
          )
        ]
      }
    ]
    synthesizeLegacyHistoryTaskPlans(history)
    expect(history[0].parts.at(-1)).toMatchObject({
      type: 'data-agent-plan',
      data: { entries: [{ content: 'Step 1' }] }
    })
    expect(history[1].parts).toHaveLength(1)
    expect(history[2].parts).toHaveLength(1)
    expect(history[3].parts.at(-1)).toMatchObject({
      type: 'data-agent-plan',
      data: { entries: [{ content: 'Step 1', status: 'in_progress' }] }
    })
  })
})

describe('deferred TaskList replay', () => {
  const ref = { topicId: 'session', messageId: 'reply', partId: 'part', toolCallId: 'list' }
  const list = toolPart('list', 'TaskList', undefined, 'output-available', {}, { $deferredToolResult: ref })
  const todo = (state: string, content: string) =>
    toolPart('todo', 'TodoWrite', undefined, state, {
      todos: [{ content, status: 'pending' }]
    })
  const pending = todo('input-available', 'Wrong')
  it('restores the list from its stored reference', () => {
    const projector = createTaskPlanProjector({
      resolveDeferredOutput: (requested) => {
        expect(requested).toEqual(ref)
        return { tasks: [{ id: '1', subject: 'Build plan' }] }
      }
    })
    expect(projector.applyMessage('reply', [list])).toEqual({
      writer: 'tool',
      entries: [{ id: '1', content: 'Build plan', status: 'pending' }]
    })
  })

  it('ignores an unstamped failed list without clearing the plan', () => {
    const projector = createTaskPlanProjector({ resolveDeferredOutput: () => ({ isError: true, tasks: [] }) })
    const prior = todo('output-available', 'Keep')
    expect(projector.applyMessage('reply', [prior, list])).toEqual(
      createTaskPlanProjector().applyMessage('reply', [prior])
    )
  })

  it('flags missing lists with and without a resolver', () => {
    for (const projector of [
      createTaskPlanProjector(),
      createTaskPlanProjector({ resolveDeferredOutput: () => undefined })
    ]) {
      expect(projector.applyMessage('reply', [list])).toEqual({ writer: 'none', hasUnresolvedDeferred: true })
    }
  })

  it.each([
    ['pending', pending],
    ['preliminary', { ...todo('output-available', 'Wrong'), preliminary: true } as CherryMessagePart],
    ['failed', todo('output-error', 'Wrong')],
    [
      'incremental',
      toolPart('update', 'TaskUpdate', undefined, 'output-available', { taskId: '1', status: 'completed' })
    ]
  ] as const)('protects a missing list during %s writes', (_, part) => {
    expect(createTaskPlanProjector().applyMessage('reply', [list, part])).toMatchObject({ hasUnresolvedDeferred: true })
  })

  it('allows terminal replacement and ordinary optimistic writes', () => {
    const projector = createTaskPlanProjector()
    expect(projector.applyMessage('reply', [list, todo('output-available', 'New step')])).toStrictEqual({
      writer: 'tool',
      entries: [{ id: 'todo:0:New step', content: 'New step', status: 'pending' }]
    })
    expect(projector.applyMessage('next', [pending])).toStrictEqual({
      writer: 'tool',
      entries: [{ id: 'todo:0:Wrong', content: 'Wrong', status: 'pending' }]
    })
  })
})
