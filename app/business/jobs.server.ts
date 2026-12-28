import type { RegisteredJob } from '~/framework/scheduler.server'
import {
  backfillChannel,
  backfillIngestedChannels,
  recordRemovalsOfGoneThreads,
} from './ingestion.server'

const jobs: RegisteredJob[] = [
  backfillChannel,
  backfillIngestedChannels,
  recordRemovalsOfGoneThreads,
]

export { jobs }
