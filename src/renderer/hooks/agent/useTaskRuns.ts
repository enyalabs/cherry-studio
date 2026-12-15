import { useMemo, useState } from 'react'

import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import type { AgentTaskRunAttention, ScheduledTaskEntity } from '@shared/data/api/schemas/agents'
import type { AgentTaskRunFilter } from '@shared/data/api/schemas/agentTaskRuns'

const RUNS_PAGE_SIZE = 50

/** Runs across tasks, or of one task, newest first; `loadMore` widens the window. */
export function useTaskRuns(options: { filter?: AgentTaskRunFilter; taskId?: string; enabled?: boolean }) {
  const [limit, setLimit] = useState(RUNS_PAGE_SIZE)
  const { data, error, isLoading, refetch } = useQuery('/agent-task-runs', {
    query: {
      limit,
      ...(options.filter && options.filter !== 'all' ? { filter: options.filter } : {}),
      ...(options.taskId ? { taskId: options.taskId } : {})
    },
    enabled: options.enabled !== false
  })
  // Reading a run's notification, or opening its report conversation, clears its unread flag.
  useDataChange('/agent-task-runs', () => void refetch())
  useDataChange('/notifications', () => void refetch())
  const runs = data?.items ?? []
  return {
    runs,
    total: data?.total ?? 0,
    error,
    isLoading,
    refetch,
    hasMore: !!data && runs.length < data.total,
    loadMore: () => setLimit((current) => Math.min(current + RUNS_PAGE_SIZE, 500))
  }
}

/** Unread reports per task and the runs in progress, for the badges on the scheduled tasks page. */
export function useTaskRunAttention() {
  const { data, refetch } = useQuery('/agent-task-runs/attention')
  useDataChange('/agent-task-runs/attention', () => void refetch())
  useDataChange('/notifications', () => void refetch())
  return data
}

/** A conversation's bound task, with the task's run in progress if there is one. */
export type TaskConversation = {
  task: ScheduledTaskEntity
  run?: AgentTaskRunAttention['running'][number]
}

/** The task bound to each conversation, keyed by conversation id. */
export function useBoundTasks(): ReadonlyMap<string, ScheduledTaskEntity> {
  const { data, refetch } = useQuery('/agent-task-conversations')
  useDataChange('/agent-task-conversations', () => void refetch())
  return useMemo(
    () => new Map((data ?? []).flatMap((task) => (task.reuseSessionId ? [[task.reuseSessionId, task]] : []))),
    [data]
  )
}

/** The bound task of each conversation, keyed by conversation id. */
export function useTaskConversations(): ReadonlyMap<string, TaskConversation> {
  const boundTasks = useBoundTasks()
  const attention = useTaskRunAttention()
  return useMemo(() => {
    const runs = new Map<string, AgentTaskRunAttention['running'][number]>()
    for (const run of attention?.running ?? []) if (!runs.has(run.taskId)) runs.set(run.taskId, run)
    return new Map([...boundTasks].map(([sessionId, task]) => [sessionId, { task, run: runs.get(task.id) }]))
  }, [attention, boundTasks])
}
