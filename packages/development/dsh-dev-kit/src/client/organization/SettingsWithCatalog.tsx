import * as React from 'react'
import { DevKitSettings, useMenuConfig, type SettingsProps } from '../settings.tsx'
import type { OrganizationCatalogController } from './catalog-controller.ts'

export interface DevKitSettingsWithCatalogProps extends SettingsProps {
  readonly catalog: OrganizationCatalogController
  /** Parent sets false if its settings renderer stays mounted while its section is not selected. */
  readonly active?: boolean
}
/**
 * Same official Settings frame, fields, finite selector and locale. No new palette,
 * global namespace, Context facade, fake hooks, primary-model writes or leaf services.
 * Parent registers this wrapper at the existing DevKit settings seat after integration.
 */
export function DevKitSettingsWithCatalog({ catalog, active = true, ...props }: DevKitSettingsWithCatalogProps) {
  const snapshot = useMenuConfig(props.form)
  const directory = React.useSyncExternalStore(catalog.subscribe, catalog.getSnapshot, catalog.getSnapshot)
  const enabled = active && snapshot.status === 'ready' && snapshot.value?.sessionOrganization === true
  React.useEffect(() => {
    if (!enabled) return
    const lease = catalog.retain()
    return () => lease.dispose()
  }, [catalog, enabled])
  // Cached data survives a close/abort in the controller, but a rejected directory never authorizes choices.
  return (
    <DevKitSettings
      {...props}
      additionalModelChoices={enabled && directory.status === 'ready' ? directory.choices : []}
      // An empty list is shown as "unavailable" unless the page knows it is still loading,
      // and a failed load is otherwise permanent: nothing else in the UI asks again.
      catalogStatus={enabled ? directory.status : undefined}
      onRetryCatalog={enabled ? () => void catalog.refresh() : undefined}
    />
  )
}
