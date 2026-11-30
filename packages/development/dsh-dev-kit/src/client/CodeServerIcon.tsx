import * as React from 'react'
import type { IconProps } from '@deepseek-ai/dsh-client-ui-primitives/client'

/** code-server's MIT favicon (Coder C + cursor), adapted to the Host's currentColor.
 * Source and copyright: the package's THIRD-PARTY-NOTICES.md.
 */
export function CodeServerIcon({ size = 16, className }: IconProps = {}) {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 147 147" fill="currentColor" aria-hidden="true">
      <path
        d="m42.4214,39.655c-24.4057,0 -42.1554,13.1721 -42.1554,33.845c0,20.5814 18.4892,33.845 42.1554,33.845c23.6662,0 38.1803,-11.6171 38.7349,-28.7225l-21.0777,-0.4574c-0.9244,9.3303 -9.1059,15.1845 -17.6572,15.1845c-11.7406,0 -20.4306,-7.5922 -20.4306,-19.8496c0,-12.2574 8.69,-19.9868 20.4306,-20.2155c8.5513,-0.183 16.9177,5.9457 17.4723,15.276l21.0777,-0.6403c-0.4622,-16.8311 -14.1442,-28.2652 -38.55,-28.2652zm48.8446,2l55.468,0l0,64.0311l-55.468,0l0,-64.0311z"
        clipRule="evenodd"
        fillRule="evenodd"
      />
    </svg>
  )
}
