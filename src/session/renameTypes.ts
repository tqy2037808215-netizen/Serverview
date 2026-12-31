import type { Linked } from './Connect'
import type { HostProfile } from './HostBook'

export type HostListPosition = { search: string; top: number; row: string; control: number }

export type RenameTarget =
  | { kind: 'ssh'; alias: string; name: string; peer?: Linked }
  | { kind: 'saved'; profile: HostProfile; name: string; peer?: Linked }
  | { kind: 'session'; peer: Linked; name: string }

export type RenameProps = {
  target: RenameTarget
  save: (name: string) => Promise<void>
  onClose: () => void
}
