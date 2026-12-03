import * as React from 'react'

/** The public hero-frame owner identifies the standalone home, including same-id embedded views. */
export const BlankCategoryHeroContext = React.createContext(false)

export function BlankCategoryHeroFrame({
  hero,
  children,
}: {
  readonly hero: boolean
  readonly children?: React.ReactNode
}) {
  return <BlankCategoryHeroContext.Provider value={hero}>{children}</BlankCategoryHeroContext.Provider>
}
