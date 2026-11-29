import * as React from 'react'

type DataAttributes = { [key: `data-${string}`]: string | number | boolean | undefined }
/** Match JSX's data-* attributes and separate children while retaining official control props/ref types. */
export function element<T extends React.ElementType>(
  component: T,
  props?:
    | (Omit<React.ComponentPropsWithRef<NoInfer<T>>, 'children'> & {
        children?: React.ComponentPropsWithRef<NoInfer<T>> extends { children?: infer C } ? C : React.ReactNode
      } & React.Attributes &
        DataAttributes)
    | null,
  ...children: React.ReactNode[]
): React.ReactElement {
  return React.createElement(component, props, ...children)
}
