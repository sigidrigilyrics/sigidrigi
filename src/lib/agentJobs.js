import { supabase } from './supabase'

export const JOB_LABELS = { transcribe: 'Transcribe photo', vocal_start: 'Suggest singing start', catalogue_check: 'Check catalogue' }
export const STATUS_LABELS = { queued: 'Queued', running: 'Running', needs_review: 'Needs your review', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled' }
export const INPUT_BUCKET = 'agent-inputs'

export function validateAgentInput(kind, file) {
  if (kind === 'catalogue_check') return
  if (!file || file.size <= 0 || file.size > 20 * 1024 * 1024) throw new Error('Choose a file smaller than 20 MB.')
  if (kind === 'transcribe' && !['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) throw new Error('Choose a JPG, PNG, or WebP photo. Convert HEIC photos first.')
  if (kind === 'vocal_start' && !/\.(mp3|mp4|mpeg|mpga|m4a|wav|webm|ogg|flac)$/i.test(file.name)) throw new Error('Choose a supported audio recording (MP3, M4A, WAV, OGG, FLAC, or WebM).')
}

export async function agentRpc(name, args = {}) {
  const { data, error } = await supabase.rpc(name, args)
  if (error) throw error
  return data
}

export function agentError(error) {
  if (['42P01', '42883', 'PGRST202', 'PGRST205'].includes(error?.code)) return 'Agent setup is not installed yet. Apply the agent-jobs database migration before using this page.'
  return error?.message || 'Request failed. Please try again.'
}
