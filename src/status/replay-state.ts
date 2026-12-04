export type ReplayProgressLike = { idle?: boolean; runId?: string }

/** Keep idle and locally dismissed results out of the Side Panel's visible replay state. */
export function visibleReplay<T extends ReplayProgressLike>(progress: T | undefined, dismissedRunId: string): T | undefined {
  if (!progress || progress.idle || (dismissedRunId && progress.runId === dismissedRunId)) return undefined
  return progress
}
