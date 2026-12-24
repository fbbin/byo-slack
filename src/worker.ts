import type { OrcaWorkerApi } from 'orca/worker'
import { start } from './connector'

let stop: (() => Promise<void>) | undefined

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  stop = await start(orca)
}

export async function deactivate(): Promise<void> {
  await stop?.()
}
