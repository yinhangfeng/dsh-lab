import { expect, it } from 'vitest'
import type { PresetSourceConfig, SkillsView as HostSkills } from '../src/types.ts'
import type { PresetManagerView as HostManager } from '../src/preset-manager.ts'
import type { PresetSpec as HostSpec } from '../src/preset-definition.ts'
import type { ManagerView, PresetSpec, SkillsView, SourceConfig } from '../src/client/types.ts'

type Assert<T extends true> = T
/** Build-time proof: browser DTO projections do not invent fields missing from the Host wire view. */
type Compatible = [
  Assert<PresetSourceConfig extends SourceConfig ? true : false>,
  Assert<HostSkills extends SkillsView ? true : false>,
  Assert<HostManager extends ManagerView ? true : false>,
  Assert<HostSpec extends PresetSpec ? true : false>,
]
it('keeps browser projections structurally compatible with the canonical Host contracts', () => {
  const proof: Compatible = [true, true, true, true]
  expect(proof).toEqual([true, true, true, true])
})
